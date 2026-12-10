import { watch } from 'node:fs'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveOrcaBinary, runOrcaJson } from '../agents/orcaSessionRunner'
import { createScheduledReportSender } from './scheduledReport'
import {
  checkReportPaths, encodeReport, missingFile, readPrivateJson, reportDate, reportName,
  reportPaths, writePrivateAtomic
} from './reportFiles'
import { runMaintenanceTest } from './maintenanceTest'
import { runReportBackfill } from './reportBackfill'

const RESULT_WAIT_MS = 10 * 60_000
const RUN_WINDOW_MS = 2 * 60 * 60_000
const uuidPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

type Config = {
  automationId: string
  testAutomationId?: string
  testExpiresAt?: number
  botId: string
  appId: string
  chatId: string
  domain: 'feishu' | 'lark'
  timezone: string
  scheduledTime?: string
  mode: 'dry_run' | 'send'
}
type RunRow = {
  automationId: string
  trigger: string
  status: string
  sessionKind: string
  chatSessionId: string | null
  scheduledFor: number
  startedAt: number | null
  dispatchedAt: number | null
  error: unknown
  outputSnapshot?: { capturedAt: number; truncated: boolean; content: string } | null
}

function configOf(raw: unknown): Config {
  const c = raw as Config | null
  if (!c || typeof c.automationId !== 'string' || !uuidPattern.test(c.automationId) ||
      typeof c.botId !== 'string' || !c.botId ||
      typeof c.appId !== 'string' || !/^cli_[a-fA-F0-9]{16}$/.test(c.appId) ||
      typeof c.chatId !== 'string' || !/^oc_[a-zA-Z0-9_]+$/.test(c.chatId) ||
      (c.domain !== 'feishu' && c.domain !== 'lark') ||
      (c.mode !== 'dry_run' && c.mode !== 'send') ||
      typeof c.timezone !== 'string' || !c.timezone ||
      (c.scheduledTime !== undefined &&
        (typeof c.scheduledTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(c.scheduledTime))) ||
      (c.testAutomationId !== undefined &&
        (c.mode !== 'dry_run' || typeof c.testAutomationId !== 'string' || c.testAutomationId === c.automationId ||
          !uuidPattern.test(c.testAutomationId) || !Number.isSafeInteger(c.testExpiresAt)))) {
    throw new Error('invalid_settings')
  }
  reportDate(Date.now(), c.timezone)
  return c
}

// File metadata and the automation's own completed result jointly bind this exact
// payload to the selected run. A matching date or another turn's result is insufficient.
export function selectReportRun(
  rows: RunRow[], automationId: string, temporary: boolean,
  report: { date: string; marker: string; mtime: number }, timezone: string, now: number,
  scheduledTime = '22:00'
) {
  return rows.find(row => {
    const snapshot = row.outputSnapshot
    const start = row.dispatchedAt ?? row.startedAt
    return row.automationId === automationId &&
      row.trigger === (temporary ? 'manual' : 'scheduled') &&
      row.status === 'completed' && row.error === null && row.sessionKind === 'chat' &&
      typeof row.chatSessionId === 'string' && row.chatSessionId.length > 0 &&
      Number.isFinite(row.scheduledFor) && row.scheduledFor <= now &&
      now - row.scheduledFor <= RUN_WINDOW_MS &&
      reportDate(row.scheduledFor, timezone) === report.date &&
      (temporary || new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).format(row.scheduledFor) === scheduledTime) &&
      typeof start === 'number' && start <= report.mtime &&
      snapshot?.truncated === false &&
      Number.isFinite(snapshot.capturedAt) && snapshot.capturedAt >= report.mtime &&
      snapshot.capturedAt <= now &&
      typeof snapshot.content === 'string' &&
      snapshot.content.split(/\r?\n/).some(line => line.trim() === report.marker)
  })
}

async function verifyRun(
  bin: string, config: Config, report: { date: string; marker: string; mtime: number },
  stop: AbortSignal
) {
  const ids = [config.automationId]
  if (config.testAutomationId && config.testExpiresAt! > Date.now()) ids.push(config.testAutomationId)
  for (const id of ids) {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(5_000)])
    const runs = await runOrcaJson<{ runs?: RunRow[] }>(
      bin, ['automations', 'runs', '--id', id, '--limit', '5', '--environment', 'local'], signal
    )
    if (!runs.ok || !Array.isArray(runs.result?.runs)) throw new Error('history_unavailable')
    const row = selectReportRun(
      runs.result.runs, id, id !== config.automationId, report, config.timezone, Date.now(), config.scheduledTime
    )
    if (!row) continue
    const definition = await runOrcaJson<{ automation?: {
      id: string; executionTargetType: string; executionTargetId: string; schedulerOwner: string
    } }>(bin, ['automations', 'show', id, '--environment', 'local'], signal)
    const automation = definition.result?.automation
    if (definition.ok && automation?.id === id &&
        automation.executionTargetType === 'local' && automation.executionTargetId === 'local' &&
        automation.schedulerOwner === 'local_host_service') {
      return { automationId: id, host: 'local' as const, scheduledFor: row.scheduledFor }
    }
  }
}

export async function startReportInbox(
  deps: Parameters<typeof createScheduledReportSender>[0],
  log: (event: string) => void
): Promise<(() => void) | undefined> {
  const paths = reportPaths()
  try {
    await checkReportPaths(paths)
    configOf((await readPrivateJson(paths.config, paths.uid)).value)
  } catch (error) {
    if (missingFile(error)) return
    throw error
  }
  const bin = await resolveOrcaBinary()
  if (!bin) throw new Error('orca_unavailable')

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | number | undefined
  let scanning = false
  let policies: unknown
  const send = createScheduledReportSender({ ...deps, loadPolicies: async () => policies })

  function schedule(delay: number) {
    if (timer !== undefined || controller.signal.aborted) return
    timer = setTimeout(() => {
      timer = undefined
      void scan()
    }, delay)
  }

  const watchingSince = Date.now()
  const watcher = watch(paths.inbox, () => schedule(250))
  const stop = () => {
    controller.abort()
    clearTimeout(timer)
    watcher.close()
  }
  watcher.on('error', () => {
    stop()
    log('watch_error')
  })

  async function scan() {
    if (controller.signal.aborted) return
    if (scanning) return schedule(250)
    scanning = true
    try {
      await checkReportPaths(paths)
      const settings = await readPrivateJson(paths.config, paths.uid)
      const config = configOf(settings.value)
      try {
        const result = await runMaintenanceTest(paths, config, deps, controller.signal)
        if (result) log(`maintenance_test:${result}`)
      } catch {
        log('maintenance_test:unavailable')
      }
      try {
        const result = await runReportBackfill(paths, config, send.sendBackfill, controller.signal, watchingSince)
        if (result) log(`report_backfill:${result}`)
      } catch {
        log('report_backfill:unavailable')
      }
      for (const name of (await readdir(paths.inbox)).filter(name => reportName.test(name)).sort()) {
        if (controller.signal.aborted) return
        const file = join(paths.inbox, name)
        const receipt = join(paths.receipts, name)
        let result: { status: string; [key: string]: unknown } = { status: 'invalid_input' }
        try {
          await readPrivateJson(receipt, paths.uid)
          await unlink(file)
          continue
        } catch (error) {
          if (!missingFile(error)) {
            log('unsafe_receipt')
            continue
          }
        }
        try {
          const { value, mtime } = await readPrivateJson(file, paths.uid)
          const report = encodeReport(value)
          if (report.name === name && mtime >= settings.mtime && mtime <= Date.now()) {
            let run
            try {
              run = await verifyRun(bin!, config, { ...report, mtime }, controller.signal)
              result = { status: 'unverified_run' }
            } catch {
              result = { status: 'history_unavailable' }
            }
            if (!run && Date.now() - mtime < RESULT_WAIT_MS) {
              schedule(5_000)
              continue
            }
            if (controller.signal.aborted) return
            if (run) {
              // A change to mode or target requires a fresh publication after the change.
              const latest = await readPrivateJson(paths.config, paths.uid)
              if (latest.mtime !== settings.mtime || JSON.stringify(latest.value) !== JSON.stringify(settings.value)) {
                schedule(250)
                continue
              }
              policies = { [run.automationId]: {
                ...config, expiresAt: run.automationId === config.automationId
                  ? Number.MAX_SAFE_INTEGER : config.testExpiresAt
              } }
              result = await send(run, { markdown: report.markdown })
            }
          }
        } catch (error) {
          if (missingFile(error)) continue
        }
        await checkReportPaths(paths)
        await writePrivateAtomic(paths.receipts, name, JSON.stringify({
          date: name.slice(0, 10), at: new Date().toISOString(), ...result
        }), true)
        await unlink(file)
        log(result.status)
      }
    } catch {
      log('inbox_unavailable')
    } finally {
      scanning = false
    }
  }
  schedule(0)
  log('watching')
  return stop
}
