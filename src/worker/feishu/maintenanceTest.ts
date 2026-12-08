import { createHash } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { sendProactiveMessage } from './cardBuilder'
import {
  maintenanceAuthorizationName, maintenanceTestName, missingFile, readMaintenanceAuthorization, readPrivateJson,
  type ReportPaths, writePrivateAtomic
} from './reportFiles'
import { getBoundGroupClient } from './scheduledReport'

type Group = Parameters<typeof getBoundGroupClient>[1]
type Authorization = Awaited<ReturnType<typeof readMaintenanceAuthorization>>['authorization']

async function hasMaintenanceFile(path: string, uid: number) {
  try {
    await readPrivateJson(path, uid)
    return true
  } catch (error) {
    if (!missingFile(error)) throw error
    return false
  }
}

type CreatedMessage = NonNullable<Extract<Awaited<ReturnType<typeof sendProactiveMessage>>,
  { status: 'sent' }>['created']>

function evidence(message: CreatedMessage | undefined, a: Authorization) {
  const sender = message?.sender
  let text: unknown
  try {
    text = JSON.parse(message?.body?.content ?? '{}')?.text
  } catch {
    // An unreadable echo cannot verify the sent content.
  }
  const time = Number(message?.create_time)
  return {
    ...(Number.isSafeInteger(time) && time > 0 && time <= 8.64e15
      ? { feishuCreatedAt: new Date(time).toISOString() } : {}),
    chatVerified: message?.chat_id === a.chatId,
    textVerified: message?.msg_type === 'text' && text === a.text,
    senderVerified: sender?.sender_type === 'app' &&
      (sender.open_bot_id === a.botOpenId || sender.id === a.botOpenId || sender.id === a.appId)
  }
}

export async function runMaintenanceTest(
  paths: ReportPaths, target: Group, deps: Parameters<typeof getBoundGroupClient>[0], stop: AbortSignal
) {
  const trigger = join(paths.inbox, maintenanceTestName)
  const receipt = join(paths.receipts, maintenanceTestName)
  let request: unknown
  try {
    request = (await readPrivateJson(trigger, paths.uid)).value
  } catch (error) {
    if (missingFile(error)) return
    throw error
  }
  if (await hasMaintenanceFile(receipt, paths.uid)) {
    await unlink(join(paths.root, maintenanceAuthorizationName)).catch(error => {
      if (!missingFile(error)) throw error
    })
    await unlink(trigger)
    return 'already_consumed'
  }
  const { file, authorization: a, digest } = await readMaintenanceAuthorization(paths)
  if (request !== digest || a.botId !== target.botId || a.appId !== target.appId ||
      a.chatId !== target.chatId || a.domain !== target.domain) return 'authorization_mismatch'
  const boundClient = () => deps.botStore.getConfig(a.botId)?.botOpenId === a.botOpenId
    ? getBoundGroupClient(deps, target)
    : undefined
  if (!boundClient()) return 'target_unavailable'
  if (stop.aborted) return

  const uuid = createHash('sha256').update(`fab:maintenance-test:v1:${a.appId}:${a.chatId}`)
    .digest('hex').slice(0, 36)
  const save = (details: object, replace = true) => writePrivateAtomic(
    paths.receipts, maintenanceTestName, JSON.stringify({ uuid, at: new Date().toISOString(), ...details }), replace
  )
  // The exclusive receipt consumes this job even across worker restarts.
  await save({ status: 'delivery_unknown' }, false)
  await unlink(file)
  await unlink(trigger)
  const client = boundClient()
  if (stop.aborted || !client) {
    await save({ status: 'target_unavailable' })
    return 'target_unavailable'
  }

  const result = await sendProactiveMessage(client, {
    type: 'text', chatId: a.chatId, content: JSON.stringify({ text: a.text }), uuid
  })
  if (result.status !== 'sent') {
    await save(result)
    return result.status
  }

  const sent = { status: 'sent', message_id: result.message_id, ...evidence(result.created, a) }
  await save(sent)
  let timer: ReturnType<typeof setTimeout> | number | undefined
  let readback: object = { status: 'unavailable' }
  try {
    const response = await Promise.race([
      client.im.v1.message.get({ path: { message_id: result.message_id }, params: {
        user_id_type: 'open_id', with_sender_name: true
      } }),
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, 5_000) })
    ])
    const item = response?.data?.items?.find(message => message.message_id === result.message_id)
    if (response?.code === 0 && item) readback = { status: 'found', ...evidence(item, a) }
  } catch {
    // The create receipt remains authoritative if read access is unavailable.
  } finally {
    clearTimeout(timer)
  }
  await save({ ...sent, readback })
  return 'sent'
}
