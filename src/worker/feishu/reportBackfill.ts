import { createHash } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { buildMarkdownPost, sendScheduledMarkdownPost } from './cardBuilder'
import {
  backfillDate, backfillName, missingFile, readAuthorizedBackfill, readPrivateJson,
  type ReportPaths, writePrivateAtomic
} from './reportFiles'
import { getBoundGroupClient } from './scheduledReport'

type Settings = Parameters<typeof getBoundGroupClient>[1] & { mode: string; timezone: string }

export async function runReportBackfill(
  paths: ReportPaths, settings: Settings, deps: Parameters<typeof getBoundGroupClient>[0], stop: AbortSignal
) {
  const trigger = join(paths.inbox, backfillName)
  const receipt = join(paths.receipts, backfillName)
  let request: unknown
  try {
    request = (await readPrivateJson(trigger, paths.uid)).value
  } catch (error) {
    if (missingFile(error)) return
    throw error
  }
  try {
    await readPrivateJson(receipt, paths.uid)
    await unlink(trigger)
    return 'already_consumed'
  } catch (error) {
    if (!missingFile(error)) throw error
  }
  if (settings.mode !== 'send' || settings.timezone !== 'Asia/Shanghai') return 'backfill_disabled'
  const a = await readAuthorizedBackfill(paths, settings)
  if (request !== a.proof) return 'authorization_mismatch'
  const content = buildMarkdownPost(a.markdown)
  if (Buffer.byteLength(content) > 24_000) return 'invalid_backfill_markdown'
  if (!getBoundGroupClient(deps, settings)) return 'target_unavailable'
  if (stop.aborted || a.expiresAt <= Date.now()) return

  const uuid = createHash('sha256').update(`fab:report-backfill:v1:${backfillDate}:${settings.appId}:${settings.chatId}`)
    .digest('hex').slice(0, 36)
  const save = (details: object, replace = true) => writePrivateAtomic(
    paths.receipts, backfillName,
    JSON.stringify({ date: backfillDate, sha256: a.sha256, uuid, at: new Date().toISOString(), ...details }),
    replace
  )
  // Reserve the one job before consuming its authorization and attempting any SDK call.
  await save({ status: 'delivery_unknown' }, false)
  await unlink(a.file)
  await unlink(trigger)
  const latest = await readPrivateJson(paths.config, paths.uid)
  const client = getBoundGroupClient(deps, settings)
  if (stop.aborted || !client || a.expiresAt <= Date.now() ||
      JSON.stringify(latest.value) !== JSON.stringify(settings)) {
    await save({ status: 'not_attempted' })
    return 'not_attempted'
  }
  const result = await sendScheduledMarkdownPost(client, { chatId: settings.chatId, content, uuid })
  await save(result)
  return result.status
}
