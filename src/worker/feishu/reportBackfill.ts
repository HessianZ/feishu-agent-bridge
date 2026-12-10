import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  backfillDate, backfillName, canRetryBackfill, missingFile, readAuthorizedBackfill, readPrivateJson,
  type ReportPaths, writePrivateAtomic
} from './reportFiles'
import type { createScheduledReportSender } from './scheduledReport'

type Send = ReturnType<typeof createScheduledReportSender>['sendBackfill']
type Settings = Omit<Parameters<Send>[0], 'period' | 'mode'> & { mode: string }

export async function runReportBackfill(
  paths: ReportPaths, settings: Settings, send: Send, stop: AbortSignal, watchingSince: number
) {
  const trigger = join(paths.inbox, backfillName)
  const receipt = join(paths.receipts, backfillName)
  let request
  try {
    request = await readPrivateJson(trigger, paths.uid)
  } catch (error) {
    if (missingFile(error)) return
    throw error
  }
  // Only an explicit command issued after the watcher started may queue a backfill.
  if (request.mtime < watchingSince) return 'stale_backfill_trigger'
  try {
    if (!canRetryBackfill((await readPrivateJson(receipt, paths.uid)).value)) {
      await unlink(trigger)
      return 'already_consumed'
    }
  } catch (error) {
    if (!missingFile(error)) throw error
  }
  if (settings.mode !== 'send' || settings.timezone !== 'Asia/Shanghai') return 'backfill_disabled'
  const a = await readAuthorizedBackfill(paths, settings)
  if (request.value !== a.proof) return 'authorization_mismatch'

  const stillAuthorized = async () => {
    if (stop.aborted || a.expiresAt <= Date.now()) return false
    const latest = await readPrivateJson(paths.config, paths.uid)
    if (JSON.stringify(latest.value) !== JSON.stringify(settings)) return false
    return (await readAuthorizedBackfill(paths, settings)).proof === a.proof && !stop.aborted
  }
  const result = await send({ ...settings, mode: 'send', period: backfillDate }, a.markdown, stillAuthorized)
  await writePrivateAtomic(paths.receipts, backfillName, JSON.stringify({
    ...result, status: result.status === 'forbidden' ? 'not_attempted' : result.status,
    date: backfillDate, sha256: a.sha256, automationId: settings.automationId,
    botId: settings.botId, appId: settings.appId, domain: settings.domain,
    chatId: settings.chatId, at: new Date().toISOString()
  }), true)
  await unlink(trigger)
  if (!canRetryBackfill(result) && result.status !== 'forbidden') await unlink(a.file)
  return result.status
}
