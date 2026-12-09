import { randomUUID } from 'node:crypto'
import type * as Lark from '@larksuiteoapi/node-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BotConfig,
  FeishuChatType,
  OrcaAgentStatusChangedEvent,
  ReplyFormat,
  TaskHistoryItem
} from '../shared/types'
import type { AgentRegistry } from './agents/adapters'
import { shareOrcaArtifact } from './agents/orcaArtifacts'
import { listSelectableChats } from './agents/orcaSessionRunner'
import type { AgentProcessStep, AgentStreamUpdate } from './agents/types'
import type { CardActionPayload, CardActionResponse, FeishuBotManager } from './feishu/botManager'
import {
  buildConfirmCard,
  buildProactiveAlertCard,
  buildReplyCard,
  isNoReplyPrefix,
  NO_REPLY,
  sendCardReply,
  sendMarkdownBubbleReply,
  sendPlainTextBubbleReply,
  sendTextReply,
  StreamingCardSession
} from './feishu/cardBuilder'
import { fetchQuotedMessage, fetchRecentChatContext } from './feishu/contextFetcher'
import { extractAiFollowUps, pushFeishuFollowUps } from './feishu/followUp'
import type { ParsedFeishuMessage } from './feishu/messageParser'
import { enrichIncomingMessage } from './feishu/multimodal'
import {
  extractAndUploadAgentMedia,
  type UploadedReplyImage
} from './feishu/outboundMedia'
import { evaluateTriggerRules, isBotAdmin, parseBuiltinCommand } from './rules/ruleEngine'
import { makeSessionKey, type SessionStore } from './session/sessionStore'
import type { BotStore } from './store/botStore'
import { notifyUser, readWorkspaceDefaults } from './store/hostCall'
import type { LogStore } from './store/logStore'

interface PendingConfirmation {
  token: string
  botId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  replyToMessageId: string
  senderOpenId: string
  sessionKey: string
  agentId: string
  model?: string
  workspaceId?: string
  workspaceSelector?: string
  workspaceName?: string
  cwd: string
  prompt: string
  recentChatContext?: string
  voiceTranscript?: string
  mergedCount?: number
  hasImages?: boolean
  isMergeForward?: boolean
  createdAt: number
  taskId: string
}

interface WorkingReaction {
  messageId: string
  reactionId: string
  emojiType: string
}

interface ActiveChatExecution {
  controller: AbortController
  stoppedByUser: boolean
  taskId: string
  reaction?: WorkingReaction
}

const CONFIRM_TTL_MS = 5 * 60 * 1000
const MAX_TASK_HISTORY = 50

function jsonClean<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** Sends a non-card reply in the bot's configured format. */
async function sendBubbleReply(params: {
  format: ReplyFormat
  client: Lark.Client
  chatId: string
  replyToMessageId?: string
  replyInThread?: boolean
  text: string
  voiceTranscript?: string
  mergedCount?: number
  images?: UploadedReplyImage[]
}): Promise<string | undefined> {
  if (params.format === 'markdown') {
    return sendMarkdownBubbleReply(params.client, {
      chatId: params.chatId,
      replyToMessageId: params.replyToMessageId,
      replyInThread: params.replyInThread,
      markdown: params.text,
      voiceTranscript: params.voiceTranscript,
      mergedCount: params.mergedCount,
      images: params.images
    })
  }
  if (params.format === 'text') {
    return sendPlainTextBubbleReply(params.client, {
      chatId: params.chatId,
      replyToMessageId: params.replyToMessageId,
      replyInThread: params.replyInThread,
      text: params.text,
      voiceTranscript: params.voiceTranscript,
      images: params.images
    })
  }
  return undefined
}

/**
 * Builds the one-time role/business-context block for an Orca session.
 * Large business context should live in files under `contextDir`; this block
 * only points at them so the agent reads what it needs instead of us pasting
 * a huge prompt on every turn.
 */
function buildContextPrompt(bot: BotConfig): string {
  const parts: string[] = []
  if (bot.systemPrompt?.trim()) {
    parts.push(
      `[BOT_ROLE_AND_RULES]\n${bot.systemPrompt.trim()}\n[/BOT_ROLE_AND_RULES]`
    )
  }
  if (bot.contextDir?.trim()) {
    parts.push(
      `[BUSINESS_CONTEXT]\nBefore acting, read and follow the rules in ${bot.contextDir.trim()} ` +
        '(AGENTS.md / CLAUDE.md / .feishu-rules.md). Read only what this task needs; do not dump the whole directory.\n[/BUSINESS_CONTEXT]'
    )
  }
  return parts.join('\n\n')
}

export class MessagePipeline {
  private readonly runningChats = new Map<string, ActiveChatExecution>()
  private readonly pendingConfirms = new Map<string, PendingConfirmation>()
  private readonly recentTasks: TaskHistoryItem[] = []
  private readonly orca: OrcaWorkerApi
  private readonly botStore: BotStore
  private readonly sessions: SessionStore
  private readonly agents: AgentRegistry
  private readonly logs: LogStore
  private botManager!: FeishuBotManager
  private reactionWarned = false

  constructor(params: {
    orca: OrcaWorkerApi
    botStore: BotStore
    sessions: SessionStore
    agents: AgentRegistry
    logs: LogStore
  }) {
    this.orca = params.orca
    this.botStore = params.botStore
    this.sessions = params.sessions
    this.agents = params.agents
    this.logs = params.logs
  }

  attachBotManager(manager: FeishuBotManager): void {
    this.botManager = manager
  }

  listRecentTasks(): TaskHistoryItem[] {
    return [...this.recentTasks]
  }

  clearHistory(botId?: string): void {
    if (!botId) {
      this.recentTasks.length = 0
      return
    }
    for (let i = this.recentTasks.length - 1; i >= 0; i--) {
      if (this.recentTasks[i]?.botId === botId) {
        this.recentTasks.splice(i, 1)
      }
    }
  }

  private upsertTask(task: TaskHistoryItem): void {
    const idx = this.recentTasks.findIndex((t) => t.id === task.id)
    if (idx >= 0) {
      this.recentTasks[idx] = task
    } else {
      this.recentTasks.unshift(task)
      if (this.recentTasks.length > MAX_TASK_HISTORY) {
        this.recentTasks.length = MAX_TASK_HISTORY
      }
    }
    try {
      this.orca.panels.post('bridge.taskUpdated', { task: jsonClean(task) })
    } catch {
      // Ignore if no panel open
    }
  }

  async handleIncomingMessage(
    bot: BotConfig,
    client: Lark.Client,
    msg: ParsedFeishuMessage
  ): Promise<void> {
    const ruleResult = evaluateTriggerRules(bot, msg)
    if (!ruleResult.allowed) {
      this.logs.info(
        'rules',
        `Ignored ${msg.chatType} message (${ruleResult.reason ?? 'filtered'})`,
        bot.id
      )
      return
    }

    const stats = await this.botStore.recordMessageReceived(bot.id)
    try {
      this.orca.panels.post('bridge.botRuntime', {
        id: bot.id,
        runtime: this.botManager.getRuntime(bot.id),
        stats
      })
    } catch {
      // No open panel
    }

    const sessionKey = makeSessionKey(msg.chatType, msg.chatId, msg.senderOpenId, msg.threadId)
    const replyInThread = msg.chatType === 'topic'
    const directText = msg.cleanText.trim()

    this.logs.info(
      'pipeline',
      `Accepted ${msg.chatType} msg (${msg.messageType}, text=${directText.length}c, att=${msg.attachments.length}, session=${sessionKey})`,
      bot.id
    )

    // 1. Check slash commands immediately (/new, /stop, /start) — works even while a task is running!
    const fastCmd = parseBuiltinCommand(directText)
    if (fastCmd) {
      await this.handleBuiltinCommand(bot, client, msg, sessionKey, fastCmd)
      return
    }

    // 2. Check if this session was paused via /stop
    const existingSession = this.sessions.get(bot.id, sessionKey)
    if (existingSession?.paused && msg.messageType !== 'audio') {
      await sendTextReply(client, {
        chatId: msg.chatId,
        replyToMessageId: msg.messageId,
        replyInThread,
        text: '⏸️ 当前会话已暂停，发送 /start 即可恢复对话。'
      })
      return
    }

    // 3. Enrich multimodal payload (images, voice ASR, merge_forward chat records, files)
    const enriched = await enrichIncomingMessage({
      client,
      botId: bot.id,
      msg,
      logs: this.logs
    })

    // Support spoken "/new", "/stop", "/start" from voice messages
    if (enriched.voiceTranscript) {
      const voiceCmd = parseBuiltinCommand(enriched.voiceTranscript)
      if (voiceCmd) {
        await this.handleBuiltinCommand(bot, client, msg, sessionKey, voiceCmd)
        return
      }
    }

    if (existingSession?.paused) {
      await sendTextReply(client, {
        chatId: msg.chatId,
        replyToMessageId: msg.messageId,
        replyInThread,
        text: '⏸️ 当前会话已暂停，发送 /start 即可恢复对话。'
      })
      return
    }

    const promptText = enriched.promptText.trim()
    if (!promptText) {
      const warnHint = enriched.warnings.length > 0 ? `\n${enriched.warnings.join('\n')}` : ''
      await sendTextReply(client, {
        chatId: msg.chatId,
        replyToMessageId: msg.messageId,
        replyInThread,
        text: `请发送文字、图片截图、语音消息或合并转发聊天记录。${warnHint}`
      })
      return
    }

    let recentChatContext: string | undefined
    if (bot.autoFetchThreadContext !== false && msg.chatType !== 'p2p') {
      recentChatContext = await fetchRecentChatContext({
        client,
        chatId: msg.chatId,
        threadId: msg.threadId,
        currentMessageId: msg.messageId,
        quotedMessageId: msg.parentMessageId,
        limit: bot.chatContextMessageLimit
      })
    }

    if (msg.parentMessageId) {
      const quote = await fetchQuotedMessage(client, msg)
      recentChatContext = [recentChatContext, quote].filter(Boolean).join('\n\n')
    }

    await this.dispatchPrompt({
      bot,
      client,
      chatId: msg.chatId,
      chatType: msg.chatType,
      threadId: msg.threadId,
      replyToMessageId: msg.messageId,
      senderOpenId: msg.senderOpenId,
      sessionKey,
      prompt: promptText,
      recentChatContext,
      voiceTranscript: enriched.voiceTranscript,
      mergedCount: enriched.mergedCount,
      hasImages: enriched.downloadedImages.length > 0,
      isMergeForward: msg.isMergeForward
    })
  }

  private async dispatchPrompt(params: {
    bot: BotConfig
    client: Lark.Client
    chatId: string
    chatType: FeishuChatType
    threadId?: string
    replyToMessageId?: string
    senderOpenId: string
    sessionKey: string
    prompt: string
    recentChatContext?: string
    voiceTranscript?: string
    mergedCount?: number
    hasImages?: boolean
    isMergeForward?: boolean
  }): Promise<void> {
    const { bot, client, sessionKey } = params
    const replyInThread = params.chatType === 'topic'

    const session = this.sessions.get(bot.id, sessionKey)
    const agentId = session?.agentIdOverride ?? bot.agentId ?? ''
    const effectiveModel = session?.modelOverride ?? (bot.model.trim() || undefined)
    const adapter = this.agents.getAdapter(agentId)
    if (!adapter) {
      await sendTextReply(client, {
        chatId: params.chatId,
        replyToMessageId: params.replyToMessageId,
        replyInThread,
        text: agentId
          ? `配置的智能体 "${agentId}" 当前不可用，请在插件面板检查设置。`
          : '本机暂未检测到已启用的 Orca 智能体，请在 Orca Settings → Agents 中开启。'
      })
      return
    }

    const runtime = this.botManager.getRuntime(bot.id)
    if (runtime.activeTasks >= bot.maxConcurrency) {
      await sendTextReply(client, {
        chatId: params.chatId,
        replyToMessageId: params.replyToMessageId,
        replyInThread,
        text: `当前机器人任务繁忙（${runtime.activeTasks}/${bot.maxConcurrency} 运行中），请稍后再试或发 /stop 终止当前任务。`
      })
      return
    }

    const wsInfo = await readWorkspaceDefaults(this.orca)
    const botEnv = bot.environment?.trim() || 'local'
    const envWorkspaces = wsInfo.workspaces.filter((w) => (w.environment || 'local') === botEnv)
    const workspaceId = bot.workspaceId.trim()
    const matchedWs = workspaceId
      ? envWorkspaces.find((w) => w.id === workspaceId)
      : envWorkspaces.find((w) => w.id === wsInfo.defaultWorkspaceId) ?? envWorkspaces[0]

    // A bound workspace that disappeared must fail loudly. Falling back to the
    // active directory would silently run in the wrong workspace.
    if (workspaceId && !matchedWs) {
      await sendTextReply(client, {
        chatId: params.chatId,
        replyToMessageId: params.replyToMessageId,
        replyInThread,
        text: `绑定的 Orca 工作区当前不可用（${botEnv} / ${workspaceId}）。请在面板「Agent 与触发」中确认服务器已连接并重新选择工作区。`
      })
      return
    }

    const cwd = matchedWs?.path || bot.cwd.trim() || wsInfo.defaultCwd
    // Inherit the workspace's creation-time agent unless the bot explicitly
    // overrides it.
    const inheritedAgent =
      matchedWs?.defaultAgentId && (botEnv !== 'local' || this.agents.getAdapter(matchedWs.defaultAgentId))
        ? matchedWs.defaultAgentId
        : ''
    const resolvedAgentHint =
      agentId || inheritedAgent || this.agents.getDefaultAvailableId()
    const agentLabel = this.agents.displayNameOf(resolvedAgentHint)

    if (this.isChatBusy(bot.id, sessionKey)) {
      await sendTextReply(client, {
        chatId: params.chatId,
        replyToMessageId: params.replyToMessageId,
        replyInThread,
        text: '当前会话已有任务正在运行或等待确认（可发送 /stop 立即中止）。'
      })
      return
    }

    if (bot.safetyMode === 'confirm' && params.replyToMessageId) {
      await this.requestUserConfirmation({
        bot,
        client,
        chatId: params.chatId,
        chatType: params.chatType,
        threadId: params.threadId,
        replyToMessageId: params.replyToMessageId,
        senderOpenId: params.senderOpenId,
        sessionKey,
        agentId: resolvedAgentHint,
        agentName: agentLabel,
        model: effectiveModel,
        workspaceId,
        workspaceSelector: matchedWs?.selector,
        workspaceName: matchedWs?.name,
        cwd,
        prompt: params.prompt,
        recentChatContext: params.recentChatContext,
        voiceTranscript: params.voiceTranscript,
        mergedCount: params.mergedCount,
        hasImages: params.hasImages,
        isMergeForward: params.isMergeForward
      })
      return
    }

    await this.executeAgentTask({
      bot,
      client,
      chatId: params.chatId,
      chatType: params.chatType,
      threadId: params.threadId,
      replyToMessageId: params.replyToMessageId,
      senderOpenId: params.senderOpenId,
      sessionKey,
      agentId: resolvedAgentHint,
      model: effectiveModel,
      workspaceId,
      workspaceSelector: matchedWs?.selector,
      workspaceName: matchedWs?.name,
      cwd,
      prompt: params.prompt,
      recentChatContext: params.recentChatContext,
      voiceTranscript: params.voiceTranscript,
      mergedCount: params.mergedCount,
      hasImages: params.hasImages,
      isMergeForward: params.isMergeForward
    })
  }

  isChatBusy(botId: string, sessionKey?: string): boolean {
    this.pruneExpiredConfirms()
    const prefix = `${botId}::`
    const hasRunning = sessionKey
      ? this.runningChats.has(prefix + sessionKey)
      : [...this.runningChats.keys()].some((k) => k.startsWith(prefix))
    return (
      hasRunning ||
      [...this.pendingConfirms.values()].some(
        (p) => p.botId === botId && (!sessionKey || p.sessionKey === sessionKey)
      )
    )
  }

  private cancelChatActivity(botId: string, sessionKey: string): boolean {
    let cancelledAny = false
    const chatKey = `${botId}::${sessionKey}`
    const running = this.runningChats.get(chatKey)
    if (running) {
      running.stoppedByUser = true
      running.controller.abort()
      cancelledAny = true
    }
    for (const [token, pending] of this.pendingConfirms.entries()) {
      if (pending.botId === botId && pending.sessionKey === sessionKey) {
        this.pendingConfirms.delete(token)
        this.upsertTask({
          id: pending.taskId,
          botId,
          sessionKey: pending.sessionKey,
          chatType: pending.chatType,
          threadId: pending.threadId,
          agentId: pending.agentId,
          status: 'cancelled',
          durationMs: Date.now() - pending.createdAt,
          createdAt: pending.createdAt,
          promptPreview: `[Stopped] ${pending.prompt.length} chars`
        })
        cancelledAny = true
      }
    }
    return cancelledAny
  }

  /**
   * Adds a short-lived "working" reaction to the user's message. Feishu emoji
   * names differ per client/version, so try the common working emojis in order.
   * Failure is non-fatal: the task must never be blocked by a missing reaction.
   */
  private async addWorkingReaction(
    bot: BotConfig,
    client: Lark.Client,
    messageId: string | undefined
  ): Promise<WorkingReaction | null> {
    if (bot.reactionEnabled === false || !messageId) return null
    for (const emojiType of ['OnIt', 'EYES', 'THUMBSUP']) {
      try {
        const res = await client.im.v1.messageReaction.create({
          path: { message_id: messageId },
          data: { reaction_type: { emoji_type: emojiType } }
        })
        const reactionId = res?.data?.reaction_id
        if (reactionId) return { messageId, reactionId, emojiType }
      } catch (err) {
        if (!this.reactionWarned && emojiType === 'THUMBSUP') {
          this.reactionWarned = true
          this.logs.info(
            'feishu',
            `Message reactions unavailable; continuing without them (${String(err)})`,
            bot.id
          )
        }
      }
    }
    return null
  }

  private async removeWorkingReaction(
    client: Lark.Client,
    reaction: WorkingReaction | undefined
  ): Promise<void> {
    if (!reaction) return
    try {
      await client.im.v1.messageReaction.delete({
        path: { message_id: reaction.messageId, reaction_id: reaction.reactionId }
      })
    } catch {
      // The reaction may already be gone (message recalled, permissions, etc.).
    }
  }

  async sessionOptions(bot: BotConfig, sessionKey: string) {
    const rec = this.sessions.get(bot.id, sessionKey)
    const wsInfo = await readWorkspaceDefaults(this.orca)
    const botEnv = bot.environment?.trim() || 'local'
    const envWorkspaces = wsInfo.workspaces.filter((w) => (w.environment || 'local') === botEnv)
    const workspaceId = bot.workspaceId.trim()
    const matchedWs = workspaceId
      ? envWorkspaces.find((w) => w.id === workspaceId)
      : envWorkspaces.find((w) => w.id === wsInfo.defaultWorkspaceId) ?? envWorkspaces[0]
    const cwd = matchedWs?.path || bot.cwd.trim() || wsInfo.defaultCwd
    const inheritedAgent =
      matchedWs?.defaultAgentId && this.agents.getAdapter(matchedWs.defaultAgentId)
        ? matchedWs.defaultAgentId
        : ''
    const agent = rec?.agentIdOverride ?? bot.agentId ?? inheritedAgent
    const chats = await listSelectableChats(
      workspaceId || undefined,
      cwd,
      agent || undefined,
      matchedWs?.selector,
      botEnv
    )
    return chats.filter((c) => !this.sessions.isBoundElsewhere(c.id, bot.id, sessionKey))
  }

  async selectSession(
    bot: BotConfig,
    sessionKey: string,
    chatId: string,
    chatType: FeishuChatType,
    id: string | null,
    threadId?: string
  ) {
    if (id !== null && !(await this.sessionOptions(bot, sessionKey)).some((c) => c.id === id)) {
      throw new Error('Select an idle Orca Chat in this workspace for the configured agent.')
    }
    if (this.isChatBusy(bot.id, sessionKey)) {
      throw new Error('Finish or cancel the current task before switching sessions.')
    }
    if (id === null) {
      await this.sessions.clearOrcaBinding(bot.id, sessionKey)
    } else {
      if (this.sessions.isBoundElsewhere(id, bot.id, sessionKey)) {
        throw new Error('Session already in use by another chat.')
      }
      await this.sessions.bindOrcaSession({
        botId: bot.id,
        sessionKey,
        chatId,
        chatType,
        threadId,
        orcaSessionId: id,
        orcaHandle: `orca_session_id:${id}`,
        orcaSurface: 'chat'
      })
    }
    this.orca.panels.post('bridge.sessionsUpdated', {
      botId: bot.id,
      sessions: jsonClean(this.sessions.listByBot(bot.id))
    })
  }

  private async handleBuiltinCommand(
    bot: BotConfig,
    client: Lark.Client,
    msg: ParsedFeishuMessage,
    sessionKey: string,
    cmd: NonNullable<ReturnType<typeof parseBuiltinCommand>>
  ): Promise<void> {
    const replyInThread = msg.chatType === 'topic'
    const reply = (text: string) =>
      sendTextReply(client, {
        chatId: msg.chatId,
        replyToMessageId: msg.messageId,
        replyInThread,
        text
      })

    if (cmd.kind === 'stop') {
      const stoppedTask = this.cancelChatActivity(bot.id, sessionKey)
      if (stoppedTask) {
        await reply('🛑 已立即停止当前任务。你可以直接发送新内容继续对话，或发送 /new 开启新会话。')
      } else {
        await this.sessions.setPaused(
          bot.id,
          sessionKey,
          msg.chatId,
          msg.chatType,
          true,
          msg.threadId,
          msg.senderOpenId
        )
        this.orca.panels.post('bridge.sessionsUpdated', {
          botId: bot.id,
          sessions: jsonClean(this.sessions.listByBot(bot.id))
        })
        await reply('⏸️ 当前会话已暂停自动响应，发送 /start 即可随时恢复。')
      }
      return
    }

    if (cmd.kind === 'new') {
      this.cancelChatActivity(bot.id, sessionKey)
      await this.sessions.clearOrcaBinding(bot.id, sessionKey)
      await this.sessions.setPaused(
        bot.id,
        sessionKey,
        msg.chatId,
        msg.chatType,
        false,
        msg.threadId,
        msg.senderOpenId
      )
      this.orca.panels.post('bridge.sessionsUpdated', {
        botId: bot.id,
        sessions: jsonClean(this.sessions.listByBot(bot.id))
      })
      await reply(
        '🆕 已开启新会话准备状态！下一条消息将在 Orca 中自动创建全新对话窗口（历史 Orca 会话不会删除）。'
      )
      return
    }

    if (cmd.kind === 'start') {
      await this.sessions.setPaused(
        bot.id,
        sessionKey,
        msg.chatId,
        msg.chatType,
        false,
        msg.threadId,
        msg.senderOpenId
      )
      this.orca.panels.post('bridge.sessionsUpdated', {
        botId: bot.id,
        sessions: jsonClean(this.sessions.listByBot(bot.id))
      })

      const rec = this.sessions.get(bot.id, sessionKey)
      const wsInfo = await readWorkspaceDefaults(this.orca)
      const botEnv = bot.environment?.trim() || 'local'
      const envWorkspaces = wsInfo.workspaces.filter((w) => (w.environment || 'local') === botEnv)
      const matchedWs = bot.workspaceId.trim()
        ? envWorkspaces.find((w) => w.id === bot.workspaceId.trim())
        : envWorkspaces.find((w) => w.id === wsInfo.defaultWorkspaceId) ?? envWorkspaces[0]
      const activeAgent =
        rec?.agentIdOverride ||
        bot.agentId ||
        matchedWs?.defaultAgentId ||
        this.agents.getDefaultAvailableId()
      const wsTitle = matchedWs
        ? `${matchedWs.project ? `${matchedWs.project} / ` : ''}${matchedWs.name} (${matchedWs.path})`
        : bot.cwd.trim() || wsInfo.defaultCwd || '(默认工作区)'
      const sessionDesc = rec?.orcaSessionId
        ? `续聊中 (${rec.orcaSessionId.slice(0, 8)})`
        : '下条消息自动新开会话'

      const welcomeLines = [
        `👋 **${bot.name}** 已就绪！`,
        `- 绑定工作区：\`${wsTitle}\``,
        `- 执行智能体：\`${this.agents.displayNameOf(activeAgent)}\``,
        `- 回复形态：\`${bot.replyFormat || 'card'}\``,
        `- 当前会话：${sessionDesc}`,
        `- 支持输入：文字 · 手机拍图/截图 · 语音派单 · 合并转发群聊记录`,
        `- 快捷指令：\`/new\` 新开会话 · \`/stop\` 停止任务或暂停 · \`/start\` 恢复并查看状态`
      ]

      const replyFormat: ReplyFormat = bot.replyFormat ?? 'card'
      if (replyFormat === 'card') {
        await sendCardReply(client, {
          chatId: msg.chatId,
          replyToMessageId: msg.messageId,
          replyInThread,
          cardJson: buildReplyCard({
            title: `${bot.name} · Ready`,
            body: welcomeLines.join('\n'),
            status: 'done',
            workspaceSwitcher:
              envWorkspaces.length > 0
                ? {
                    botId: bot.id,
                    currentWorkspaceId: matchedWs?.id,
                    workspaces: envWorkspaces.map((w) => ({
                      id: w.id,
                      label: `${w.project ? `${w.project} / ` : ''}${w.name}`
                    }))
                  }
                : undefined
          })
        })
      } else {
        await sendBubbleReply({
          format: replyFormat,
          client,
          chatId: msg.chatId,
          replyToMessageId: msg.messageId,
          replyInThread,
          text: welcomeLines.join('\n')
        })
      }
    }
  }

  private async requestUserConfirmation(params: {
    bot: BotConfig
    client: Lark.Client
    chatId: string
    chatType: FeishuChatType
    threadId?: string
    replyToMessageId: string
    senderOpenId: string
    sessionKey: string
    agentId: string
    agentName: string
    model?: string
    workspaceId?: string
    workspaceSelector?: string
    workspaceName?: string
    cwd: string
    prompt: string
    recentChatContext?: string
    voiceTranscript?: string
    mergedCount?: number
    hasImages?: boolean
    isMergeForward?: boolean
  }): Promise<void> {
    this.pruneExpiredConfirms()
    const token = randomUUID()
    const taskId = randomUUID()
    const preview =
      params.prompt.length > 160 ? `${params.prompt.slice(0, 160)}…` : params.prompt

    const pending: PendingConfirmation = {
      token,
      botId: params.bot.id,
      chatId: params.chatId,
      chatType: params.chatType,
      threadId: params.threadId,
      replyToMessageId: params.replyToMessageId,
      senderOpenId: params.senderOpenId,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      model: params.model,
      workspaceId: params.workspaceId,
      workspaceSelector: params.workspaceSelector,
      workspaceName: params.workspaceName,
      cwd: params.cwd,
      prompt: params.prompt,
      recentChatContext: params.recentChatContext,
      voiceTranscript: params.voiceTranscript,
      mergedCount: params.mergedCount,
      hasImages: params.hasImages,
      isMergeForward: params.isMergeForward,
      createdAt: Date.now(),
      taskId
    }
    this.pendingConfirms.set(token, pending)

    this.upsertTask({
      id: taskId,
      botId: params.bot.id,
      sessionKey: params.sessionKey,
      chatType: params.chatType,
      threadId: params.threadId,
      agentId: params.agentId,
      status: 'pending_confirm',
      durationMs: 0,
      createdAt: pending.createdAt,
      promptPreview: `[Confirm] ${params.prompt.length} chars`
    })

    const cardJson = buildConfirmCard({
      agentName: params.agentName,
      model: params.model,
      workspaceName: params.workspaceName,
      cwd: params.cwd,
      promptPreview: preview,
      token,
      botId: params.bot.id
    })

    await sendCardReply(params.client, {
      chatId: params.chatId,
      replyToMessageId: params.replyToMessageId,
      replyInThread: params.chatType === 'topic',
      cardJson
    })
  }

  async handleOrcaAgentStatusChanged(event: OrcaAgentStatusChangedEvent): Promise<void> {
    const state = event.mainAgent?.state ?? event.state
    if (state !== 'blocked' && state !== 'waiting' && state !== 'done') {
      return
    }

    const targetIds = new Set<string>(
      [event.sessionId, event.terminalId, event.paneKey].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0
      )
    )
    if (targetIds.size === 0) return

    const matchedSessions = this.sessions
      .listAll()
      .filter((rec) => rec.orcaSessionId && targetIds.has(rec.orcaSessionId))

    for (const rec of matchedSessions) {
      const bot = this.botStore.getConfig(rec.botId)
      if (!bot || !bot.enabled || bot.proactiveAlerts === false) continue

      const chatKey = `${bot.id}::${rec.sessionKey}`
      if (this.runningChats.has(chatKey)) continue

      const client = this.botManager?.getClient(bot.id)
      if (!client) continue

      try {
        const sessionLabel = (rec.orcaSessionId ?? event.sessionId ?? event.paneKey).slice(0, 8)
        const titlePrefix = event.title?.trim() ? `**${event.title.trim()}** ` : ''
        const summary =
          state === 'done'
            ? `${titlePrefix}（会话 \`${sessionLabel}\`）已完成执行，可直接发消息继续。`
            : `${titlePrefix}（会话 \`${sessionLabel}\`）当前处于 **${state}** 状态，等待你在 Orca 中介入或确认。`
        await sendCardReply(client, {
          chatId: rec.chatId,
          cardJson: buildProactiveAlertCard({
            botName: bot.name,
            status: state,
            sessionId: rec.orcaSessionId ?? event.sessionId ?? event.paneKey,
            summary
          })
        })
      } catch (err) {
        this.logs.warn(
          'pipeline',
          `Proactive Orca alert send failed for session ${rec.sessionKey}: ${String(err)}`,
          bot.id
        )
      }
    }
  }

  async handleCardAction(
    bot: BotConfig,
    client: Lark.Client,
    payload: CardActionPayload
  ): Promise<CardActionResponse> {
    if (payload.action === 'fab_stop_task') {
      const stopped = this.cancelChatActivity(bot.id, payload.sessionKey)
      return {
        toast: {
          type: stopped ? 'info' : 'warning',
          content: stopped ? '🛑 已发送停止指令' : '当前没有运行中的任务'
        }
      }
    }

    if (payload.action === 'fab_switch_workspace') {
      const wsInfo = await readWorkspaceDefaults(this.orca)
      const botEnv = bot.environment?.trim() || 'local'
      const target = wsInfo.workspaces.find(
        (w) => (w.environment || 'local') === botEnv && w.id === payload.workspaceId
      )
      if (!target) {
        return { toast: { type: 'warning', content: '目标工作区当前不可用' } }
      }
      await this.botStore.update({
        id: bot.id,
        workspaceId: target.id,
        cwd: target.path
      })
      await this.sessions.clearAllOrcaBindingsForBot(bot.id)
      try {
        this.orca.panels.post('bridge.sessionsUpdated', {
          botId: bot.id,
          sessions: jsonClean(this.sessions.listByBot(bot.id))
        })
      } catch {
        // Ignore if no panel open
      }
      this.logs.info(
        'pipeline',
        `Switched workspace via Feishu card to "${target.name}" (${target.id})`,
        bot.id
      )
      return {
        toast: {
          type: 'success',
          content: `已切换工作区：${target.name}`
        }
      }
    }

    if (payload.action === 'followup') {
      if (!payload.chatId || !payload.prompt.trim()) {
        return { toast: { type: 'warning', content: '无效追问内容' } }
      }
      const sessionKey = makeSessionKey(
        payload.chatType,
        payload.chatId,
        payload.operatorOpenId,
        payload.threadId
      )
      const cmd = parseBuiltinCommand(payload.prompt)
      if (cmd) {
        void this.handleBuiltinCommand(
          bot,
          client,
          {
            messageId: payload.openMessageId || '',
            chatId: payload.chatId,
            chatType: payload.chatType,
            ...(payload.threadId ? { threadId: payload.threadId } : {}),
            senderOpenId: payload.operatorOpenId,
            messageType: 'text',
            rawText: payload.prompt,
            cleanText: payload.prompt,
            attachments: [],
            isMergeForward: false,
            mentions: [],
            mentionedBot: true,
            createTime: Date.now()
          },
          sessionKey,
          cmd
        ).catch(() => undefined)
        return { toast: { type: 'info', content: `已执行 ${payload.prompt}` } }
      }

      void this.dispatchPrompt({
        bot,
        client,
        chatId: payload.chatId,
        chatType: payload.chatType,
        threadId: payload.threadId,
        replyToMessageId: payload.openMessageId,
        senderOpenId: payload.operatorOpenId,
        sessionKey,
        prompt: payload.prompt.trim()
      }).catch((err) => {
        this.logs.error('pipeline', `Follow-up card action failed: ${String(err)}`, bot.id)
      })
      return { toast: { type: 'success', content: `已发送追问：${payload.prompt}` } }
    }

    this.pruneExpiredConfirms()
    const pending = this.pendingConfirms.get(payload.token)
    if (!pending || pending.botId !== bot.id) {
      return {
        toast: { type: 'warning', content: 'Confirmation expired or already processed.' }
      }
    }

    const isOriginator =
      Boolean(payload.operatorOpenId) && pending.senderOpenId === payload.operatorOpenId
    const isAdmin = isBotAdmin(bot, payload.operatorOpenId)
    if (!isOriginator && !isAdmin) {
      return {
        toast: { type: 'error', content: 'Only the requester or a bot admin can confirm.' }
      }
    }

    this.pendingConfirms.delete(payload.token)
    const adapter = this.agents.getAdapter(pending.agentId)
    const preview =
      pending.prompt.length > 160 ? `${pending.prompt.slice(0, 160)}…` : pending.prompt

    if (payload.action === 'reject') {
      this.upsertTask({
        id: pending.taskId,
        botId: bot.id,
        sessionKey: pending.sessionKey,
        chatType: pending.chatType,
        threadId: pending.threadId,
        agentId: pending.agentId,
        status: 'cancelled',
        durationMs: Date.now() - pending.createdAt,
        createdAt: pending.createdAt,
        promptPreview: `[Cancelled] ${pending.prompt.length} chars`
      })
      const updatedCard = JSON.parse(
        buildConfirmCard({
          agentName: adapter?.displayName ?? pending.agentId,
          model: pending.model,
          workspaceName: pending.workspaceName,
          cwd: pending.cwd,
          promptPreview: preview,
          token: payload.token,
          botId: bot.id,
          resolved: 'rejected'
        })
      ) as Record<string, unknown>

      return {
        toast: { type: 'info', content: 'Task cancelled.' },
        card: { type: 'raw', data: updatedCard }
      }
    }

    // Approved: execute asynchronously so card callback ACKs within 3s
    void this.executeAgentTask({
      bot,
      client,
      chatId: pending.chatId,
      chatType: pending.chatType,
      threadId: pending.threadId,
      replyToMessageId: pending.replyToMessageId,
      senderOpenId: pending.senderOpenId,
      sessionKey: pending.sessionKey,
      agentId: pending.agentId,
      model: pending.model,
      workspaceId: pending.workspaceId,
      workspaceSelector: pending.workspaceSelector,
      workspaceName: pending.workspaceName,
      cwd: pending.cwd,
      prompt: pending.prompt,
      recentChatContext: pending.recentChatContext,
      voiceTranscript: pending.voiceTranscript,
      mergedCount: pending.mergedCount,
      hasImages: pending.hasImages,
      isMergeForward: pending.isMergeForward,
      existingTaskId: pending.taskId
    }).catch((err) => {
      this.logs.error('pipeline', `Confirmed task failed: ${String(err)}`, bot.id)
    })

    const approvedCard = JSON.parse(
      buildConfirmCard({
        agentName: adapter?.displayName ?? pending.agentId,
        model: pending.model,
        cwd: pending.cwd,
        promptPreview: preview,
        token: payload.token,
        botId: bot.id,
        resolved: 'approved'
      })
    ) as Record<string, unknown>

    return {
      toast: { type: 'success', content: 'Approved — running agent…' },
      card: { type: 'raw', data: approvedCard }
    }
  }

  private pruneExpiredConfirms(): void {
    const now = Date.now()
    for (const [token, item] of this.pendingConfirms.entries()) {
      if (now - item.createdAt > CONFIRM_TTL_MS) {
        this.pendingConfirms.delete(token)
      }
    }
  }

  private async executeAgentTask(params: {
    bot: BotConfig
    client: Lark.Client
    chatId: string
    chatType: FeishuChatType
    threadId?: string
    replyToMessageId?: string
    senderOpenId: string
    sessionKey: string
    agentId: string
    model?: string
    workspaceId?: string
    workspaceSelector?: string
    workspaceName?: string
    cwd: string
    prompt: string
    recentChatContext?: string
    voiceTranscript?: string
    mergedCount?: number
    hasImages?: boolean
    isMergeForward?: boolean
    existingTaskId?: string
  }): Promise<void> {
    const adapter = this.agents.getAdapter(params.agentId)
    if (!adapter) return

    const replyInThread = params.chatType === 'topic'
    const chatKey = `${params.bot.id}::${params.sessionKey}`
    if (this.runningChats.has(chatKey)) {
      await sendTextReply(params.client, {
        chatId: params.chatId,
        replyToMessageId: params.replyToMessageId,
        replyInThread,
        text: '当前会话已有任务在运行中，请等待完成或发送 /stop 中止。'
      })
      return
    }

    const taskId = params.existingTaskId ?? randomUUID()
    const startedAt = Date.now()
    const controller = new AbortController()
    const execState: ActiveChatExecution = {
      controller,
      stoppedByUser: false,
      taskId
    }
    this.runningChats.set(chatKey, execState)

    const timeoutMs = params.bot.timeoutSec * 1000
    const timeoutTimer = setTimeout(() => controller.abort(), timeoutMs)

    this.botManager.adjustActiveTasks(params.bot.id, 1)
    this.upsertTask({
      id: taskId,
      botId: params.bot.id,
      sessionKey: params.sessionKey,
      chatType: params.chatType,
      threadId: params.threadId,
      agentId: params.agentId,
      status: 'running',
      durationMs: 0,
      createdAt: startedAt,
      promptPreview: `Task (${params.prompt.length} chars) · ${adapter.displayName}`
    })

    const replyFormat: ReplyFormat = params.bot.replyFormat ?? 'card'
    const streamingCard =
      replyFormat === 'card' && params.bot.replyStyle === 'stream'
        ? new StreamingCardSession({
            client: params.client,
            logs: this.logs,
            botId: params.bot.id,
            target: {
              chatId: params.chatId,
              replyToMessageId: params.replyToMessageId,
              replyInThread,
              sessionKey: params.sessionKey
            }
          })
        : null

    let latestSteps: AgentProcessStep[] = []
    let latestNotes: string[] = []

    try {
      execState.reaction =
        (await this.addWorkingReaction(params.bot, params.client, params.replyToMessageId)) ??
        undefined

      const existingSession = this.sessions.get(params.bot.id, params.sessionKey)
      const existingBinding =
        existingSession?.orcaSessionId && existingSession.orcaHandle && existingSession.orcaSurface
          ? {
              orcaSessionId: existingSession.orcaSessionId,
              orcaHandle: existingSession.orcaHandle,
              orcaSurface: existingSession.orcaSurface
            }
          : undefined
      // Role/context is injected once per binding, not on every turn. A manually
      // bound Orca Chat starts with contextSynced=false, so its first relayed
      // turn gets the block exactly once.
      const injectSystemPrompt = Boolean(existingBinding && !existingSession?.contextSynced)

      const onStreamChunk = streamingCard
        ? (chunkText: string, update?: AgentStreamUpdate) => {
            if (update?.steps) latestSteps = update.steps
            if (update?.notes) latestNotes = update.notes.filter(note => !isNoReplyPrefix(note))
            streamingCard.pushStreamUpdate({
              title: `${params.bot.name} · 思考与执行中…`,
              text: chunkText,
              steps: update?.steps ?? latestSteps,
              notes: latestNotes,
              waitingForInput: update?.waitingForInput,
              footer: `${adapter.displayName} · running`,
              voiceTranscript: params.voiceTranscript,
              mergedCount: params.mergedCount
            })
          }
        : undefined

      const modelLabel = params.model ? ` (${params.model})` : ''
      // Keep fetched chat history out of the confirmation preview and the saved user turn.
      const agentPrompt = params.recentChatContext
        ? `${params.recentChatContext}\n\n${params.prompt}`
        : params.prompt

      // Execute exclusively via Orca Workspace Session (zero raw CLI fallback)
      const result = await adapter.run(
        {
          prompt: agentPrompt,
          systemPrompt: buildContextPrompt(params.bot),
          injectSystemPrompt,
          model: params.model,
          environment: params.bot.environment?.trim() || 'local',
          workspaceId: params.workspaceId,
          workspaceSelector: params.workspaceSelector,
          workspaceName: params.workspaceName,
          workspacePath: params.cwd,
          cwd: params.cwd,
          sessionKey: params.sessionKey,
          safetyMode: params.bot.safetyMode,
          signal: controller.signal,
          orcaContext: {
            botName: params.bot.name,
            chatType: params.chatType,
            threadId: params.threadId,
            existingBinding,
            onBinding: async (binding) => {
              if (
                this.sessions.isBoundElsewhere(
                  binding.orcaSessionId,
                  params.bot.id,
                  params.sessionKey
                )
              ) {
                throw new Error('This Orca session is already linked to another Feishu chat.')
              }
              await this.sessions.bindOrcaSession({
                botId: params.bot.id,
                sessionKey: params.sessionKey,
                chatId: params.chatId,
                chatType: params.chatType,
                threadId: params.threadId,
                senderOpenId: params.senderOpenId,
                orcaSessionId: binding.orcaSessionId,
                orcaHandle: binding.orcaHandle,
                orcaSurface: binding.orcaSurface,
                preserveTurns: Boolean(existingBinding)
              })
              try {
                this.orca.panels.post('bridge.sessionsUpdated', {
                  botId: params.bot.id,
                  sessions: jsonClean(this.sessions.listByBot(params.bot.id))
                })
              } catch {
                // Ignore
              }
            }
          }
        },
        onStreamChunk
      )

      const durationMs = Date.now() - startedAt
      const finalSteps = result.steps ?? latestSteps
      const finalNotes = result.processNotes?.filter(note => !isNoReplyPrefix(note)) ?? latestNotes

      // Handle manual /stop cancellation gracefully
      if (execState.stoppedByUser) {
        const stoppedBody = !isNoReplyPrefix(result.text)
          ? `${result.text}\n\n---\n🛑 *任务已由 \`/stop\` 手动停止。*`
          : '🛑 任务已由 `/stop` 手动停止。'
        if (streamingCard) {
          await streamingCard.finalize({
            title: `${params.bot.name} · 已停止`,
            body: stoppedBody,
            status: 'cancelled',
            footer: `${adapter.displayName}${modelLabel} · ${(durationMs / 1000).toFixed(1)}s`,
            voiceTranscript: params.voiceTranscript,
            mergedCount: params.mergedCount,
            steps: finalSteps,
            processNotes: finalNotes
          })
        } else if (replyFormat !== 'card') {
          await sendBubbleReply({
            format: replyFormat,
            client: params.client,
            chatId: params.chatId,
            replyToMessageId: params.replyToMessageId,
            replyInThread,
            text: stoppedBody
          }).catch(() => undefined)
        }
        this.upsertTask({
          id: taskId,
          botId: params.bot.id,
          sessionKey: params.sessionKey,
          chatType: params.chatType,
          threadId: params.threadId,
          agentId: params.agentId,
          status: 'cancelled',
          durationMs,
          createdAt: startedAt,
          promptPreview: `[Stopped] Task (${params.prompt.length} chars)`
        })
        return
      }

      const stats = await this.botStore.recordTaskCompleted(params.bot.id, result.ok, durationMs)

      if (result.ok && result.text.trim() === NO_REPLY) {
        await streamingCard?.discard()
        await this.sessions.markContextSynced(params.bot.id, params.sessionKey)
        this.upsertTask({
          id: taskId,
          botId: params.bot.id,
          sessionKey: params.sessionKey,
          chatType: params.chatType,
          threadId: params.threadId,
          agentId: params.agentId,
          status: 'success',
          durationMs,
          createdAt: startedAt,
          promptPreview: `Task (${params.prompt.length} chars) · ${adapter.displayName}`
        })
        return
      }

      // Parse AI-generated quick replies before anything else so the tag never
      // leaks into the card/bubble or persisted conversation history.
      const parsedReply = result.ok
        ? extractAiFollowUps(result.text || '')
        : { cleanText: result.text || '', suggestions: [] as string[] }

      // Extract & upload any local screenshots / images produced by the Agent
      let rawReplyText = result.ok
        ? parsedReply.cleanText || '(Agent returned an empty response)'
        : `Task failed: ${result.error || 'Unknown error'}`
      if (!result.ok && controller.signal.aborted && !execState.stoppedByUser) {
        rawReplyText += `\n\n⏱️ 已达到任务超时限制（${params.bot.timeoutSec}s）。可在面板「回复形态与限额」调高。`
      }

      const mediaOut = result.ok
        ? await extractAndUploadAgentMedia({
            client: params.client,
            chatId: params.chatId,
            replyToMessageId: params.replyToMessageId,
            replyInThread,
            replyText: rawReplyText,
            cwd: params.cwd,
            logs: this.logs,
            botId: params.bot.id
          })
        : { cleanedText: rawReplyText, uploadedImages: [] }

      rawReplyText =
        mediaOut.cleanedText || (mediaOut.uploadedImages.length > 0 ? '🖼️ 已生成并附上图片结果：' : rawReplyText)

      if (result.ok && params.bot.autoArtifactOnLongReply !== false && rawReplyText.length > 3500) {
        const artifact = await shareOrcaArtifact({
          title: `${params.bot.name} · Reply`,
          markdown: rawReplyText
        })
        if (artifact?.url) {
          const summary = rawReplyText.slice(0, 1500).trimEnd()
          rawReplyText = `${summary}\n\n…\n\n📄 **[查看完整报告 (Orca Artifact)](${artifact.url})**`
        }
      }

      // Only AI-generated, topic-specific quick replies are shown. No generic
      // fallback: if the model emitted no <followups> tag, no bubbles appear.
      const suggestions = result.ok ? parsedReply.suggestions : []

      const groupFollowUps =
        result.ok && replyFormat === 'card' && params.chatType !== 'p2p' && suggestions.length > 0
          ? {
              botId: params.bot.id,
              chatId: params.chatId,
              chatType: params.chatType,
              threadId: params.threadId,
              suggestions
            }
          : undefined

      const footer = `${adapter.displayName}${modelLabel} · ${(durationMs / 1000).toFixed(1)}s`
      let finalMessageId: string | undefined

      if (streamingCard) {
        finalMessageId = await streamingCard.finalize({
          title: result.ok ? params.bot.name : `${params.bot.name} · Error`,
          body: rawReplyText,
          status: result.ok ? 'done' : 'error',
          footer,
          voiceTranscript: params.voiceTranscript,
          mergedCount: params.mergedCount,
          steps: finalSteps,
          processNotes: finalNotes,
          images: mediaOut.uploadedImages,
          groupFollowUps
        })
      } else if (replyFormat === 'markdown' || replyFormat === 'text') {
        const displayText =
          replyFormat === 'markdown'
            ? `${rawReplyText}\n\n---\n*${footer}*`
            : `${rawReplyText}\n\n${footer}`
        finalMessageId = await sendBubbleReply({
          format: replyFormat,
          client: params.client,
          chatId: params.chatId,
          replyToMessageId: params.replyToMessageId,
          replyInThread,
          text: displayText,
          voiceTranscript: params.voiceTranscript,
          mergedCount: params.mergedCount,
          images: mediaOut.uploadedImages
        })
      } else {
        finalMessageId = await sendCardReply(params.client, {
          chatId: params.chatId,
          replyToMessageId: params.replyToMessageId,
          replyInThread,
          cardJson: buildReplyCard({
            title: result.ok ? params.bot.name : `${params.bot.name} · Error`,
            body: rawReplyText,
            status: result.ok ? 'done' : 'error',
            footer,
            voiceTranscript: params.voiceTranscript,
            mergedCount: params.mergedCount,
            steps: finalSteps,
            processNotes: finalNotes,
            images: mediaOut.uploadedImages,
            groupFollowUps
          })
        })
      }

      // Native follow-up bubbles work for text/post/card messages in P2P chats.
      if (result.ok && params.chatType === 'p2p' && suggestions.length > 0) {
        void pushFeishuFollowUps(params.client, finalMessageId, suggestions)
      }

      if (result.ok) {
        await this.sessions.markContextSynced(params.bot.id, params.sessionKey)
        await this.sessions.appendTurn({
          botId: params.bot.id,
          sessionKey: params.sessionKey,
          chatId: params.chatId,
          chatType: params.chatType,
          threadId: params.threadId,
          senderOpenId: params.senderOpenId,
          userText: params.prompt,
          assistantText: rawReplyText,
          maxHistoryTurns: params.bot.maxHistoryTurns
        })
        try {
          this.orca.panels.post('bridge.sessionsUpdated', {
            botId: params.bot.id,
            sessions: jsonClean(this.sessions.listByBot(params.bot.id))
          })
        } catch {
          // Ignore
        }
      } else {
        await notifyUser(
          this.orca,
          `Feishu Bot "${params.bot.name}" — Task Failed`,
          result.error || 'Agent execution failed'
        )
      }

      this.upsertTask({
        id: taskId,
        botId: params.bot.id,
        sessionKey: params.sessionKey,
        chatType: params.chatType,
        threadId: params.threadId,
        agentId: params.agentId,
        status: result.ok ? 'success' : 'error',
        durationMs,
        createdAt: startedAt,
        errorSummary: result.error,
        promptPreview: `Task (${params.prompt.length} chars) · ${adapter.displayName}`
      })

      try {
        this.orca.panels.post('bridge.botRuntime', {
          id: params.bot.id,
          runtime: this.botManager.getRuntime(params.bot.id),
          stats
        })
      } catch {
        // Ignore
      }

      this.logs.info(
        'pipeline',
        `Task ${taskId.slice(0, 8)} ${result.ok ? 'succeeded' : 'failed'} in ${(durationMs / 1000).toFixed(1)}s (${adapter.id}, steps=${finalSteps.length}, imgs=${mediaOut.uploadedImages.length})`,
        params.bot.id
      )
    } catch (err) {
      const durationMs = Date.now() - startedAt
      const errMsg = err instanceof Error ? err.message : String(err)
      this.logs.error('pipeline', `Task execution threw: ${errMsg}`, params.bot.id)
      await this.botStore.recordTaskCompleted(params.bot.id, false, durationMs)
      await notifyUser(this.orca, `Feishu Bot "${params.bot.name}" — Error`, errMsg)

      const fallbackMsg = 'Sorry, an internal error occurred while running the agent.'
      try {
        if (streamingCard) {
          await streamingCard.finalize({
            title: `${params.bot.name} · Error`,
            body: fallbackMsg,
            status: 'error',
            footer: `${adapter.displayName} · ${(durationMs / 1000).toFixed(1)}s`
          })
        } else if (replyFormat === 'markdown' || replyFormat === 'text') {
          await sendBubbleReply({
            format: replyFormat,
            client: params.client,
            chatId: params.chatId,
            replyToMessageId: params.replyToMessageId,
            replyInThread,
            text: fallbackMsg
          })
        } else {
          await sendTextReply(params.client, {
            chatId: params.chatId,
            replyToMessageId: params.replyToMessageId,
            replyInThread,
            text: fallbackMsg
          })
        }
      } catch {
        // Ignore secondary reply failure
      }

      this.upsertTask({
        id: taskId,
        botId: params.bot.id,
        sessionKey: params.sessionKey,
        chatType: params.chatType,
        threadId: params.threadId,
        agentId: params.agentId,
        status: 'error',
        durationMs,
        createdAt: startedAt,
        errorSummary: errMsg,
        promptPreview: `Task (${params.prompt.length} chars) · ${adapter.displayName}`
      })
    } finally {
      this.runningChats.delete(chatKey)
      clearTimeout(timeoutTimer)
      this.botManager.adjustActiveTasks(params.bot.id, -1)
      await this.removeWorkingReaction(params.client, execState.reaction)
    }
  }
}
