import { createHash } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { makeSessionKey, type SessionStore } from '../session/sessionStore'
import type { BotStore } from '../store/botStore'
import { callHostWithRetry } from '../store/hostCall'
import type { FeishuBotManager } from './botManager'
import { buildMarkdownPost, sendScheduledMarkdownPost } from './cardBuilder'

const POLICY_KEY = 'fab:scheduled-reports:v1'
const MAX_MARKDOWN_BYTES = 8_000

// Trusted data selected from Orca's completed run history by the local inbox.
type VerifiedAutomationRun = Readonly<{
  automationId: string
  host: 'local' | 'remote'
  scheduledFor: number
}>

type DailyTarget = { automationId: string; period: string }

type Policy = {
  botId: string
  appId: string
  domain: 'feishu' | 'lark'
  chatId: string
  timezone: string
} & ({ mode: 'send' } | { mode: 'dry_run'; expiresAt: number })

type Ledger = { period: string } & (
  | { status: 'pending' }
  | { status: 'sent'; message_id: string }
  | { status: 'rejected'; feishuCode: number }
)

type Result =
  | { status: 'forbidden' | 'invalid_input' | 'target_unavailable' | 'storage_unavailable' }
  | { status: 'in_progress' | 'older_period' | 'delivery_unknown'; uuid: string }
  | { status: 'dry_run'; period: string; botId: string; appId: string; chatId: string }
  | { status: 'rejected'; uuid: string; feishuCode: number }
  | { status: 'duplicate'; uuid: string; message_id: string }
  | { status: 'sent'; uuid: string; message_id: string; receiptSaved: boolean }

type BindingDeps = {
  botStore: Pick<BotStore, 'getConfig'>
  sessions: Pick<SessionStore, 'get'>
  botManager: Pick<FeishuBotManager, 'getClient'>
}

export function getBoundGroupClient(deps: BindingDeps, target: Omit<Policy, 'mode' | 'timezone'>) {
  const { botId, appId, domain, chatId } = target
  const binding = deps.sessions.get(botId, makeSessionKey('group', chatId, ''))
  const bot = deps.botStore.getConfig(botId)
  if (!bot?.enabled || bot.appId !== appId || bot.domain !== domain ||
      bot.triggers.denyChats.includes(chatId) ||
      binding?.chatId !== chatId ||
      binding.chatType !== 'group' || !binding.orcaSessionId || !binding.orcaHandle ||
      binding.paused) return
  const client = deps.botManager.getClient(botId)
  const origin = domain === 'feishu' ? 'https://open.feishu.cn' : 'https://open.larksuite.com'
  if (client?.appId === appId && client.domain === origin) return client
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readPolicy(raw: unknown, automationId: string, now: number): Policy | undefined {
  const policies = object(raw)
  const entry = policies && Object.hasOwn(policies, automationId)
    ? object(policies[automationId])
    : undefined
  if (
    !entry ||
    typeof entry.botId !== 'string' || !entry.botId ||
    typeof entry.appId !== 'string' || !/^cli_[a-fA-F0-9]{16}$/.test(entry.appId) ||
    (entry.domain !== 'feishu' && entry.domain !== 'lark') ||
    typeof entry.chatId !== 'string' || !/^oc_[a-zA-Z0-9_]+$/.test(entry.chatId) ||
    typeof entry.timezone !== 'string' || !entry.timezone
  ) return

  const { botId, appId, domain, chatId, timezone } = entry
  if (entry.mode === 'send') return { botId, appId, domain, chatId, timezone, mode: 'send' }
  if (entry.mode === 'dry_run' && typeof entry.expiresAt === 'number' &&
      Number.isFinite(entry.expiresAt) && entry.expiresAt > now) {
    return { botId, appId, domain, chatId, timezone, mode: 'dry_run', expiresAt: entry.expiresAt }
  }
}

function reportPeriod(scheduledFor: number, timezone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(scheduledFor)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
  }
}

function readLedger(raw: unknown): Ledger | undefined {
  const entry = object(raw)
  if (!entry || typeof entry.period !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.period)) {
    return
  }
  const { period, status } = entry
  if (status === 'pending') return { period, status }
  if (status === 'sent' && typeof entry.message_id === 'string' && entry.message_id) {
    return { period, status, message_id: entry.message_id }
  }
  if (status === 'rejected' && typeof entry.feishuCode === 'number') {
    return { period, status, feishuCode: entry.feishuCode }
  }
}

export function createScheduledReportSender(deps: BindingDeps & {
  host: OrcaWorkerApi['host']
  loadPolicies?: () => Promise<unknown>
}) {
  const active = new Set<string>()

  async function sendScheduled(run: VerifiedAutomationRun | null, input: unknown): Promise<Result> {
    const now = Date.now()
    if (run?.host !== 'local' || !run.automationId ||
        !Number.isSafeInteger(run.scheduledFor) || run.scheduledFor <= 0 ||
        run.scheduledFor > now) return { status: 'forbidden' }

    const payload = object(input)
    const markdown = payload && Object.keys(payload).length === 1 &&
      Object.hasOwn(payload, 'markdown') && typeof payload.markdown === 'string'
      ? payload.markdown.trim()
      : ''
    if (!markdown || Buffer.byteLength(markdown) > MAX_MARKDOWN_BYTES) {
      return { status: 'invalid_input' }
    }
    const content = buildMarkdownPost(markdown)
    if (Buffer.byteLength(content) > 24_000) return { status: 'invalid_input' }

    let policy: Policy | undefined
    try {
      const value = deps.loadPolicies
        ? await deps.loadPolicies()
        : (await callHostWithRetry(() => deps.host.call('storage.get', { key: POLICY_KEY }))).value
      policy = readPolicy(value, run.automationId, Date.now())
    } catch {
      return { status: 'storage_unavailable' }
    }
    const period = policy && reportPeriod(run.scheduledFor, policy.timezone)
    if (!policy || !period) return { status: 'forbidden' }

    return deliver({ automationId: run.automationId, period }, policy, content)
  }

  async function sendBackfill(
    target: DailyTarget & Policy, markdown: string, stillAuthorized: () => Promise<boolean>
  ): Promise<Result> {
    if (target.mode !== 'send') return { status: 'forbidden' }
    const content = buildMarkdownPost(markdown)
    if (Buffer.byteLength(content) > 24_000) return { status: 'invalid_input' }
    return deliver(target, target, content, stillAuthorized)
  }

  async function deliver(
    { automationId, period }: DailyTarget, policy: Policy, content: string,
    stillAuthorized?: () => Promise<boolean>
  ): Promise<Result> {
    const { botId, appId, domain, chatId } = policy
    const boundClient = () => getBoundGroupClient(deps, policy)
    if (!boundClient()) return { status: 'target_unavailable' }
    if (policy.mode === 'dry_run') return { status: 'dry_run', period, botId, appId, chatId }

    const uuid = createHash('sha256').update(`fab:daily:v1:${automationId}:${period}`)
      .digest('hex').slice(0, 36)
    if (active.has(automationId)) return { status: 'in_progress', uuid }
    active.add(automationId)
    const ledgerKey = `fab:scheduled-report-ledger:v1:${createHash('sha256')
      .update(automationId).digest('hex')}`
    const save = (value: Ledger) =>
      callHostWithRetry(() => deps.host.call('storage.set', { key: ledgerKey, value }))

    try {
      const { value } = await callHostWithRetry(() => deps.host.call('storage.get', { key: ledgerKey }))
      const prior = readLedger(value)
      if (value !== null && !prior) return { status: 'storage_unavailable' }
      if (prior && prior.period > period) return { status: 'older_period', uuid }
      if (prior?.period === period) {
        if (prior.status === 'sent') return { status: 'duplicate', uuid, message_id: prior.message_id }
        if (prior.status === 'pending') return { status: 'delivery_unknown', uuid }
        if (!stillAuthorized) return { status: 'rejected', uuid, feishuCode: prior.feishuCode }
      }
      if (stillAuthorized && !await stillAuthorized()) return { status: 'forbidden' }

      // After a crash at any point from this write onwards, repeat invocations
      // must leave the cycle alone. Feishu's UUID window is only one hour.
      await save({ period, status: 'pending' })
      if (stillAuthorized && !await stillAuthorized()) return { status: 'delivery_unknown', uuid }
      const client = boundClient()
      if (!client) return stillAuthorized ? { status: 'delivery_unknown', uuid } : { status: 'target_unavailable' }
      const result = await sendScheduledMarkdownPost(client, { chatId, content, uuid })
      if (result.status === 'delivery_unknown') return { ...result, uuid }
      const receiptSaved = await save({ period, ...result }).then(() => true, () => false)
      return result.status === 'sent' ? { ...result, uuid, receiptSaved } : { ...result, uuid }
    } catch {
      return { status: 'storage_unavailable' }
    } finally {
      active.delete(automationId)
    }
  }

  return Object.assign(sendScheduled, { sendBackfill })
}
