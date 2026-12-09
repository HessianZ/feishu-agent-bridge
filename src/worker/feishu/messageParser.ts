import type { FeishuChatType } from '../../shared/types'

export interface FeishuMention {
  key: string
  openId?: string
  name?: string
}

export interface FeishuInboundAttachment {
  kind: 'image' | 'audio' | 'file'
  fileKey: string
  fileName?: string
  durationMs?: number
}

export interface ParsedFeishuMessage {
  messageId: string
  chatId: string
  chatType: FeishuChatType
  parentMessageId?: string
  /** Present when message belongs to a Feishu group topic / message thread (omt_...). */
  threadId?: string
  senderOpenId: string
  messageType: string
  rawText: string
  cleanText: string
  attachments: FeishuInboundAttachment[]
  isMergeForward: boolean
  mentions: FeishuMention[]
  mentionedBot: boolean
  createTime: number
}

interface RawEventMention {
  key?: string
  id?: { open_id?: string; user_id?: string; union_id?: string }
  name?: string
}

export interface RawFeishuMessageEvent {
  sender?: {
    sender_id?: { open_id?: string; user_id?: string; union_id?: string }
    sender_type?: string
  }
  message?: {
    message_id?: string
    root_id?: string
    parent_id?: string
    thread_id?: string
    chat_id?: string
    chat_type?: string
    message_type?: string
    content?: string
    create_time?: string
    mentions?: RawEventMention[]
  }
}

interface PostElement {
  tag?: string
  text?: string
  href?: string
  user_name?: string
  image_key?: string
  file_key?: string
  file_name?: string
  code?: string
}

function extractPostContent(paragraphs: unknown): {
  text: string
  attachments: FeishuInboundAttachment[]
} {
  if (!Array.isArray(paragraphs)) return { text: '', attachments: [] }
  const lines: string[] = []
  const attachments: FeishuInboundAttachment[] = []

  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue
    const parts: string[] = []
    for (const rawEl of para) {
      if (!rawEl || typeof rawEl !== 'object') continue
      const el = rawEl as PostElement
      if (el.tag === 'text' && typeof el.text === 'string') {
        parts.push(el.text)
      } else if (el.tag === 'a' && typeof el.text === 'string') {
        parts.push(el.href ? `${el.text} (${el.href})` : el.text)
      } else if (el.tag === 'at' && typeof el.user_name === 'string') {
        parts.push(`@${el.user_name}`)
      } else if (el.tag === 'code_block' && typeof el.text === 'string') {
        parts.push(`\n\`\`\`\n${el.text}\n\`\`\`\n`)
      } else if (el.tag === 'img' && typeof el.image_key === 'string' && el.image_key) {
        attachments.push({ kind: 'image', fileKey: el.image_key })
      } else if (el.tag === 'media' && typeof el.file_key === 'string' && el.file_key) {
        attachments.push({
          kind: 'file',
          fileKey: el.file_key,
          ...(typeof el.file_name === 'string' ? { fileName: el.file_name } : {})
        })
      } else if (typeof el.text === 'string') {
        parts.push(el.text)
      }
    }
    const line = parts.join('').trim()
    if (line.length > 0) lines.push(line)
  }
  return { text: lines.join('\n'), attachments }
}

export function parseContentPayload(
  messageType: string,
  contentJson: string
): {
  text: string
  attachments: FeishuInboundAttachment[]
  isMergeForward: boolean
} {
  if (messageType === 'interactive') {
    return { text: extractInteractiveText(contentJson), attachments: [], isMergeForward: false }
  }
  if (messageType === 'merge_forward') {
    return { text: '', attachments: [], isMergeForward: true }
  }
  if (!contentJson) {
    return { text: '', attachments: [], isMergeForward: false }
  }

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(contentJson) as Record<string, unknown>
  } catch {
    return { text: contentJson.trim(), attachments: [], isMergeForward: false }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { text: '', attachments: [], isMergeForward: false }
  }

  if (messageType === 'text') {
    return {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      attachments: [],
      isMergeForward: false
    }
  }

  if (messageType === 'image') {
    const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key.trim() : ''
    return {
      text: '',
      attachments: imageKey ? [{ kind: 'image', fileKey: imageKey }] : [],
      isMergeForward: false
    }
  }

  if (messageType === 'audio') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : ''
    const durationMs =
      typeof parsed.duration === 'number'
        ? parsed.duration
        : typeof parsed.duration === 'string'
          ? Number(parsed.duration) || undefined
          : undefined
    return {
      text: '',
      attachments: fileKey
        ? [{ kind: 'audio', fileKey, ...(durationMs ? { durationMs } : {}) }]
        : [],
      isMergeForward: false
    }
  }

  if (messageType === 'file' || messageType === 'media') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : ''
    const fileName = typeof parsed.file_name === 'string' ? parsed.file_name.trim() : undefined
    return {
      text: '',
      attachments: fileKey
        ? [{ kind: 'file', fileKey, ...(fileName ? { fileName } : {}) }]
        : [],
      isMergeForward: false
    }
  }

  if (messageType === 'post') {
    const candidate = Array.isArray(parsed.content)
      ? parsed
      : ((parsed.zh_cn as Record<string, unknown> | undefined) ??
        (parsed.en_us as Record<string, unknown> | undefined) ??
        (Object.values(parsed).find(
          (v) =>
            v && typeof v === 'object' && Array.isArray((v as Record<string, unknown>).content)
        ) as Record<string, unknown> | undefined))

    if (!candidate) return { text: '', attachments: [], isMergeForward: false }
    const title = typeof candidate.title === 'string' ? candidate.title.trim() : ''
    const { text: body, attachments } = extractPostContent(candidate.content)
    return {
      text: title ? `${title}\n${body}`.trim() : body,
      attachments,
      isMergeForward: false
    }
  }

  return { text: '', attachments: [], isMergeForward: false }
}

interface CardTextNode {
  tag?: string
  text?: string | CardTextNode
  content?: string
  elements?: unknown
  fields?: unknown
  columns?: unknown
}

interface CardContent {
  title?: string
  user_dsl?: unknown
  header?: { title?: CardTextNode; subtitle?: CardTextNode }
  body?: { elements?: unknown }
  elements?: unknown
}

/** Reads visible card text from a normalized Feishu response or card DSL. */
function extractInteractiveText(raw: string): string {
  if (raw.length > 32_768) return ''
  try {
    let card = JSON.parse(raw) as CardContent | null
    if (typeof card?.user_dsl === 'string') {
      card = JSON.parse(card.user_dsl) as CardContent | null
    }
    if (!card || typeof card !== 'object' || card.user_dsl !== undefined) return ''

    const parts: string[] = []
    const add = (value: unknown) => {
      if (typeof value === 'string' && value.trim()) parts.push(value.trim())
    }
    const walk = (value: unknown, depth = 0): void => {
      if (!value || typeof value !== 'object' || depth > 8) return
      if (Array.isArray(value)) {
        for (const child of value) walk(child, depth + 1)
        return
      }
      const node = value as CardTextNode
      switch (node.tag) {
        case 'markdown':
        case 'lark_md':
        case 'plain_text':
          add(node.content)
          break
        case 'text':
        case 'a':
          add(node.text)
          break
        case 'div':
          if (node.text && typeof node.text === 'object' && !node.text.tag) add(node.text.content)
          else walk(node.text, depth + 1)
          if (Array.isArray(node.fields)) {
            for (const field of node.fields) walk(field?.text, depth + 1)
          }
          break
        case 'note':
        case 'column':
        case 'collapsible_panel':
          walk(node.elements, depth + 1)
          break
        case 'column_set':
          walk(node.columns, depth + 1)
          break
      }
    }

    add(card.title)
    for (const text of [card.header?.title, card.header?.subtitle]) {
      if (text && !text.tag) add(text.content)
      else walk(text)
    }
    walk(card.body?.elements ?? card.elements)
    return parts.join('\n').slice(0, 8000)
  } catch {
    return ''
  }
}

export function extractTextFromContent(messageType: string, contentJson: string): string {
  return parseContentPayload(messageType, contentJson).text
}

export function stripMentionPlaceholders(text: string, mentions: FeishuMention[]): string {
  let out = text
  for (const m of mentions) {
    if (m.key) {
      out = out.split(m.key).join('')
    }
  }
  // Remove leftover @_user_N tokens if any
  out = out.replace(/@_user_\d+/g, '')
  return out.replace(/[ \t]+/g, ' ').trim()
}

export function parseFeishuMessageEvent(
  event: RawFeishuMessageEvent,
  botOpenId?: string,
  _botName?: string
): ParsedFeishuMessage | null {
  const msg = event?.message
  if (!msg?.message_id || !msg.chat_id) return null

  // Ignore messages sent by bots/apps to prevent loops
  const allowedChatTypes = new Set(['p2p', 'group', 'topic', 'topic_group'])
  if (
    event.sender?.sender_type !== 'user' ||
    !event.sender.sender_id?.open_id ||
    !msg.chat_type ||
    !allowedChatTypes.has(msg.chat_type)
  ) {
    return null
  }

  const messageType = msg.message_type || 'text'
  // A received card is notification data. User actions use the separate card callback.
  if (messageType === 'interactive') return null
  const { text: rawText, attachments, isMergeForward } = parseContentPayload(
    messageType,
    msg.content || ''
  )
  const mentions: FeishuMention[] = (msg.mentions ?? [])
    .filter((m) => Boolean(m))
    .map((m) => ({
      key: m.key ?? '',
      openId: m.id?.open_id,
      name: m.name
    }))

  // Display names and mention placeholder positions are not stable identities.
  const mentionedBot = Boolean(botOpenId) && mentions.some((m) => m.openId === botOpenId)

  const cleanText = stripMentionPlaceholders(rawText, mentions)
  const rawThreadId =
    msg.thread_id?.trim() ||
    (msg.chat_type === 'topic' || msg.chat_type === 'topic_group'
      ? msg.root_id?.trim() || msg.message_id
      : '')
  const threadId = msg.chat_type === 'p2p' || !rawThreadId ? undefined : rawThreadId
  const chatType: FeishuChatType =
    msg.chat_type === 'p2p' ? 'p2p' : threadId ? 'topic' : 'group'
  const parentMessageId = msg.parent_id?.trim()
  const senderOpenId = event.sender?.sender_id?.open_id ?? ''
  const createTime = msg.create_time ? Number(msg.create_time) || Date.now() : Date.now()

  return {
    messageId: msg.message_id,
    chatId: msg.chat_id,
    chatType,
    ...(threadId ? { threadId } : {}),
    ...(parentMessageId ? { parentMessageId } : {}),
    senderOpenId,
    messageType,
    rawText,
    cleanText,
    attachments,
    isMergeForward,
    mentions,
    mentionedBot,
    createTime
  }
}
