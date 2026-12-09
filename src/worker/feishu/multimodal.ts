import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as Lark from '@larksuiteoapi/node-sdk'
import { findBinary, spawnCli } from '../agents/cliRunner'
import type { LogStore } from '../store/logStore'
import { parseContentPayload, type ParsedFeishuMessage } from './messageParser'

const MEDIA_ROOT = path.join(os.tmpdir(), 'feishu-agent-bridge-media')
const MEDIA_TTL_MS = 24 * 60 * 60 * 1000
let lastPruneAt = 0

export interface EnrichedInboundResult {
  promptText: string
  voiceTranscript?: string
  downloadedImages: string[]
  downloadedFiles: string[]
  mergedCount?: number
  warnings: string[]
}

function sanitizeFileName(raw: string): string {
  const base = path.basename(raw).replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_')
  return base.slice(0, 96) || 'attachment.bin'
}

function detectImageExt(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return '.png'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg'
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp'
  }
  if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
    return '.gif'
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return '.bmp'
  }
  return '.png'
}

async function ensureMediaDir(botId: string): Promise<string> {
  const dir = path.join(MEDIA_ROOT, botId)
  await mkdir(dir, { recursive: true, mode: 0o700 })

  const now = Date.now()
  if (now - lastPruneAt > 30 * 60 * 1000) {
    lastPruneAt = now
    void pruneOldMedia(dir, now).catch(() => undefined)
  }
  return dir
}

async function pruneOldMedia(dir: string, now: number): Promise<void> {
  const entries = await readdir(dir).catch(() => [])
  for (const name of entries) {
    const full = path.join(dir, name)
    const st = await stat(full).catch(() => null)
    if (st && now - st.mtimeMs > MEDIA_TTL_MS) {
      await rm(full, { force: true }).catch(() => undefined)
    }
  }
}

async function transcribeFeishuAudio(
  client: Lark.Client,
  opusPath: string,
  dir: string,
  logs: LogStore,
  botId: string
): Promise<{ transcript?: string; wavPath?: string; errorHint?: string }> {
  const id = randomUUID().replace(/-/g, '').slice(0, 16)
  const ffmpeg = await findBinary('ffmpeg')
  let pcmBase64: string | undefined
  let wavPath: string | undefined

  if (ffmpeg) {
    const pcmPath = path.join(dir, `voice_${id}.pcm`)
    const candidateWav = path.join(dir, `voice_${id}.wav`)
    const ctrl = AbortSignal.timeout(15_000)
    const [pcmRes, wavRes] = await Promise.all([
      spawnCli({
        binaryPath: ffmpeg,
        args: ['-y', '-i', opusPath, '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '16000', '-f', 's16le', pcmPath],
        signal: ctrl
      }),
      spawnCli({
        binaryPath: ffmpeg,
        args: ['-y', '-i', opusPath, '-ac', '1', '-ar', '16000', candidateWav],
        signal: ctrl
      })
    ])
    if (wavRes.exitCode === 0) {
      wavPath = candidateWav
    }
    if (pcmRes.exitCode === 0) {
      const pcmBuf = await readFile(pcmPath).catch(() => null)
      await rm(pcmPath, { force: true }).catch(() => undefined)
      if (pcmBuf && pcmBuf.length > 0) {
        pcmBase64 = pcmBuf.toString('base64')
      }
    }
  }

  try {
    const speechBase64 =
      pcmBase64 ?? (await readFile(opusPath)).toString('base64')
    const format = pcmBase64 ? 'pcm' : 'opus'

    const res = await client.speech_to_text.v1.speech.fileRecognize({
      data: {
        speech: { speech: speechBase64 },
        config: {
          file_id: id,
          format,
          engine_type: '16k_auto'
        }
      }
    })
    const text = res?.data?.recognition_text?.trim()
    if (text) {
      return { transcript: text, wavPath }
    }
    return {
      wavPath,
      errorHint: res?.msg || 'Empty speech recognition result'
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    logs.warn('feishu', `Speech-to-text API unavailable (${errMsg}); falling back to audio file`, botId)
    return { wavPath, errorHint: errMsg }
  }
}

interface ForwardedMessageItem {
  message_id?: string
  upper_message_id?: string
  msg_type?: string
  create_time?: string
  sender?: {
    id?: string
    sender_type?: string
    sender_name?: string
  }
  body?: {
    content?: string
  }
}

function formatSubMessageLine(item: ForwardedMessageItem, index: number): string {
  const ts = item.create_time ? Number(item.create_time) : NaN
  const timeStr = Number.isFinite(ts)
    ? new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
    : '--:--:--'
  const sender =
    item.sender?.sender_name?.trim() ||
    (item.sender?.id ? item.sender.id.slice(0, 10) : '成员')
  const msgType = item.msg_type || 'text'
  const rawBody = item.body?.content || ''

  let contentDesc = ''
  if (msgType === 'interactive') {
    contentDesc = parseContentPayload('interactive', rawBody).text || '[交互卡片]'
  } else if (msgType === 'merge_forward') {
    contentDesc = '[嵌套合并转发记录]'
  } else {
    const parsed = parseContentPayload(msgType, rawBody)
    const pieces: string[] = []
    if (parsed.text) pieces.push(parsed.text)
    for (const att of parsed.attachments) {
      if (att.kind === 'image') pieces.push('[图片]')
      else if (att.kind === 'audio') pieces.push('[语音消息]')
      else pieces.push(`[文件${att.fileName ? `: ${att.fileName}` : ''}]`)
    }
    contentDesc = pieces.join(' ') || `[${msgType}]`
  }

  const indented = contentDesc.includes('\n')
    ? `\n  ${contentDesc.replace(/\n/g, '\n  ')}`
    : ` ${contentDesc}`
  return `${index}. [${timeStr}] **${sender}**:${indented}`
}

async function expandMergeForward(
  client: Lark.Client,
  rootMessageId: string,
  logs: LogStore,
  botId: string
): Promise<{ transcript: string; count: number } | null> {
  try {
    const res = await client.im.v1.message.get({
      path: { message_id: rootMessageId },
      params: { user_id_type: 'open_id', with_sender_name: true }
    })
    const items = (res?.data?.items ?? []) as ForwardedMessageItem[]
    const subItems = items
      .filter((it) => it.message_id && it.message_id !== rootMessageId)
      .sort((a, b) => (Number(a.create_time) || 0) - (Number(b.create_time) || 0))
      .slice(0, 100)

    if (subItems.length === 0) {
      return null
    }

    const lines = subItems.map((it, idx) => formatSubMessageLine(it, idx + 1))
    return {
      count: subItems.length,
      transcript: [
        `[飞书合并转发聊天记录 · 共 ${subItems.length} 条消息]`,
        ...lines
      ].join('\n')
    }
  } catch (err) {
    logs.warn('feishu', `Failed to expand merge_forward (${rootMessageId}): ${String(err)}`, botId)
    return null
  }
}

export async function enrichIncomingMessage(params: {
  client: Lark.Client
  botId: string
  msg: ParsedFeishuMessage
  logs: LogStore
}): Promise<EnrichedInboundResult> {
  const { client, botId, msg, logs } = params
  const downloadedImages: string[] = []
  const downloadedFiles: string[] = []
  const warnings: string[] = []
  let voiceTranscript: string | undefined
  let mergedCount: number | undefined

  const sections: string[] = []
  const baseText = msg.cleanText.trim()

  // 1. Expand merge_forward chat records (up to 100 messages)
  if (msg.isMergeForward) {
    const expanded = await expandMergeForward(client, msg.messageId, logs, botId)
    if (expanded) {
      mergedCount = expanded.count
      sections.push(expanded.transcript)
      if (!baseText) {
        sections.push(
          '请仔细阅读以上合并转发的群聊讨论记录，提炼核心背景、关键结论与待处理事项；如果涉及具体代码或工作区问题，请直接结合当前工作区定位分析。'
        )
      }
    } else {
      warnings.push('无法读取合并转发子消息（请确认飞书应用已开通 im:message 读取权限且机器人在群内）。')
    }
  }

  // 2. Download images, voice notes, and file attachments
  if (msg.attachments.length > 0) {
    const dir = await ensureMediaDir(botId)

    for (let i = 0; i < msg.attachments.length; i++) {
      const att = msg.attachments[i]!
      const shortId = `${Date.now()}_${i + 1}_${randomUUID().slice(0, 6)}`

      if (att.kind === 'image') {
        try {
          const tmpPath = path.join(dir, `img_${shortId}.tmp`)
          const resource = await client.im.v1.messageResource.get({
            path: { message_id: msg.messageId, file_key: att.fileKey },
            params: { type: 'image' }
          })
          await resource.writeFile(tmpPath)
          const head = await readFile(tmpPath)
          const ext = detectImageExt(head)
          const finalPath = path.join(dir, `screenshot_${shortId}${ext}`)
          await rename(tmpPath, finalPath)
          downloadedImages.push(finalPath)
        } catch (err) {
          logs.warn('feishu', `Failed to download image (${att.fileKey}): ${String(err)}`, botId)
          warnings.push('图片下载失败（请检查飞书后台是否开启 `im:resource` 获取消息资源权限）。')
        }
      } else if (att.kind === 'audio') {
        try {
          const opusPath = path.join(dir, `voice_${shortId}.opus`)
          const resource = await client.im.v1.messageResource.get({
            path: { message_id: msg.messageId, file_key: att.fileKey },
            params: { type: 'file' }
          })
          await resource.writeFile(opusPath)
          const asr = await transcribeFeishuAudio(client, opusPath, dir, logs, botId)
          if (asr.transcript) {
            voiceTranscript = asr.transcript
          } else {
            const audioForAgent = asr.wavPath || opusPath
            downloadedFiles.push(audioForAgent)
            warnings.push(
              `飞书语音自动转文字未启用或受租户版本限制，已将语音音频保存至本地文件供智能体处理：${audioForAgent}`
            )
          }
        } catch (err) {
          logs.warn('feishu', `Failed to process audio (${att.fileKey}): ${String(err)}`, botId)
          warnings.push('语音消息下载失败（请确认应用已开启 `im:resource` 权限）。')
        }
      } else if (att.kind === 'file') {
        try {
          const safeName = sanitizeFileName(att.fileName || `file_${shortId}`)
          const finalPath = path.join(dir, `${shortId}_${safeName}`)
          const resource = await client.im.v1.messageResource.get({
            path: { message_id: msg.messageId, file_key: att.fileKey },
            params: { type: 'file' }
          })
          await resource.writeFile(finalPath)
          downloadedFiles.push(finalPath)
        } catch (err) {
          logs.warn('feishu', `Failed to download file (${att.fileKey}): ${String(err)}`, botId)
          warnings.push(`附件 ${att.fileName || ''} 下载失败。`)
        }
      }
    }
  }

  if (voiceTranscript) {
    sections.push(voiceTranscript)
  }
  if (baseText) {
    sections.push(baseText)
  }

  if (downloadedImages.length > 0) {
    const imgLines = downloadedImages.map(
      (p, idx) => `- 图片 ${idx + 1}: ${p}`
    )
    if (!baseText && !voiceTranscript && !msg.isMergeForward) {
      sections.push('用户发来了一张手机拍图/截图，请直接读取并查看以下本地图片文件，结合上下文或工作区进行分析处理：')
    } else {
      sections.push('[用户随消息附带的图片文件（请使用你的文件读取/看图工具直接查看）]:')
    }
    sections.push(imgLines.join('\n'))
  }

  if (downloadedFiles.length > 0) {
    const fileLines = downloadedFiles.map((p, idx) => `- 附件 ${idx + 1}: ${p}`)
    sections.push('[用户随消息附带的本地文件]:\n' + fileLines.join('\n'))
  }

  return {
    promptText: sections.join('\n\n').trim(),
    ...(voiceTranscript ? { voiceTranscript } : {}),
    downloadedImages,
    downloadedFiles,
    ...(mergedCount !== undefined ? { mergedCount } : {}),
    warnings
  }
}
