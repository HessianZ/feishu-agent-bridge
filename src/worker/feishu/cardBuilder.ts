import type * as Lark from '@larksuiteoapi/node-sdk'
import type { FeishuChatType } from '../../shared/types'
import type { AgentProcessStep } from '../agents/types'
import type { LogStore } from '../store/logStore'
import { stripStreamingFollowUps } from './followUp'
import type { UploadedReplyImage } from './outboundMedia'

const MAX_CARD_MARKDOWN_LEN = 24_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function truncateCardText(text: string): string {
  if (text.length <= MAX_CARD_MARKDOWN_LEN) return text
  return `${text.slice(0, MAX_CARD_MARKDOWN_LEN - 40)}\n\n… *(内容过长已截断)*`
}

export function formatProcessNotes(notes: string[]): string {
  if (!notes || notes.length === 0) return ''
  return notes
    .map((note, idx) => `**过程 ${idx + 1}**\n${note.trim()}`)
    .filter(Boolean)
    .join('\n\n')
}

export function formatStepsMarkdown(steps: AgentProcessStep[]): string {
  if (!steps || steps.length === 0) return ''
  return steps
    .slice(0, 30)
    .map((s, idx) => {
      const icon =
        s.state === 'completed' || s.state === 'done'
          ? '✅'
          : s.state === 'failed' || s.state === 'error'
            ? '❌'
            : '🔄'
      return `${idx + 1}. ${icon} \`${s.name}\` *(${s.state})*`
    })
    .join('\n')
}

export interface FollowUpButtonContext {
  botId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  suggestions: string[]
}

export interface StopButtonContext {
  botId: string
  sessionKey: string
}

export interface WorkspaceSwitcherContext {
  botId: string
  currentWorkspaceId?: string
  workspaces: Array<{ id: string; label: string }>
}

export interface ReplyCardOptions {
  title: string
  body: string
  status: 'streaming' | 'done' | 'error' | 'cancelled'
  streamingMode?: boolean
  footer?: string
  voiceTranscript?: string
  mergedCount?: number
  steps?: AgentProcessStep[]
  /** Earlier assistant messages in the turn; rendered in the collapsible process panel. */
  processNotes?: string[]
  images?: UploadedReplyImage[]
  groupFollowUps?: FollowUpButtonContext
  stopContext?: StopButtonContext
  workspaceSwitcher?: WorkspaceSwitcherContext
}

/**
 * Builds a Feishu Card JSON 2.0 payload supporting CardKit typewriter streaming,
 * collapsible tool execution panel, uploaded images, and quick follow-up buttons.
 */
export function buildReplyCard(params: ReplyCardOptions): string {
  const template =
    params.status === 'error'
      ? 'red'
      : params.status === 'cancelled'
        ? 'grey'
        : params.status === 'streaming'
          ? 'blue'
          : 'green'

  const elements: Record<string, unknown>[] = []

  // Context banners (voice ASR transcript or merge_forward summary count)
  const metaNotes: string[] = []
  if (params.voiceTranscript) {
    metaNotes.push(`> 🎙️ **语音识别**：「${params.voiceTranscript}」`)
  }
  if (params.mergedCount && params.mergedCount > 0) {
    metaNotes.push(`> 📚 **已解析合并转发记录**：共 ${params.mergedCount} 条群聊消息`)
  }
  if (metaNotes.length > 0) {
    elements.push({
      tag: 'markdown',
      content: metaNotes.join('\n')
    })
  }

  // Collapsible execution trace panel (Card JSON 2.0 `collapsible_panel`).
  // Earlier assistant messages are process, not the final answer; they live
  // here instead of being spliced into the user-facing body.
  const steps = params.steps ?? []
  const notes = params.processNotes ?? []
  if (steps.length > 0 || notes.length > 0) {
    const completedCount = steps.filter(
      (s) => s.state === 'completed' || s.state === 'done'
    ).length
    const summaryParts: string[] = []
    if (steps.length > 0) summaryParts.push(`${completedCount}/${steps.length} 步`)
    if (notes.length > 0) summaryParts.push(`${notes.length} 条过程`)
    const processElements: Record<string, unknown>[] = []
    if (notes.length > 0) {
      processElements.push({
        tag: 'markdown',
        element_id: 'process_notes_md',
        content: truncateCardText(formatProcessNotes(notes))
      })
    }
    if (steps.length > 0) {
      processElements.push({
        tag: 'markdown',
        element_id: 'steps_md',
        content: formatStepsMarkdown(steps)
      })
    }
    elements.push({
      tag: 'collapsible_panel',
      element_id: 'steps_panel',
      expanded: false,
      header: {
        title: {
          tag: 'plain_text',
          content: `⚡️ 执行过程（${summaryParts.join(' · ')}）`
        }
      },
      border: {
        color: 'grey',
        corner_radius: '6px'
      },
      vertical_spacing: '6px',
      padding: '8px 12px 8px 12px',
      elements: processElements
    })
  }

  // Primary Markdown body (`element_id: "main_md"` targeted by CardKit typewriter streaming)
  elements.push({
    tag: 'markdown',
    element_id: 'main_md',
    content: truncateCardText(params.body || '…')
  })

  // Agent outbound images
  if (params.images && params.images.length > 0) {
    for (const img of params.images) {
      elements.push({
        tag: 'img',
        img_key: img.imageKey,
        alt: {
          tag: 'plain_text',
          content: img.alt || 'Image'
        },
        preview: true
      })
    }
  }

  // Group / Topic quick follow-up buttons (P2P uses native `pushFollowUp` bubbles instead)
  if (
    params.groupFollowUps &&
    params.groupFollowUps.suggestions.length > 0 &&
    params.status === 'done'
  ) {
    const gf = params.groupFollowUps
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: gf.suggestions.slice(0, 3).map((prompt) => ({
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: prompt },
            type: 'default',
            size: 'small',
            behaviors: [
              {
                type: 'callback',
                value: {
                  action: 'followup',
                  botId: gf.botId,
                  chatId: gf.chatId,
                  chatType: gf.chatType,
                  ...(gf.threadId ? { threadId: gf.threadId } : {}),
                  prompt
                }
              }
            ]
          }
        ]
      }))
    })
  }

  // Inline stop button for active streaming/thinking cards (removed on finalize)
  if (params.status === 'streaming' && params.stopContext) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '🛑 停止' },
              type: 'danger',
              size: 'small',
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'fab_stop_task',
                    botId: params.stopContext.botId,
                    sessionKey: params.stopContext.sessionKey
                  }
                }
              ]
            }
          ]
        }
      ]
    })
  }

  // Interactive workspace switcher dropdown (used on /start status card)
  if (params.workspaceSwitcher && params.workspaceSwitcher.workspaces.length > 0) {
    const wsCtx = params.workspaceSwitcher
    elements.push({
      tag: 'select_static',
      placeholder: { tag: 'plain_text', content: '切换绑定的 Orca 工作区…' },
      ...(wsCtx.currentWorkspaceId ? { initial_option: wsCtx.currentWorkspaceId } : {}),
      options: wsCtx.workspaces.slice(0, 50).map((ws) => ({
        text: { tag: 'plain_text', content: ws.label },
        value: ws.id
      })),
      behaviors: [
        {
          type: 'callback',
          value: {
            action: 'fab_switch_workspace',
            botId: wsCtx.botId
          }
        }
      ]
    })
  }

  if (params.footer) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${params.footer}</font>`
    })
  }

  const config: Record<string, unknown> = {
    wide_screen_mode: true,
    update_multi: true
  }
  if (params.streamingMode !== undefined) {
    config.streaming_mode = params.streamingMode
  }

  return JSON.stringify({
    schema: '2.0',
    config,
    header: {
      template,
      title: { tag: 'plain_text', content: params.title }
    },
    body: {
      elements
    }
  })
}

export function buildProactiveAlertCard(params: {
  botName: string
  status: 'blocked' | 'waiting' | 'done'
  sessionId: string
  summary?: string
}): string {
  const isDone = params.status === 'done'
  const template = isDone ? 'green' : 'orange'
  const title = isDone
    ? `✅ ${params.botName} · Orca 任务已完成`
    : `⚠️ ${params.botName} · Orca 智能体等待介入`
  const defaultBody = isDone
    ? `Orca 会话 \`${params.sessionId.slice(0, 8)}\` 已完成执行，你可以继续发送消息查看结果或下达下一步指令。`
    : `Orca 会话 \`${params.sessionId.slice(0, 8)}\` 当前处于 **${params.status}** 状态，需要你在 Orca 中确认或输入。`

  return JSON.stringify({
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true
    },
    header: {
      template,
      title: { tag: 'plain_text', content: title }
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: params.summary?.trim() || defaultBody
        }
      ]
    }
  })
}

export function buildConfirmCard(params: {
  agentName: string
  model?: string
  workspaceName?: string
  cwd: string
  promptPreview: string
  token: string
  botId: string
  resolved?: 'approved' | 'rejected' | 'expired'
}): string {
  // Keep this card deliberately small: one metadata line, a divider, the task,
  // and two buttons. No header, fields, or explanatory note.
  const location = params.cwd || params.workspaceName || '(default)'
  const meta = [`**${params.agentName || 'Agent'}**`, `\`${location}\``]
  if (params.model?.trim()) meta.push(`\`${params.model.trim()}\``)

  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: meta.join('  ·  ') },
    { tag: 'hr' },
    { tag: 'markdown', content: params.promptPreview || '（空任务）' }
  ]

  if (!params.resolved) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '确认执行' },
          type: 'primary',
          value: { action: 'approve', token: params.token, botId: params.botId }
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '取消' },
          type: 'danger',
          value: { action: 'reject', token: params.token, botId: params.botId }
        }
      ]
    })
  } else {
    const statusText =
      params.resolved === 'approved'
        ? '✅ 已批准'
        : params.resolved === 'rejected'
          ? '🚫 已取消'
          : '⌛ 已过期'
    elements.push({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: statusText }]
    })
  }

  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    elements
  })
}

/**
 * Retries Feishu API calls on rate limit (99991400 / HTTP 429) with exponential backoff.
 */
async function withFeishuRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err) {
      attempt += 1
      const msg = err instanceof Error ? err.message : String(err)
      const isRateLimit =
        msg.includes('99991400') || msg.includes('429') || msg.includes('frequency')
      if (isRateLimit && attempt < maxAttempts) {
        await sleep(500 * Math.pow(2, attempt - 1))
        continue
      }
      throw err
    }
  }
}

export async function sendTextReply(
  client: Lark.Client,
  params: { chatId: string; replyToMessageId?: string; replyInThread?: boolean; text: string }
): Promise<string | undefined> {
  const content = JSON.stringify({ text: params.text })
  if (params.replyToMessageId) {
    const res = await withFeishuRetry(() =>
      client.im.v1.message.reply({
        path: { message_id: params.replyToMessageId! },
        data: {
          msg_type: 'text',
          content,
          ...(params.replyInThread ? { reply_in_thread: true } : {})
        }
      })
    )
    return res?.data?.message_id
  }
  const res = await withFeishuRetry(() =>
    client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: params.chatId, msg_type: 'text', content }
    })
  )
  return res?.data?.message_id
}

export async function sendCardReply(
  client: Lark.Client,
  params: { chatId: string; replyToMessageId?: string; replyInThread?: boolean; cardJson: string }
): Promise<string | undefined> {
  if (params.replyToMessageId) {
    const res = await withFeishuRetry(() =>
      client.im.v1.message.reply({
        path: { message_id: params.replyToMessageId! },
        data: {
          msg_type: 'interactive',
          content: params.cardJson,
          ...(params.replyInThread ? { reply_in_thread: true } : {})
        }
      })
    )
    return res?.data?.message_id
  }
  const res = await withFeishuRetry(() =>
    client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: params.chatId, msg_type: 'interactive', content: params.cardJson }
    })
  )
  return res?.data?.message_id
}

export async function sendScheduledMarkdownPost(
  client: Pick<Lark.Client, 'im'>,
  params: { chatId: string; content: string; uuid: string }
) {
  const result = await sendProactiveMessage(client, { ...params, type: 'post' })
  return result.status === 'sent'
    ? { status: result.status, message_id: result.message_id }
    : result
}

/** One attempt for an already-authorized proactive send. The caller owns its durable receipt. */
export async function sendProactiveMessage(
  client: Pick<Lark.Client, 'im'>,
  params: { chatId: string; content: string; uuid: string; type: 'post' | 'text' }
) {
  let timeout: ReturnType<typeof setTimeout> | number | undefined
  try {
    const request = client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: params.chatId,
        msg_type: params.type,
        content: params.content,
        uuid: params.uuid
      }
    })
    // The SDK's default HTTP client has no deadline for this request.
    const deadline = new Promise<undefined>(resolve => {
      timeout = setTimeout(resolve, 15_000)
    })
    const res = await Promise.race([request, deadline])
    if (typeof res?.code === 'number' && res.code !== 0) {
      return { status: 'rejected' as const, feishuCode: res.code }
    }
    const message_id = res?.data?.message_id
    if (res?.code === 0 && typeof message_id === 'string' && message_id.length > 0) {
      return { status: 'sent' as const, message_id, created: res.data }
    }
  } catch {
    // A transport failure can follow acceptance. The durable pending record prevents resending.
  } finally {
    clearTimeout(timeout)
  }
  return { status: 'delivery_unknown' as const }
}

export async function patchCardMessage(
  client: Lark.Client,
  messageId: string,
  cardJson: string
): Promise<void> {
  await withFeishuRetry(() =>
    client.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: cardJson }
    })
  )
}

export function buildMarkdownPost(markdown: string, images: readonly UploadedReplyImage[] = []): string {
  const paragraphs: Array<Array<Record<string, unknown>>> = [[{ tag: 'md', text: markdown }]]
  for (const img of images) {
    paragraphs.push([{ tag: 'img', image_key: img.imageKey }])
  }
  return JSON.stringify({ zh_cn: { content: paragraphs } })
}

/**
 * Sends a clean borderless Feishu rich-text (`post`) bubble with native `md` Markdown rendering
 * and inline `img` blocks (no card header or border).
 */
export async function sendMarkdownBubbleReply(
  client: Lark.Client,
  params: {
    chatId: string
    replyToMessageId?: string
    replyInThread?: boolean
    markdown: string
    voiceTranscript?: string
    mergedCount?: number
    images?: UploadedReplyImage[]
  }
): Promise<string | undefined> {
  const prefixLines: string[] = []
  if (params.voiceTranscript) {
    prefixLines.push(`> 🎙️ 语音识别：「${params.voiceTranscript}」`)
  }
  if (params.mergedCount && params.mergedCount > 0) {
    prefixLines.push(`> 📚 已解析合并转发记录：共 ${params.mergedCount} 条消息`)
  }
  const fullMd = [...prefixLines, truncateCardText(params.markdown || '…')].join('\n\n')

  const content = buildMarkdownPost(fullMd, params.images)

  if (params.replyToMessageId) {
    const res = await withFeishuRetry(() =>
      client.im.v1.message.reply({
        path: { message_id: params.replyToMessageId! },
        data: {
          msg_type: 'post',
          content,
          ...(params.replyInThread ? { reply_in_thread: true } : {})
        }
      })
    )
    return res?.data?.message_id
  }
  const res = await withFeishuRetry(() =>
    client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: params.chatId, msg_type: 'post', content }
    })
  )
  return res?.data?.message_id
}

function markdownToPlainText(md: string): string {
  return md
    .replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, code: string) => code.trim())
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^>\s?/gm, '')
    .trim()
}

/**
 * Sends a plain-text chat bubble (`msg_type: 'text'`) plus any uploaded images (`msg_type: 'image'`).
 */
export async function sendPlainTextBubbleReply(
  client: Lark.Client,
  params: {
    chatId: string
    replyToMessageId?: string
    replyInThread?: boolean
    text: string
    voiceTranscript?: string
    images?: UploadedReplyImage[]
  }
): Promise<string | undefined> {
  const plain = markdownToPlainText(params.text)
  const fullText = params.voiceTranscript
    ? `🎙️ 语音识别：「${params.voiceTranscript}」\n\n${plain}`
    : plain

  let lastMsgId = await sendTextReply(client, {
    chatId: params.chatId,
    replyToMessageId: params.replyToMessageId,
    replyInThread: params.replyInThread,
    text: truncateCardText(fullText || '…')
  })

  // Return the truly latest message id: Feishu only accepts quick-reply
  // bubbles on the newest bot message, so a trailing image must win.
  for (const img of params.images ?? []) {
    const imgContent = JSON.stringify({ image_key: img.imageKey })
    if (params.replyToMessageId) {
      const res = await withFeishuRetry(() =>
        client.im.v1.message.reply({
          path: { message_id: params.replyToMessageId! },
          data: {
            msg_type: 'image',
            content: imgContent,
            ...(params.replyInThread ? { reply_in_thread: true } : {})
          }
        })
      )
      if (res?.data?.message_id) lastMsgId = res.data.message_id
    } else {
      const res = await withFeishuRetry(() =>
        client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: params.chatId, msg_type: 'image', content: imgContent }
        })
      )
      if (res?.data?.message_id) lastMsgId = res.data.message_id
    }
  }

  return lastMsgId
}

export const NO_REPLY = 'NO_REPLY'

/** Orca streams cumulative assistant snapshots, including incomplete first words. */
export function isNoReplyPrefix(text: string): boolean {
  return NO_REPLY.startsWith(text.trim())
}

interface StreamingCardTarget {
  chatId: string
  replyToMessageId?: string
  replyInThread?: boolean
  sessionKey?: string
}

/**
 * Manages a live Feishu CardKit 2.0 streaming session (`cardkit.v1.card.create` +
 * `cardElement.content` typewriter updates + `card.update` finalization), with automatic
 * fallback to `im.v1.message.patch` when `cardkit:card:write` is not granted on the app.
 */
export class StreamingCardSession {
  private readonly client: Lark.Client
  private readonly logs: LogStore
  private readonly botId: string
  private cardId?: string
  private messageId?: string
  private readonly target: StreamingCardTarget
  private started = false
  private seq = 0
  private chain: Promise<void> = Promise.resolve()
  private lastStreamAt = 0
  private closed = false

  constructor(params: { client: Lark.Client; logs: LogStore; botId: string; target: StreamingCardTarget }) {
    this.client = params.client
    this.logs = params.logs
    this.botId = params.botId
    this.target = params.target
  }

  private async start(params: {
    title: string
    initialBody: string
    footer?: string
    voiceTranscript?: string
    mergedCount?: number
  }): Promise<string | undefined> {
    this.started = true
    const stopContext = this.target.sessionKey
      ? { botId: this.botId, sessionKey: this.target.sessionKey }
      : undefined
    const initialJson = buildReplyCard({
      title: params.title,
      body: params.initialBody,
      status: 'streaming',
      streamingMode: true,
      footer: params.footer,
      voiceTranscript: params.voiceTranscript,
      mergedCount: params.mergedCount,
      stopContext
    })

    // Try CardKit 2.0 entity creation first for native typewriter streaming
    try {
      const cardRes = await this.client.cardkit.v1.card.create({
        data: {
          type: 'card_json',
          data: initialJson
        }
      })
      const createdCardId = cardRes?.data?.card_id
      if (createdCardId) {
        this.cardId = createdCardId
        const refContent = JSON.stringify({
          type: 'card',
          data: { card_id: createdCardId }
        })
        this.messageId = await sendCardReply(this.client, {
          ...this.target,
          cardJson: refContent
        })
        return this.messageId
      }
    } catch (err) {
      this.logs.info(
        'feishu',
        `CardKit 2.0 unavailable (${err instanceof Error ? err.message : String(err)}); using standard card patch`,
        this.botId
      )
    }

    // Fallback: send standard interactive Card 2.0 directly
    const fallbackJson = buildReplyCard({
      title: params.title,
      body: params.initialBody,
      status: 'streaming',
      footer: params.footer,
      voiceTranscript: params.voiceTranscript,
      mergedCount: params.mergedCount,
      stopContext
    })
    this.messageId = await sendCardReply(this.client, {
      ...this.target,
      cardJson: fallbackJson
    })
    return this.messageId
  }

  pushStreamUpdate(params: {
    title: string
    text: string
    steps: AgentProcessStep[]
    notes?: string[]
    waitingForInput?: boolean
    footer?: string
    voiceTranscript?: string
    mergedCount?: number
  }): void {
    if (this.closed) return
    let liveContent = stripStreamingFollowUps(params.text)
    // Hold ambiguous prefixes before any Feishu API call. A final answer can
    // still start with the marker when it goes on to explain or quote it.
    if (isNoReplyPrefix(liveContent)) liveContent = ''
    if (!liveContent && !params.waitingForInput && !this.started) return

    const now = Date.now()
    const minInterval = this.cardId ? 260 : 850
    if (now - this.lastStreamAt < minInterval && !params.waitingForInput) {
      return
    }
    this.lastStreamAt = now

    if (!liveContent) {
      if (params.steps.length > 0) {
        const latest = params.steps[params.steps.length - 1]!
        liveContent = `⏳ 正在执行工具 \`${latest.name}\`（已完成 ${params.steps.filter((s) => s.state === 'completed' || s.state === 'done').length}/${params.steps.length} 步）…`
      } else {
        liveContent = '正在调度 Orca 智能体…'
      }
    }
    if (params.waitingForInput) {
      liveContent = `${liveContent}\n\n⏳ *(智能体正在等待 Orca 窗口内确认或输入…)*`
    }

    const contentToStream = truncateCardText(liveContent)

    this.chain = this.chain
      .then(async () => {
        if (this.closed) return
        if (!this.started) {
          await this.start({ ...params, initialBody: contentToStream })
          return
        }
        if (this.cardId) {
          this.seq += 1
          const currentSeq = this.seq
          await this.client.cardkit.v1.cardElement.content({
            path: { card_id: this.cardId, element_id: 'main_md' },
            data: {
              content: contentToStream,
              sequence: currentSeq
            }
          })
        } else if (this.messageId) {
          await patchCardMessage(
            this.client,
            this.messageId,
            buildReplyCard({
              title: params.title,
              body: contentToStream,
              status: 'streaming',
              footer: params.footer,
              voiceTranscript: params.voiceTranscript,
              mergedCount: params.mergedCount,
              steps: params.steps,
              processNotes: params.notes,
              ...(this.target.sessionKey
                ? { stopContext: { botId: this.botId, sessionKey: this.target.sessionKey } }
                : {})
            })
          )
        }
      })
      .catch(() => undefined)
  }

  async finalize(options: ReplyCardOptions): Promise<string | undefined> {
    this.closed = true
    await this.chain.catch(() => undefined)

    const finalJson = buildReplyCard({
      ...options,
      streamingMode: false
    })

    if (!this.started) {
      return sendCardReply(this.client, { ...this.target, cardJson: finalJson })
    }

    if (this.cardId) {
      try {
        this.seq += 1
        await withFeishuRetry(() =>
          this.client.cardkit.v1.card.update({
            path: { card_id: this.cardId! },
            data: {
              card: {
                type: 'card_json',
                data: finalJson
              },
              sequence: this.seq
            }
          })
        )
        return this.messageId
      } catch (err) {
        this.logs.warn(
          'feishu',
          `CardKit finalize failed (${String(err)}), attempting message.patch fallback`,
          this.botId
        )
      }
    }

    if (this.messageId) {
      await patchCardMessage(this.client, this.messageId, finalJson)
    }
    return this.messageId
  }

  async discard(): Promise<void> {
    this.closed = true
    await this.chain
    const messageId = this.messageId
    if (!messageId) return
    try {
      const res = await withFeishuRetry(() =>
        this.client.im.v1.message.delete({ path: { message_id: messageId } })
      )
      if (res?.code) this.logs.warn('feishu', 'Could not recall the streaming reply', this.botId)
    } catch {
      this.logs.warn('feishu', 'Could not recall the streaming reply', this.botId)
    }
  }
}
