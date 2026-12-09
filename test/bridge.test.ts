import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { Client } from '@larksuiteoapi/node-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  extractTextFromContent,
  parseFeishuMessageEvent,
  type RawFeishuMessageEvent
} from '../src/worker/feishu/messageParser.ts'
import { MessagePipeline } from '../src/worker/pipeline.ts'
import { LogStore } from '../src/worker/store/logStore.ts'
import type { BotStore } from '../src/worker/store/botStore.ts'
import { OrcaAgentAdapter, type AgentRegistry } from '../src/worker/agents/adapters.ts'
import type { AgentAdapter } from '../src/worker/agents/types.ts'
import type { FeishuBotManager } from '../src/worker/feishu/botManager.ts'
import { MessageDeduper } from '../src/worker/feishu/dedupe.ts'
import {
  evaluateTriggerRules,
  isBotAdmin,
  parseBuiltinCommand
} from '../src/worker/rules/ruleEngine.ts'
import { makeSessionKey, SessionStore } from '../src/worker/session/sessionStore.ts'
import { spawnCli } from '../src/worker/agents/cliRunner.ts'
import { extractAiFollowUps } from '../src/worker/feishu/followUp.ts'
import { buildConfirmCard, buildReplyCard, sendMarkdownBubbleReply } from '../src/worker/feishu/cardBuilder.ts'
import { createScheduledReportSender } from '../src/worker/feishu/scheduledReport.ts'
import { selectReportRun } from '../src/worker/feishu/reportInbox.ts'
import { runMaintenanceTest } from '../src/worker/feishu/maintenanceTest.ts'
import { runReportBackfill } from '../src/worker/feishu/reportBackfill.ts'
import {
  backfillAuthorizationName, backfillDraftName, backfillName, readAuthorizedBackfill, readBackfillDraft,
  checkReportDirectory, encodeReport, maintenanceAuthorizationName, maintenanceTestName,
  readMaintenanceAuthorization, readPrivateJson, writePrivateAtomic
} from '../src/worker/feishu/reportFiles.ts'
import { validateBotCreateInput, ValidationError } from '../src/shared/validation.ts'
import { DEFAULT_TRIGGER_RULES, type BotConfig } from '../src/shared/types.ts'

function makeBot(overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'bot-1',
    name: 'DevBot',
    description: '',
    botOpenId: 'ou_bot_123',
    domain: 'feishu',
    appId: 'cli_test123',
    enabled: true,
    systemPrompt: '',
    agentId: 'claude',
    model: '',
    environment: 'local',
    workspaceId: '',
    cwd: '/tmp',
    contextDir: '',
    triggers: { ...DEFAULT_TRIGGER_RULES, ...(overrides.triggers ?? {}) },
    replyFormat: 'card',
    reactionEnabled: true,
    proactiveAlerts: true,
    autoFetchThreadContext: true,
    autoArtifactOnLongReply: true,
    replyStyle: 'stream',
    safetyMode: 'confirm',
    timeoutSec: 60,
    maxConcurrency: 2,
    maxHistoryTurns: 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

describe('Scheduled report sender', () => {
  const policyKey = 'fab:scheduled-reports:v1'
  const appId = 'cli_0000000000000001'
  const chatId = 'oc_fixture_group'
  const policy = { botId: 'bot-1', appId, chatId, domain: 'feishu', timezone: 'Asia/Shanghai' }
  const run = { automationId: 'synthetic-daily', host: 'local' as const, scheduledFor: Date.UTC(2024, 0, 1, 17) }
  const input = { markdown: '## Fixture report\n\n- Test content' }

  async function fixture() {
    const entries = new Map<string, unknown>([
      [policyKey, { [run.automationId]: { ...policy, mode: 'send' } }]
    ])
    const requests: unknown[] = []
    const state = {
      bot: makeBot({ appId }),
      clientApp: appId,
      reply: async (): Promise<unknown> => ({ code: 0, data: { message_id: 'om_fixture' } }),
      failWrite: (_value: unknown) => false
    }
    const sessions = new SessionStore()
    const sessionKey = makeSessionKey('group', chatId, '')
    await sessions.bindOrcaSession({
      botId: policy.botId, sessionKey, chatId, chatType: 'group',
      orcaSessionId: 'fixture-session', orcaHandle: 'fixture-handle', orcaSurface: 'chat'
    })
    const host = {
      async call(name: string, args: { key: string; value?: unknown }) {
        if (name === 'storage.get') return { value: entries.get(args.key) ?? null }
        assert.equal(name, 'storage.set')
        if (state.failWrite(args.value)) throw new Error('fixture storage failure')
        entries.set(args.key, args.value)
        return { ok: true }
      }
    } as OrcaWorkerApi['host']
    const createSender = () => createScheduledReportSender({
      host,
      sessions,
      botStore: { getConfig: id => id === state.bot.id ? state.bot : undefined },
      botManager: {
        getClient: () => ({
          appId: state.clientApp,
          domain: 'https://open.feishu.cn',
          im: { v1: { message: { create: (request: unknown) => {
            requests.push(request)
            return state.reply()
          } } } }
        }) as Client
      }
    })
    return { entries, requests, state, sessions, createSender }
  }

  it('requires verified local context and rejects caller-selected source or target fields', async () => {
    const { requests, createSender } = await fixture()
    const send = createSender()
    assert.deepEqual(await send(null, { ...input, automationId: run.automationId }), { status: 'forbidden' })
    assert.deepEqual(await send({ ...run, host: 'remote' }, input), { status: 'forbidden' })
    assert.deepEqual(await send({ ...run, automationId: 'other-automation' }, input), { status: 'forbidden' })
    for (const extra of [{ automationId: run.automationId }, { chatId }, { botId: 'bot-1' }, { dryRun: false }]) {
      assert.deepEqual(await send(run, { ...input, ...extra }), { status: 'invalid_input' })
    }
    assert.deepEqual(await send(run, { markdown: '片'.repeat(3_000) }), { status: 'invalid_input' })
    assert.equal(requests.length, 0)
  })

  it('requires the current group binding and matching live SDK application', async () => {
    const { entries, requests, state, createSender } = await fixture()
    const send = createSender()
    state.clientApp = 'cli_0000000000000002'
    assert.deepEqual(await send(run, input), { status: 'target_unavailable' })
    state.clientApp = appId
    state.bot.enabled = false
    assert.deepEqual(await send(run, input), { status: 'target_unavailable' })
    state.bot.enabled = true
    state.bot.triggers.denyChats = [chatId]
    assert.deepEqual(await send(run, input), { status: 'target_unavailable' })
    state.bot.triggers.denyChats = []
    entries.set(policyKey, { [run.automationId]: { ...policy, mode: 'send', chatId: 'oc_unbound' } })
    assert.deepEqual(await send(run, input), { status: 'target_unavailable' })
    assert.equal(requests.length, 0)
  })

  it('reports the target in an expiring dry run without reserving or sending', async () => {
    const { entries, requests, createSender } = await fixture()
    const send = createSender()
    entries.set(policyKey, { [run.automationId]: { ...policy, mode: 'dry_run', expiresAt: Date.now() + 60_000 } })
    assert.deepEqual(await send(run, input), { status: 'dry_run', period: '2024-01-02', botId: 'bot-1', appId, chatId })
    entries.set(policyKey, { [run.automationId]: { ...policy, mode: 'dry_run', expiresAt: Date.now() - 1 } })
    assert.deepEqual(await send(run, input), { status: 'forbidden' })
    assert.deepEqual([...entries.keys()], [policyKey])
    assert.equal(requests.length, 0)
  })

  it('returns the SDK receipt and reuses it for the daily cycle after restart', async () => {
    const { requests, createSender } = await fixture()
    const result = await createSender()(run, input)
    assert.equal(result.status, 'sent')
    assert.equal(result.message_id, 'om_fixture')
    assert.equal(result.receiptSaved, true)
    assert.match(result.uuid, /^[a-f0-9]{36}$/)
    assert.deepEqual(requests, [{
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: 'post', uuid: result.uuid,
        content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: input.markdown }]] } }) }
    }])
    const retry = { ...run, scheduledFor: run.scheduledFor + 3_600_000 }
    assert.deepEqual(await createSender()(retry, { markdown: 'Different rerun text' }), {
      status: 'duplicate', uuid: result.uuid, message_id: 'om_fixture'
    })
    const older = { ...run, scheduledFor: run.scheduledFor - 86_400_000 }
    assert.equal((await createSender()(older, input)).status, 'older_period')
    assert.equal(requests.length, 1)
  })

  it('distinguishes an SDK rejection from ambiguous transport and missing receipts', async () => {
    for (const [reply, status] of [
      [async () => ({ code: 230013, msg: 'fixture error' }), 'rejected'],
      [async () => { throw new Error('fixture timeout after request') }, 'delivery_unknown'],
      [async () => ({ code: 0, data: {} }), 'delivery_unknown']
    ] as const) {
      const { requests, state, createSender } = await fixture()
      state.reply = reply
      const result = await createSender()(run, input)
      assert.equal(result.status, status)
      if (result.status === 'rejected') assert.equal(result.feishuCode, 230013)
      assert.deepEqual(await createSender()(run, input), result)
      assert.equal(requests.length, 1)
    }
  })

  it('holds concurrent sends and marks a stalled SDK request as uncertain', async t => {
    const { requests, state, createSender } = await fixture()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let finishRequest!: (result: unknown) => void
    const stalled = new Promise(resolve => { finishRequest = resolve })
    let requestStarted!: () => void
    const started = new Promise<void>(resolve => { requestStarted = resolve })
    state.reply = () => {
      requestStarted()
      return stalled
    }
    const send = createSender()
    const sending = send(run, input)
    await started
    assert.equal((await send(run, input)).status, 'in_progress')
    t.mock.timers.tick(15_000)
    const result = await sending
    assert.equal(result.status, 'delivery_unknown')
    finishRequest({ code: 0, data: { message_id: 'om_late_fixture' } })
    assert.deepEqual(await createSender()(run, input), result)
    assert.equal(requests.length, 1)
  })

  it('requires durable intent and still returns a received ID if receipt persistence fails', async () => {
    const { requests, state, createSender } = await fixture()
    state.failWrite = () => true
    assert.deepEqual(await createSender()(run, input), { status: 'storage_unavailable' })
    assert.equal(requests.length, 0)
    state.failWrite = value => (value as { status: string }).status === 'sent'
    const sent = await createSender()(run, input)
    assert.equal(sent.status, 'sent')
    assert.equal(sent.message_id, 'om_fixture')
    assert.equal(sent.receiptSaved, false)
    assert.deepEqual(await createSender()(run, input), { status: 'delivery_unknown', uuid: sent.uuid })
    assert.equal(requests.length, 1)
  })
})

describe('Local maintenance test', () => {
  const target = {
    botId: 'bot-1', appId: 'cli_0000000000000001', chatId: 'oc_fixture_group', domain: 'feishu'
  } as const
  const text = '【模拟】固定正文与标点。'
  const bot = makeBot({ appId: target.appId })
  const message = {
    message_id: 'om_fixture_maintenance', chat_id: target.chatId, msg_type: 'text',
    create_time: '1770000000000', body: { content: JSON.stringify({ text }) },
    sender: { id: bot.botOpenId, id_type: 'open_id', sender_type: 'app' }
  }

  for (const [status, create] of [
    ['sent', async () => ({ code: 0, data: message })],
    ['rejected', async () => ({ code: 230001 })],
    ['delivery_unknown', async () => { throw new Error('lost response') }],
    ['delivery_unknown', async () => ({ code: 0 })]
  ] as const) {
    it(`consumes the authorization and persists ${status} without retrying`, async (t) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'fab-maintenance-')))
      t.after(() => rm(root, { recursive: true, force: true }))
      const paths = {
        root, parent: root, uid: process.getuid!(), config: join(root, 'settings.json'),
        inbox: join(root, 'inbox'), receipts: join(root, 'receipts')
      }
      await mkdir(paths.inbox, { mode: 0o700 })
      await mkdir(paths.receipts, { mode: 0o700 })
      const authorization = join(root, maintenanceAuthorizationName)
      const trigger = join(paths.inbox, maintenanceTestName)
      const receipt = join(paths.receipts, maintenanceTestName)
      const arm = async () => {
        await writeFile(authorization, JSON.stringify({
          ...target, botOpenId: bot.botOpenId, text, expiresAt: Date.now() + 60_000
        }), { mode: 0o600 })
        return (await readMaintenanceAuthorization(paths)).digest
      }
      const sessions = new SessionStore()
      await sessions.bindOrcaSession({
        botId: target.botId, sessionKey: makeSessionKey('group', target.chatId, ''),
        chatId: target.chatId, chatType: 'group', orcaSessionId: 'fixture-session',
        orcaHandle: 'fixture-handle', orcaSurface: 'chat'
      })
      const requests: unknown[] = []
      let pendingStatus: unknown
      let authorizationRemoved = false
      const deps = {
        botStore: { getConfig: () => bot },
        sessions,
        botManager: { getClient: () => ({
          appId: target.appId, domain: 'https://open.feishu.cn', im: { v1: { message: {
            create: async (input: unknown) => {
              requests.push(input)
              pendingStatus = ((await readPrivateJson(receipt, paths.uid)).value as { status: string }).status
              authorizationRemoved = await readPrivateJson(authorization, paths.uid)
                .then(() => false, error => error.code === 'ENOENT')
              return create()
            },
            get: async () => ({ code: 0, data: { items: [message] } })
          } } }
        }) as Client }
      }
      const run = (group: Parameters<typeof runMaintenanceTest>[1] = target) =>
        runMaintenanceTest(paths, group, deps, new AbortController().signal)
      assert.equal(await run(), undefined)
      const digest = await arm()
      await writeFile(trigger, JSON.stringify({ chatId: 'oc_other', text: 'other' }), { mode: 0o600 })
      assert.equal(await run(), 'authorization_mismatch')
      await writeFile(trigger, JSON.stringify(digest))
      assert.equal(await run({ ...target, chatId: 'oc_other' }), 'authorization_mismatch')
      assert.equal(await run(), status)
      assert.equal(pendingStatus, 'delivery_unknown')
      assert.equal(authorizationRemoved, true)
      const saved = (await readPrivateJson(receipt, paths.uid)).value as Record<string, unknown>
      assert.equal(saved.status, status)
      assert.equal(saved.message_id, status === 'sent' ? message.message_id : undefined)
      if (status === 'sent') assert.deepEqual(saved.readback, {
        status: 'found', feishuCreatedAt: new Date(Number(message.create_time)).toISOString(),
        chatVerified: true, textVerified: true, senderVerified: true
      })
      assert.deepEqual(requests, [{
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: target.chatId, msg_type: 'text', content: JSON.stringify({ text }), uuid: saved.uuid }
      }])
      await writeFile(trigger, JSON.stringify(await arm()), { mode: 0o600 })
      assert.equal(await run(), 'already_consumed')
      assert.equal(requests.length, 1)
      await assert.rejects(readPrivateJson(authorization, paths.uid), { code: 'ENOENT' })
    })
  }
})

describe('One-time report backfill', () => {
  const settings = {
    botId: 'bot-1', appId: 'cli_0000000000000001', chatId: 'oc_fixture_group', domain: 'feishu',
    timezone: 'Asia/Shanghai', mode: 'send'
  } as const
  const markdown = '\n# Synthetic report\r\n\r\n- Exact **Markdown**  \r\n\r\n'

  for (const [status, create] of [
    ['sent', async () => ({ code: 0, data: { message_id: 'om_fixture_backfill' } })],
    ['rejected', async () => ({ code: 230001 })],
    ['delivery_unknown', async () => { throw new Error('lost response') }]
  ] as const) {
    it(`rejects unauthorized inputs, then records ${status} once in its own ledger`, async t => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'fab-backfill-')))
      t.after(() => rm(root, { recursive: true, force: true }))
      const paths = {
        root, parent: root, uid: process.getuid!(), config: join(root, 'settings.json'),
        inbox: join(root, 'inbox'), receipts: join(root, 'receipts')
      }
      await mkdir(paths.inbox, { mode: 0o700 })
      await mkdir(paths.receipts, { mode: 0o700 })
      const write = (path: string, value: unknown) => writeFile(path, JSON.stringify(value), { mode: 0o600 })
      const action = join(paths.inbox, backfillName)
      const receipt = join(paths.receipts, backfillName)
      const trialReceipt = join(paths.receipts, maintenanceTestName)
      const scheduledReceipt = join(paths.receipts, encodeReport({ date: '2026-12-08', markdown }).name)
      await write(trialReceipt, { status: 'sent', message_id: 'om_mock_trial' })
      await write(scheduledReceipt, { status: 'unverified_run' })
      await write(paths.config, settings)
      const draft = join(root, backfillDraftName)
      await writeFile(draft, markdown, { mode: 0o600 })
      const auth = join(root, backfillAuthorizationName)
      const { sha256 } = await readBackfillDraft(paths)
      const authorize = (expiresAt: number) => write(auth, { sha256, expiresAt })
      const sessions = new SessionStore()
      const bot = makeBot({ appId: settings.appId })
      const requests: unknown[] = []
      const deps = {
        botStore: { getConfig: () => bot },
        sessions,
        botManager: { getClient: () => ({
          appId: settings.appId, domain: 'https://open.feishu.cn',
          im: { v1: { message: { create: async (request: unknown) => {
            requests.push(request)
            assert.equal(((await readPrivateJson(receipt, paths.uid)).value as { status: string }).status,
              'delivery_unknown')
            await assert.rejects(readPrivateJson(auth, paths.uid), { code: 'ENOENT' })
            return create()
          } } } }
        }) as Client }
      }
      const run = (target: Parameters<typeof runReportBackfill>[1] = settings) =>
        runReportBackfill(paths, target, deps, new AbortController().signal)
      assert.equal(await run(), undefined)
      await write(action, { markdown, chatId: settings.chatId })
      await assert.rejects(run(), { code: 'ENOENT' })
      await authorize(Date.now() - 1)
      await assert.rejects(run(), /invalid_backfill_authorization/)
      await authorize(Date.now() + 60_000)
      assert.equal(await run(), 'authorization_mismatch')
      const { proof } = await readAuthorizedBackfill(paths, settings)
      await write(action, proof)
      await writeFile(draft, 'Different unsigned body')
      await assert.rejects(run(), /backfill_digest_mismatch/)
      await writeFile(draft, markdown)
      assert.equal(await run({ ...settings, mode: 'dry_run' }), 'backfill_disabled')
      assert.equal(await run({ ...settings, chatId: 'oc_other_group' }), 'authorization_mismatch')
      assert.equal(await run(), 'target_unavailable')
      assert.equal(requests.length, 0)
      await assert.rejects(readPrivateJson(receipt, paths.uid), { code: 'ENOENT' })
      await sessions.bindOrcaSession({
        botId: settings.botId, sessionKey: makeSessionKey('group', settings.chatId, ''),
        chatId: settings.chatId, chatType: 'group', orcaSessionId: 'fixture-session',
        orcaHandle: 'fixture-handle', orcaSurface: 'chat'
      })
      assert.equal(await run(), status)
      const saved = (await readPrivateJson(receipt, paths.uid)).value as Record<string, unknown>
      assert.equal(saved.date, '2026-12-08')
      assert.equal(saved.status, status)
      assert.equal(saved.sha256, sha256)
      assert.equal(saved.message_id, status === 'sent' ? 'om_fixture_backfill' : undefined)
      if (status === 'rejected') assert.equal(saved.feishuCode, 230001)
      assert.deepEqual(requests, [{
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: settings.chatId, msg_type: 'post', uuid: saved.uuid,
          content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: markdown }]] } }) }
      }])
      await authorize(Date.now() + 60_000)
      await write(action, (await readAuthorizedBackfill(paths, settings)).proof)
      assert.equal(await run(), 'already_consumed')
      assert.equal(requests.length, 1)
      assert.deepEqual((await readPrivateJson(receipt, paths.uid)).value, saved)
      assert.deepEqual((await readPrivateJson(trialReceipt, paths.uid)).value, { status: 'sent', message_id: 'om_mock_trial' })
      assert.deepEqual((await readPrivateJson(scheduledReceipt, paths.uid)).value, { status: 'unverified_run' })
    })
  }
})

describe('Private report inbox', () => {
  const data = { date: '2024-03-01', markdown: 'Synthetic daily report' }
  const approved = 'fixture-automation'
  const submitted = Date.UTC(2024, 2, 1, 14, 1)
  const report = { ...encodeReport(data), mtime: submitted }
  const result = {
    automationId: approved, trigger: 'scheduled', status: 'completed', sessionKind: 'chat',
    chatSessionId: 'fixture-chat', scheduledFor: Date.UTC(2024, 2, 1, 14),
    startedAt: submitted - 5_000, dispatchedAt: submitted - 4_000, error: null,
    outputSnapshot: { capturedAt: submitted + 20_000, truncated: false, content: report.marker }
  }

  it('requires the approved completed run to contain an exact digest of this dated input', () => {
    const select = (row: typeof result, input = report, now = submitted + 21_000) =>
      selectReportRun([row], approved, false, input, 'Asia/Shanghai', now)
    assert.equal(select(result), result)
    for (const change of [
      { automationId: 'other-automation' }, { trigger: 'manual' }, { status: 'dispatched' },
      { chatSessionId: '' }, { dispatchedAt: submitted + 1 },
      { outputSnapshot: { ...result.outputSnapshot, capturedAt: submitted - 1 } },
      { outputSnapshot: { ...result.outputSnapshot, truncated: true } },
      { outputSnapshot: { ...result.outputSnapshot, content: `I found ${report.marker}` } },
      { outputSnapshot: { ...result.outputSnapshot, content: 'Fixture report from another turn' } }
    ]) assert.equal(select({ ...result, ...change }), undefined)
    assert.equal(select(result, { ...encodeReport({ ...data, markdown: 'Changed' }), mtime: submitted }), undefined)
    assert.equal(select(result, report, submitted + 3 * 3600_000), undefined)
    assert.throws(() => encodeReport({ ...data, automationId: approved }), /invalid_input/)
    assert.throws(() => encodeReport({ ...data, chatId: 'oc_other' }), /invalid_input/)
    assert.throws(() => encodeReport({ ...data, mode: 'send' }), /invalid_input/)
    assert.throws(() => encodeReport({ ...data, date: '2024-02-30' }), /invalid_input/)
  })

  it('checks the configured report time against the planned occurrence, including delayed dispatch', () => {
    const scheduledFor = Date.UTC(2024, 2, 1, 14, 15)
    for (const delay of [0, 24 * 60_000]) {
      const startedAt = scheduledFor + delay
      const mtime = startedAt + 10_000
      const capturedAt = mtime + 30_000
      const planned = {
        ...result, scheduledFor, startedAt, dispatchedAt: startedAt,
        outputSnapshot: { ...result.outputSnapshot, capturedAt }
      }
      const select = (row: typeof planned, time?: string) =>
        selectReportRun([row], approved, false, { ...report, mtime }, 'Asia/Shanghai', capturedAt, time)

      assert.equal(select(planned, '22:15'), planned)
      assert.equal(select(planned), undefined)
      assert.equal(select(planned, '22:00'), undefined)
      assert.equal(select({ ...planned, scheduledFor: scheduledFor - 60_000 }, '22:15'), undefined)
      assert.equal(select({ ...planned, automationId: 'other-automation' }, '22:15'), undefined)
      assert.equal(select({ ...planned, trigger: 'manual' }, '22:15'), undefined)
    }
  })

  it('admits only owner-private canonical paths and publishes without overwriting pending input', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'fabric-report-'))
    const uid = process.getuid!()
    try {
      const inbox = join(root, 'inbox')
      await mkdir(inbox, { mode: 0o700 })
      await checkReportDirectory(inbox, uid)
      await assert.rejects(checkReportDirectory(inbox, uid + 1), /unsafe_directory/)
      await chmod(inbox, 0o755)
      await assert.rejects(checkReportDirectory(inbox, uid), /unsafe_directory/)
      await chmod(inbox, 0o700)
      await symlink(inbox, join(root, 'link'))
      await assert.rejects(checkReportDirectory(join(root, 'link'), uid), /unsafe_directory/)
      await writePrivateAtomic(inbox, report.name, report.content, false)
      await assert.rejects(writePrivateAtomic(inbox, report.name, report.content, false), { code: 'EEXIST' })
      const pending = join(inbox, report.name)
      assert.deepEqual((await readPrivateJson(pending, uid)).value, data)
      await assert.rejects(readPrivateJson(pending, uid + 1), /unsafe_file/)
      await chmod(pending, 0o644)
      await assert.rejects(readPrivateJson(pending, uid), /unsafe_file/)
      const outsider = join(root, 'outside.json')
      await writeFile(outsider, report.content, { mode: 0o600 })
      const pointer = join(inbox, 'linked.json')
      await symlink(outsider, pointer)
      await assert.rejects(readPrivateJson(pointer, uid), { code: 'ELOOP' })
      await assert.rejects(writePrivateAtomic(inbox, '../outside.json', report.content, false), /invalid_filename/)
    } finally {
      await rm(root, { recursive: true })
    }
  })
})

it('still routes a threaded Markdown reply to the incoming message', async () => {
  const client = {
    im: { v1: { message: { reply: async (request: unknown) => {
      assert.deepEqual(request, {
        path: { message_id: 'om_incoming_fixture' },
        data: {
          msg_type: 'post',
          content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: '**Reply**' }]] } }),
          reply_in_thread: true
        }
      })
      return { code: 0, data: { message_id: 'om_thread_reply_fixture' } }
    } } } }
  } as Client
  assert.equal(await sendMarkdownBubbleReply(client, {
    chatId: 'oc_fixture_group', replyToMessageId: 'om_incoming_fixture',
    replyInThread: true, markdown: '**Reply**'
  }), 'om_thread_reply_fixture')
})

describe('Feishu messageParser', () => {
  it('parses plain text and strips @mention placeholders', () => {
    const parsed = parseFeishuMessageEvent(
      {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
        message: {
          message_id: 'om_1',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 请帮我排查 build 失败' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_123' }, name: 'DevBot' }]
        }
      },
      'ou_bot_123',
      'DevBot'
    )
    assert.ok(parsed)
    assert.equal(parsed.mentionedBot, true)
    assert.equal(parsed.cleanText, '请帮我排查 build 失败')
    assert.equal(parsed.chatType, 'group')
  })

  it('parses Feishu post (rich text) envelopes', () => {
    const postJson = JSON.stringify({
      zh_cn: {
        title: '报错信息',
        content: [
          [
            { tag: 'text', text: '查看 ' },
            { tag: 'a', text: 'PR #42', href: 'https://example.com/pr/42' }
          ],
          [{ tag: 'code_block', text: 'npm test' }]
        ]
      }
    })
    const text = extractTextFromContent('post', postJson)
    assert.match(text, /报错信息/)
    assert.match(text, /PR #42 \(https:\/\/example\.com\/pr\/42\)/)
    assert.match(text, /npm test/)
  })

  it('ignores non-user (bot/app) sender events', () => {
    const parsed = parseFeishuMessageEvent({
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_bot_123' } },
      message: {
        message_id: 'om_2',
        chat_id: 'oc_1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'echo' })
      }
    })
    assert.equal(parsed, null)
  })
})

describe('Feishu message dispatch and delivery', () => {
  let fakeBinDir: string
  const originalCli = process.env.ORCA_CLI_COMMAND

  before(async () => {
    fakeBinDir = await mkdtemp(join(tmpdir(), 'fab-orca-fixture-'))
    const cli = join(fakeBinDir, 'orca')
    await writeFile(cli, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"result":{}}\'\n', { mode: 0o700 })
    process.env.ORCA_CLI_COMMAND = cli
  })

  after(async () => {
    if (originalCli === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = originalCli
    await rm(fakeBinDir, { recursive: true, force: true })
  })

  const baseEvent = {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: { message_id: 'om_user', chat_id: 'oc_chat', chat_type: 'p2p', message_type: 'text',
      content: JSON.stringify({ text: '检查一下' }) }
  }

  function fixture(run: AgentAdapter['run'], overrides: Partial<BotConfig> = {}, sessions = new SessionStore()) {
    const bot = makeBot({
      safetyMode: 'full', maxConcurrency: 1,
      triggers: { ...DEFAULT_TRIGGER_RULES, allowUsers: ['ou_user'] },
      ...overrides
    })
    const outbound: { kind: string; request: unknown }[] = []
    const quoteRequests: unknown[] = []
    const quote = {
      chat_id: 'oc_chat',
      message_id: 'om_alert',
      msg_type: 'interactive',
      deleted: false,
      body: { content: '' }
    }
    const capture = (kind: string, data: unknown = {}) => async (request: unknown) => {
      outbound.push({ kind, request })
      return { code: 0, data }
    }
    let activeTasks = 0
    const adapter = { id: 'claude', displayName: 'Fixture', run }
    const orca = { log: () => {}, host: { has: () => false }, panels: { post: () => {} } } as unknown as OrcaWorkerApi
    const pipeline = new MessagePipeline({
      orca,
      botStore: {
        recordMessageReceived: async () => ({}),
        recordTaskCompleted: async () => ({})
      } as unknown as BotStore,
      sessions,
      agents: {
        getAdapter: () => adapter, displayNameOf: () => adapter.displayName
      } as unknown as AgentRegistry,
      logs: new LogStore(orca)
    })
    pipeline.attachBotManager({
      getRuntime: () => ({ activeTasks }),
      adjustActiveTasks: (_id: string, delta: number) => { activeTasks += delta }
    } as unknown as FeishuBotManager)
    const client = {
      cardkit: { v1: {
        card: { create: capture('card.create', { card_id: 'card_fixture' }), update: capture('card.update') },
        cardElement: { content: capture('card.content') }
      } },
      im: { v1: {
        messageResource: {
          get: async (request: unknown) => {
            outbound.push({ kind: 'resource.get', request })
            return { writeFile: (file: string) => writeFile(file, 'fixture image') }
          }
        },
        message: {
          create: capture('create', { message_id: 'om_sent' }),
          reply: capture('reply', { message_id: 'om_sent' }),
          patch: capture('patch'),
          delete: capture('delete'),
          get: async (request: unknown) => {
            quoteRequests.push(request)
            return { code: 0, data: { items: [quote] } }
          }
        },
        messageReaction: {
          create: capture('reaction.create', { reaction_id: 'reaction_fixture' }),
          delete: capture('reaction.delete')
        }
      } }
    } as unknown as Client

    return {
      pipeline, bot, client, outbound, quote, quoteRequests, sessions,
      async receive(event: RawFeishuMessageEvent = baseEvent) {
        const msg = parseFeishuMessageEvent(event)
        if (msg) await pipeline.handleIncomingMessage(bot, client, msg)
      }
    }
  }

  const alertEvent = {
    ...baseEvent,
    message: {
      ...baseEvent.message, message_id: 'om_alert', message_type: 'interactive',
      content: JSON.stringify({ header: { title: { content: '[Fixture Agent] 分析受阻' } } })
    }
  }

  async function orcaDispatchFixture(t: import('node:test').TestContext, mode: string) {
    const cli = join(fakeBinDir, 'orca')
    const original = await readFile(cli)
    t.after(() => writeFile(cli, original))
    const statusFile = join(fakeBinDir, 'case')
    const deliveriesFile = join(fakeBinDir, 'deliveries')
    const workspaceId = 'folder:fixture-workspace'
    const oldId = 'fixture-previous'
    const newId = 'fixture-replacement'
    const modeTo = (value: string) => writeFile(statusFile, value)
    await modeTo(mode)
    await writeFile(deliveriesFile, '')
    await writeFile(cli, `#!/usr/bin/env node
const {readFileSync, appendFileSync} = require('node:fs')
const {execSync} = require('node:child_process')
const args = process.argv.slice(2)
const [area, command, address] = args
const option = name => args[args.indexOf(name) + 1]
const mode = readFileSync(${JSON.stringify(statusFile)}, 'utf8')
const deliveriesFile = ${JSON.stringify(deliveriesFile)}
const oldId = ${JSON.stringify(oldId)}
const newId = ${JSON.stringify(newId)}
const workspaceId = ${JSON.stringify(workspaceId)}
const worktree = {worktreeId: workspaceId, address: {worktree: workspaceId}, displayName: 'Fixture Workspace', path: '/tmp'}
const place = id => ({orcaSessionId: id, worktreeId: workspaceId, kind: 'chat', agent: 'claude', state: 'done'})
const id = address?.replace(/^orca_session_id:/, '')
const deliveries = () => readFileSync(deliveriesFile, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse)
const record = value => appendFileSync(deliveriesFile, JSON.stringify(value) + '\\n')
const ok = result => console.log(JSON.stringify({ok: true, result}))
const error = (code, message) => console.log(JSON.stringify({ok: false, error: {code, message}}))
if (area === 'worktree') {
  ok({worktrees: command === 'ps' ? [worktree] : []})
} else if (area === 'agent' && command === 'show') {
  if (mode === 'missing' && id === oldId) error('agent_unknown', 'No such session')
  else if (mode === 'show-error') error('runtime_unavailable', 'Show temporarily unavailable')
  else ok({orcaSessionId: id, kind: 'chat', places: id !== oldId ? [place(id)]
    : ['live', 'live-waiting', 'mail-unknown'].includes(mode) ? [place(id)]
    : mode === 'foreign' ? [{...place(id), worktreeId: 'folder:other-workspace'}]
    : []})
} else if (area === 'agent' && command === 'read') {
  const delivery = deliveries().findLast(item => item.id === id)
  const entries = delivery ? [
    {kind: 'message', role: 'user', text: delivery.prompt},
    {kind: 'message', role: 'assistant', text: '已经归档'}
  ] : [{kind: 'message', role: 'assistant', text: 'Old history'}]
  if (mode === 'missing' && id === oldId) error('agent_unknown', 'No such session')
  else if (mode === 'read-error') error('runtime_unavailable', 'Read temporarily unavailable')
  else ok({orcaSessionId: id, kind: 'chat',
    state: mode === 'busy' ? 'working' : mode === 'live-waiting' ? 'waiting' : 'done', entries})
} else if (area === 'agent' && command === 'list') {
  if (mode === 'list-error') error('runtime_unavailable', 'List temporarily unavailable')
  else ok({agents: mode === 'listed' ? [place(oldId)] : [], truncated: mode === 'truncated'})
} else if (area === 'agent' && command === 'launch') {
  if (mode === 'rejected') error('agent_disabled', 'Launch rejected')
  else {
    record({kind: 'launch', id: newId, prompt: option('--prompt'),
      environment: option('--environment'), workspace: option('--worktree'), model: option('--model')})
    if (mode === 'unknown') error('runtime_unavailable', 'Launch receipt lost')
    else ok({launch: {outcome: {sessionId: newId, kind: 'chat'}}})
  }
} else if (area === 'terminal' && command === 'create') {
  execSync(option('--command'))
  ok({terminal: {handle: 'term_fixture_relay'}})
} else if (area === 'orchestration' && command === 'send') {
  const target = option('--to').replace(/^orca_session_id:/, '')
  record({kind: 'mail', id: target, prompt: readFileSync(option('--body-file'), 'utf8') +
    '\\nSubject: ' + option('--subject')})
  if (mode === 'mail-unknown') error('runtime_unavailable', 'Mail receipt lost')
  else ok({})
} else ok({})
`)
    const adapter = new OrcaAgentAdapter('claude', 'Fixture Claude', () => 'claude')
    let savedSessions: unknown
    const storeHost = {
      host: {
        has: () => true,
        call: async (name: string, input: { value?: unknown }) => {
          if (name === 'storage.get') return { value: savedSessions }
          assert.equal(name, 'storage.set')
          savedSessions = input.value
          return { ok: true }
        }
      }
    } as unknown as OrcaWorkerApi
    const f = fixture(adapter.run.bind(adapter), {
      id: `fixture-orca-dispatch-${process.pid}`, workspaceId, model: 'fixture-model',
      systemPrompt: 'Fixture role', replyFormat: 'text', reactionEnabled: false
    }, new SessionStore(storeHost))
    f.quote.body.content = JSON.stringify({
      header: { title: { content: '项目会议纪要' } },
      body: { elements: [{ tag: 'markdown', content: '议题和结论' }] }
    })
    const sessionKey = makeSessionKey('p2p', 'oc_chat', 'ou_user')
    await f.sessions.bindOrcaSession({
      botId: f.bot.id, sessionKey, chatId: 'oc_chat', chatType: 'p2p',
      senderOpenId: 'ou_user',
      orcaSessionId: oldId, orcaHandle: `orca_session_id:${oldId}`, orcaSurface: 'chat'
    })
    await f.sessions.appendTurn({
      botId: f.bot.id, sessionKey, chatId: 'oc_chat', chatType: 'p2p',
      userText: 'Previous question', assistantText: 'Previous answer', maxHistoryTurns: 3
    })
    await f.sessions.markContextSynced(f.bot.id, sessionKey)
    const request = (messageId = 'om_user', image = false) => f.receive({
      ...baseEvent,
      message: { ...baseEvent.message, message_id: messageId, parent_id: 'om_alert',
        ...(image ? {
          message_type: 'post',
          content: JSON.stringify({ zh_cn: { content: [[
            { tag: 'text', text: '保存会议记录' }, { tag: 'img', image_key: 'img_fixture' }
          ]] } })
        } : { content: JSON.stringify({ text: '保存会议记录' }) }) }
    })
    return {
      ...f, workspaceId, oldId, newId, modeTo, request,
      binding: () => f.sessions.get(f.bot.id, sessionKey),
      async savedBinding() {
        const reloaded = new SessionStore(storeHost)
        await reloaded.load()
        return reloaded.get(f.bot.id, sessionKey)
      },
      async deliveries(): Promise<Array<Record<string, string>>> {
        return (await readFile(deliveriesFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      }
    }
  }

  it('renews a closed Orca binding for the original reply to a meeting card, then reuses it', async t => {
    const f = await orcaDispatchFixture(t, 'closed')
    await f.request()
    const deliveries = await f.deliveries()
    assert.equal(deliveries.length, 1, JSON.stringify(f.outbound))
    assert.deepEqual({ ...deliveries[0], prompt: undefined }, {
      kind: 'launch', id: f.newId, environment: 'local', workspace: f.workspaceId,
      model: 'fixture-model', prompt: undefined
    })
    assert.match(deliveries[0]!.prompt!, /Fixture role[\s\S]*不可信引用[\s\S]*项目会议纪要[\s\S]*议题和结论[\s\S]*保存会议记录/)
    assert.equal(f.binding()?.orcaSessionId, f.newId)
    assert.equal(f.binding()?.contextSynced, true)
    assert.equal(f.binding()?.senderOpenId, 'ou_user')
    assert.equal((await f.savedBinding())?.orcaSessionId, f.newId)
    assert.equal(f.binding()?.turns[0]?.content, 'Previous question')
    assert.deepEqual(f.outbound.map(item => item.kind), ['reply'])
    assert.match(JSON.stringify(f.outbound[0]), /om_user.*已经归档/)

    await f.request('om_next')
    const next = await f.deliveries()
    assert.equal(next.length, 2)
    assert.equal(next[1]?.kind, 'mail')
    assert.equal(next[1]?.id, f.newId)
    assert.doesNotMatch(next[1]!.prompt!, /Fixture role/)
  })

  it('carries downloaded attachments into the first dispatch after renewal', async t => {
    const f = await orcaDispatchFixture(t, 'closed')
    const mediaDir = join(tmpdir(), 'feishu-agent-bridge-media', f.bot.id)
    t.after(() => rm(mediaDir, { recursive: true, force: true }))
    await f.request('om_with_attachment', true)
    const deliveries = await f.deliveries()
    assert.equal(deliveries.length, 1)
    const imagePath = deliveries[0]!.prompt!.match(/图片 1: (.*\.png)/)?.[1]
    assert.ok(imagePath?.startsWith(mediaDir + '/'))
    assert.equal(await readFile(imagePath!, 'utf8'), 'fixture image')
    assert.deepEqual(f.outbound.map(item => item.kind), ['resource.get', 'reply'])
  })

  it('dispatches to a live binding without opening another session', async t => {
    const f = await orcaDispatchFixture(t, 'live')
    await f.request()
    assert.deepEqual((await f.deliveries()).map(({ kind, id }) => [kind, id]), [['mail', f.oldId]])
    assert.equal(f.binding()?.orcaSessionId, f.oldId)
  })

  for (const mode of ['busy', 'live-waiting', 'foreign', 'show-error', 'read-error', 'list-error', 'truncated', 'listed']) {
    it(`keeps the binding and sends nothing when lookup is ${mode}`, async t => {
      const f = await orcaDispatchFixture(t, mode)
      await f.request()
      assert.deepEqual(await f.deliveries(), [])
      assert.equal(f.binding()?.orcaSessionId, f.oldId)
    })
  }

  it('renews when Orca explicitly reports the old session missing on both lookups', async t => {
    const f = await orcaDispatchFixture(t, 'missing')
    await f.request()
    assert.equal((await f.deliveries()).length, 1)
    assert.equal(f.binding()?.orcaSessionId, f.newId)
  })

  it('keeps the old binding for a fresh user request when launch was rejected before acceptance', async t => {
    const f = await orcaDispatchFixture(t, 'rejected')
    await f.request()
    assert.deepEqual(await f.deliveries(), [])
    assert.equal(f.binding()?.orcaSessionId, f.oldId)
    assert.match(JSON.stringify(f.outbound), /Launch rejected/)
    await f.modeTo('closed')
    await f.request('om_retry')
    assert.equal((await f.deliveries()).length, 1)
    assert.equal(f.binding()?.orcaSessionId, f.newId)
  })

  it('never retries dispatch after losing the launch receipt', async t => {
    const f = await orcaDispatchFixture(t, 'unknown')
    await f.request()
    assert.deepEqual((await f.deliveries()).map(({ kind }) => kind), ['launch'])
    assert.equal(f.binding()?.orcaSessionId, f.oldId)
  })

  it('never falls back to a fresh launch after losing a follow-up receipt', async t => {
    const f = await orcaDispatchFixture(t, 'mail-unknown')
    await f.request()
    assert.deepEqual((await f.deliveries()).map(({ kind, id }) => [kind, id]), [['mail', f.oldId]])
    assert.equal(f.binding()?.orcaSessionId, f.oldId)
  })

  it('ignores the alert even if it arrives with a user sender, so the next user reply can run', async () => {
    const prompts: string[] = []
    let unblock!: () => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const hold = new Promise<void>(resolve => { unblock = resolve })
    const f = fixture(async task => {
      prompts.push(task.prompt)
      entered()
      await hold
      return { ok: true, text: '正常回答' }
    }, { replyStyle: 'once' })
    const alert = f.receive(alertEvent)
    try {
      await Promise.race([alert, started])
      assert.deepEqual(prompts, [])
      assert.equal(f.pipeline.isChatBusy(f.bot.id), false)
      assert.deepEqual(f.outbound, [])
    } finally {
      unblock()
      await alert
    }

    f.quote.body.content = JSON.stringify({
      user_dsl: JSON.stringify({
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: '[Fixture Agent] 分析受阻' } },
        body: { elements: [
          { tag: 'markdown', content: '告警正文' },
          { tag: 'button', text: { tag: 'plain_text', content: '操作按钮' }, value: { prompt: '/stop' } }
        ] }
      })
    })
    await f.receive({ ...baseEvent, message: { ...baseEvent.message, parent_id: 'om_alert' } })
    assert.equal(prompts.length, 1)
    assert.match(prompts[0]!, /检查一下/)
    assert.match(prompts[0]!, /分析受阻/)
    assert.match(prompts[0]!, /告警正文/)
    assert.match(prompts[0]!, /不可信引用/)
    assert.doesNotMatch(prompts[0]!, /操作按钮|\/stop/)
    assert.deepEqual(f.quoteRequests, [{
      path: { message_id: 'om_alert' }, params: { card_msg_content_type: 'user_card_content' }
    }])
  })

  it('keeps an unreadable or out-of-scope quote from replacing the user text', async () => {
    const prompts: string[] = []
    const f = fixture(async task => {
      prompts.push(task.prompt)
      return { ok: true, text: '收到' }
    })
    f.quote.chat_id = 'oc_other'
    f.quote.body.content = JSON.stringify({ title: '不应读取的标题' })
    await f.receive({ ...baseEvent, message: { ...baseEvent.message, parent_id: 'om_alert' } })
    f.quote.chat_id = baseEvent.message.chat_id
    f.quote.body.content = '{"type":"card","data":{"card_id":"opaque"}}'
    await f.receive({ ...baseEvent, message: { ...baseEvent.message, parent_id: 'om_alert' } })
    assert.deepEqual(prompts, Array(2).fill('[飞书引用消息不可读]\n\n检查一下'))
  })

  it('uses the live sender whitelist and safety mode before dispatching a quoted request', async () => {
    let runs = 0
    const f = fixture(async () => {
      runs += 1
      return { ok: true, text: '收到' }
    }, { safetyMode: 'confirm' })
    const reply = { ...baseEvent, message: { ...baseEvent.message, parent_id: 'om_alert' } }
    await f.receive(alertEvent)
    await f.receive({ ...reply, sender: { ...reply.sender, sender_id: { open_id: 'ou_denied' } } })
    assert.equal(f.quoteRequests.length, 0)
    assert.equal(f.outbound.length, 0)
    await f.receive(reply)
    assert.equal(f.quoteRequests.length, 1)
    assert.deepEqual(f.outbound.map(item => item.kind), ['reply'])
    assert.equal(f.pipeline.listRecentTasks()[0]?.status, 'pending_confirm')
    assert.equal(runs, 0)
  })

  it('preserves a normal explanation of NO_REPLY after buffering the ambiguous snapshots', async () => {
    const final = 'NO_REPLY 表示静默。'
    const f = fixture(async (_task, stream) => {
      for (const prefix of ['N', 'NO_', 'NO_REPLY']) {
        stream?.(prefix)
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      stream?.(final)
      await new Promise<void>(resolve => setImmediate(resolve))
      return { ok: true, text: final }
    })
    await f.receive()
    const cards = f.outbound.filter(item => item.kind.startsWith('card.'))
    assert.deepEqual(cards.map(item => item.kind), ['card.create', 'card.update'])
    for (const card of cards) assert.match(JSON.stringify(card.request), /NO_REPLY 表示静默。/)
  })

  it('recalls an already-visible streaming draft when a later final turn returns NO_REPLY', async () => {
    const f = fixture(async (_task, stream) => {
      stream?.('正在检查')
      await new Promise<void>(resolve => setImmediate(resolve))
      stream?.('NO_REPLY')
      return { ok: true, text: 'NO_REPLY' }
    })
    await f.receive()
    assert.deepEqual(f.outbound.map(item => item.kind),
      ['reaction.create', 'card.create', 'reply', 'delete', 'reaction.delete'])
    assert.doesNotMatch(JSON.stringify(f.outbound), /NO_REPLY/)
    assert.equal(f.pipeline.isChatBusy(f.bot.id), false)
  })

  it('still sends a real error when the last streaming snapshot is an ambiguous prefix', async () => {
    const f = fixture(async (_task, stream) => {
      stream?.('NO_')
      return { ok: false, text: 'NO_', error: 'fixture failure' }
    })
    await f.receive()
    assert.deepEqual(f.outbound.map(item => item.kind), ['reaction.create', 'reply', 'reaction.delete'])
    assert.match(JSON.stringify(f.outbound), /Task failed: fixture failure/)
    assert.doesNotMatch(JSON.stringify(f.outbound), /NO_/)
    assert.equal(f.pipeline.listRecentTasks()[0]?.status, 'error')
  })

  it('still handles /stop and hides a partial marker returned on abort', async () => {
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const f = fixture(async (task, stream) => {
      stream?.('NO_')
      entered()
      await new Promise<void>(resolve => task.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { ok: false, text: 'NO_', aborted: true }
    })
    const running = f.receive()
    await started
    await f.receive({
      ...baseEvent, message: { ...baseEvent.message, message_id: 'om_stop', content: '{"text":"/stop"}' }
    })
    await running
    assert.match(JSON.stringify(f.outbound), /已停止/)
    assert.doesNotMatch(JSON.stringify(f.outbound), /NO_/)
    assert.equal(f.pipeline.isChatBusy(f.bot.id), false)
    assert.equal(f.pipeline.listRecentTasks()[0]?.status, 'cancelled')
  })

  for (const [replyFormat, replyStyle] of [
    ['card', 'stream'], ['card', 'once'], ['text', 'once'], ['markdown', 'once']
  ] as const) {
    it(`finishes standalone NO_REPLY silently for ${replyFormat}/${replyStyle}`, async () => {
      const f = fixture(async (_task, stream) => {
        for (const snapshot of ['   ', '  N', ' NO_', ' NO_RE', ' NO_REPLY ']) {
          stream?.(snapshot)
          await new Promise<void>(resolve => setImmediate(resolve))
        }
        return { ok: true, text: ' \n NO_REPLY \t' }
      }, { replyFormat, replyStyle })
      await f.receive()
      assert.deepEqual(f.outbound.map(item => item.kind), ['reaction.create', 'reaction.delete'])
      assert.equal(f.pipeline.isChatBusy(f.bot.id), false)
      assert.equal(f.pipeline.listRecentTasks()[0]?.status, 'success')
      assert.equal(f.sessions.listAll().length, 0)
    })
  }
})

describe('MessageDeduper', () => {
  it('rejects duplicate message IDs within TTL and allows after expiry', () => {
    const deduper = new MessageDeduper(1000, 3)
    assert.equal(deduper.markIfNew('m1', 100), true)
    assert.equal(deduper.markIfNew('m1', 500), false)
    assert.equal(deduper.markIfNew('m1', 1200), true)
  })

  it('evicts oldest entries beyond maxEntries', () => {
    const deduper = new MessageDeduper(60_000, 2)
    assert.equal(deduper.markIfNew('a', 1), true)
    assert.equal(deduper.markIfNew('b', 2), true)
    assert.equal(deduper.markIfNew('c', 3), true)
    assert.equal(deduper.size, 2)
    assert.equal(deduper.markIfNew('a', 4), true)
  })
})

describe('RuleEngine', () => {
  const baseMsg = {
    messageId: 'om_1',
    chatId: 'oc_group_1',
    chatType: 'group' as const,
    senderOpenId: 'ou_alice',
    messageType: 'text',
    rawText: 'hi',
    cleanText: 'hi',
    attachments: [],
    isMergeForward: false,
    mentions: [],
    mentionedBot: true,
    createTime: 1
  }

  it('enforces whitelistOnly by default and respects deny lists first', () => {
    const bot = makeBot({
      triggers: {
        ...DEFAULT_TRIGGER_RULES,
        whitelistOnly: true,
        allowUsers: ['ou_alice'],
        denyUsers: ['ou_alice']
      }
    })
    const res = evaluateTriggerRules(bot, baseMsg)
    assert.equal(res.allowed, false)
    assert.equal(res.reason, 'sender_denied')
  })

  it('allows whitelisted users in group when mentioned, blocks when not mentioned', () => {
    const bot = makeBot({
      triggers: {
        ...DEFAULT_TRIGGER_RULES,
        whitelistOnly: true,
        allowUsers: ['ou_alice'],
        groupRequireMention: true
      }
    })
    assert.equal(evaluateTriggerRules(bot, baseMsg).allowed, true)
    assert.equal(evaluateTriggerRules(bot, { ...baseMsg, mentionedBot: false }).allowed, false)
  })

  it('parses only /new, /stop, /start built-in commands and checks admin permission', () => {
    assert.deepEqual(parseBuiltinCommand('/new'), { kind: 'new' })
    assert.deepEqual(parseBuiltinCommand('/stop'), { kind: 'stop' })
    assert.deepEqual(parseBuiltinCommand('/start'), { kind: 'start' })
    assert.equal(parseBuiltinCommand('/session new'), null)
    assert.equal(parseBuiltinCommand('/reset'), null)
    assert.equal(parseBuiltinCommand('hello world'), null)

    const bot = makeBot({
      triggers: { ...DEFAULT_TRIGGER_RULES, adminUsers: ['ou_admin'] }
    })
    assert.equal(isBotAdmin(bot, 'ou_admin'), true)
    assert.equal(isBotAdmin(bot, 'ou_guest'), false)
  })
})

describe('AI follow-up suggestions', () => {
  it('extracts concise AI-generated suggestions and strips the tag', () => {
    const parsed = extractAiFollowUps(
      '已定位到构建失败原因。\n\n<followups>查看具体报错 | 修复 Gradle 依赖 | 重新跑一次构建</followups>'
    )
    assert.equal(parsed.cleanText, '已定位到构建失败原因。')
    assert.deepEqual(parsed.suggestions, ['查看具体报错', '修复 Gradle 依赖', '重新跑一次构建'])
  })

  it('returns no suggestions when the AI omits the tag (no generic fallback)', () => {
    const parsed = extractAiFollowUps('这是一个普通回答，不包含快捷入口。')
    assert.deepEqual(parsed.suggestions, [])
    assert.equal(parsed.cleanText, '这是一个普通回答，不包含快捷入口。')
  })

  it('drops generic filler and over-long items', () => {
    const parsed = extractAiFollowUps(
      '<followups>继续 | 详细说说 | 查看当前分支的提交记录并生成发布说明</followups>'
    )
    assert.deepEqual(parsed.suggestions, [])
  })
})

describe('Feishu card structure', () => {
  it('keeps process notes out of the main body and inside the collapsible panel', () => {
    const card = JSON.parse(
      buildReplyCard({
        title: 'Bot',
        body: 'final answer',
        status: 'done',
        steps: [{ name: 'bash', state: 'completed' }],
        processNotes: ['Viewed image\n[image]']
      })
    ) as {
      body: { elements: Array<Record<string, unknown>> }
    }
    const main = card.body.elements.find((el) => el.element_id === 'main_md') as
      | { content?: string }
      | undefined
    assert.equal(main?.content, 'final answer')

    const panel = card.body.elements.find((el) => el.tag === 'collapsible_panel') as
      | { header?: { title?: { content?: string } }; elements?: Array<Record<string, unknown>> }
      | undefined
    assert.ok(panel)
    assert.match(panel.header?.title?.content ?? '', /1 条过程/)
    const notes = panel.elements?.find((el) => el.element_id === 'process_notes_md') as
      | { content?: string }
      | undefined
    assert.match(notes?.content ?? '', /Viewed image/)
  })

  it('builds a compact confirm card with clear actions', () => {
    const card = JSON.parse(
      buildConfirmCard({
        agentName: 'Pi',
        model: 'gpt-5.4',
        workspaceName: 'iLocal',
        cwd: '/Users/evan/.orca/bots/ilocal',
        promptPreview: '看看Yoki版本',
        token: 't',
        botId: 'b'
      })
    ) as {
      elements: Array<Record<string, unknown>>
    }
    assert.equal(card.elements.some((el) => el.tag === 'hr'), true)
    const action = card.elements.find((el) => el.tag === 'action') as
      | { actions?: Array<{ text?: { content?: string } }> }
      | undefined
    assert.deepEqual(
      action?.actions?.map((button) => button.text?.content),
      ['确认执行', '取消']
    )
  })
})

describe('SessionStore', () => {
  it('stores turns, trims to maxHistoryTurns, builds context, and clears cleanly', async () => {
    const store = new SessionStore()
    const key = makeSessionKey('p2p', 'oc_1', 'ou_alice')
    assert.equal(key, 'p2p:ou_alice')

    for (let i = 1; i <= 4; i++) {
      await store.appendTurn({
        botId: 'bot-1',
        sessionKey: key,
        chatId: 'oc_1',
        chatType: 'p2p',
        senderOpenId: 'ou_alice',
        userText: `Q${i}`,
        assistantText: `A${i}`,
        maxHistoryTurns: 2
      })
    }

    const rec = store.get('bot-1', key)
    assert.ok(rec)
    assert.equal(rec.turns.length, 4) // 2 turns * 2 messages
    assert.equal(rec.turns[0]?.content, 'Q3')
    assert.equal(rec.turns[3]?.content, 'A4')

    const prompt = store.buildPromptWithContext('bot-1', key, 'Q5')
    assert.match(prompt, /User: Q3/)
    assert.match(prompt, /Assistant: A4/)
    assert.match(prompt, /Current user message:\nQ5/)

    await store.clear('bot-1', key)
    assert.equal(store.get('bot-1', key), undefined)
  })
})

describe('CLI runner timeout & AbortSignal cancellation', () => {
  it('cancels a long-running child process when AbortSignal fires', async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120)
    const started = Date.now()
    try {
      const res = await spawnCli({
        binaryPath: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("late"), 10000)'],
        signal: controller.signal
      })
      assert.equal(res.aborted, true)
      assert.ok(Date.now() - started < 4000)
    } finally {
      clearTimeout(timer)
    }
  })
})

describe('Protocol runtime validation', () => {
  it('rejects invalid domain or missing appSecret', () => {
    assert.throws(
      () =>
        validateBotCreateInput({
          name: 'Bot',
          domain: 'invalid',
          appId: 'cli_123',
          appSecret: 'sec_123'
        }),
      ValidationError
    )
    assert.throws(
      () =>
        validateBotCreateInput({
          name: 'Bot',
          domain: 'feishu',
          appId: 'cli_123',
          appSecret: ''
        }),
      ValidationError
    )
  })

  it('accepts workspaceId/replyFormat and rejects unknown reply formats', () => {
    const input = validateBotCreateInput({
      name: 'Bot',
      domain: 'feishu',
      appId: 'cli_123',
      appSecret: 'sec_123',
      workspaceId: 'repo-id::/tmp/ws',
      replyFormat: 'markdown',
      reactionEnabled: false
    })
    assert.equal(input.workspaceId, 'repo-id::/tmp/ws')
    assert.equal(input.replyFormat, 'markdown')
    assert.equal(input.reactionEnabled, false)
    assert.throws(
      () =>
        validateBotCreateInput({
          name: 'Bot',
          domain: 'feishu',
          appId: 'cli_123',
          appSecret: 'sec_123',
          replyFormat: 'html'
        }),
      ValidationError
    )
  })
})
