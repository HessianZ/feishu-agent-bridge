import type { OrcaWorkerApi } from 'orca/worker'
import '../shared/protocol'
import type {
  BotView,
  BridgeSnapshot,
  HostCapabilitiesReport,
  OrcaAgentStatusChangedEvent
} from '../shared/types'
import {
  validateBotCreateInput,
  validateBotUpdateInput,
  validateIdInput,
  validateTestConnectionInput,
  validateToggleInput
} from '../shared/validation'
import { AgentRegistry } from './agents/adapters'
import { getCachedBotIdentity } from './feishu/avatarCache'
import { FeishuBotManager } from './feishu/botManager'
import { QrOnboardingManager } from './feishu/qrOnboarding'
import { startReportInbox } from './feishu/reportInbox'
import { testFeishuConnection } from './feishu/testConnection'
import { MessagePipeline } from './pipeline'
import { SessionStore } from './session/sessionStore'
import { BotStore } from './store/botStore'
import {
  probeHostCapabilities,
  readWorkspaceDefaults,
  updateStatusBar
} from './store/hostCall'
import { LogStore } from './store/logStore'

let activeTeardown: (() => Promise<void>) | null = null

/** Strips `undefined` keys so Orca's strict JSON IPC validator always accepts payloads. */
function jsonClean<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const logs = new LogStore(orca)
  const botStore = new BotStore(orca, logs)
  const sessionStore = new SessionStore(orca)
  const agentRegistry = new AgentRegistry()
  const qrOnboarding = new QrOnboardingManager(logs, (evt) => {
    try {
      orca.panels.post('bridge.qrAuthUpdate', jsonClean(evt))
    } catch {
      // No open panel
    }
  })
  let capabilities: HostCapabilitiesReport = await probeHostCapabilities(orca)

  await Promise.all([botStore.load(), sessionStore.load(), agentRegistry.detectAll()])

  const pipeline = new MessagePipeline({
    orca,
    botStore,
    sessions: sessionStore,
    agents: agentRegistry,
    logs
  })

  const syncStatusBar = async (): Promise<void> => {
    const all = botStore.listConfigs()
    let online = 0
    let errored = 0
    let reconnecting = false
    for (const cfg of all) {
      const st = botManager.getRuntime(cfg.id).state
      if (st === 'connected') online += 1
      if (st === 'error') errored += 1
      if (st === 'reconnecting') reconnecting = true
    }
    const tone = errored > 0 ? 'danger' : reconnecting ? 'warning' : online > 0 ? 'success' : 'neutral'
    const text =
      all.length === 0
        ? 'Feishu: idle'
        : errored > 0
          ? `Feishu: ${online}/${all.length} (${errored} err)`
          : `Feishu: ${online} online`
    await updateStatusBar(orca, {
      text,
      tone,
      tooltip: `Feishu Agent Bridge — ${online} connected, ${all.length} total`
    })
  }

  const botManager = new FeishuBotManager(orca, botStore, logs, {
    onMessage: (bot, client, msg) => pipeline.handleIncomingMessage(bot, client, msg),
    onCardAction: (bot, client, payload) => pipeline.handleCardAction(bot, client, payload),
    onRuntimeChange: (botId, runtime) => {
      try {
        orca.panels.post(
          'bridge.botRuntime',
          jsonClean({
            id: botId,
            runtime,
            stats: botStore.getStats(botId)
          })
        )
      } catch {
        // Ignore if no panel open
      }
      void syncStatusBar()
    }
  })

  pipeline.attachBotManager(botManager)

  let agentStatusSub: { dispose(): void } | undefined
  try {
    agentStatusSub = orca.events?.on?.(
      'agent.status.changed',
      (event: OrcaAgentStatusChangedEvent) => {
        const handler = (
          pipeline as {
            handleOrcaAgentStatusChanged?: (
              evt: OrcaAgentStatusChangedEvent
            ) => Promise<void> | void
          }
        ).handleOrcaAgentStatusChanged
        if (typeof handler === 'function') {
          void Promise.resolve(handler.call(pipeline, event)).catch((err) => {
            logs.warn('worker', `Failed to handle agent.status.changed: ${String(err)}`)
          })
        }
      }
    )
  } catch (err) {
    logs.warn('worker', `Failed to subscribe to agent.status.changed: ${String(err)}`)
  }

  const toBotView = (id: string): BotView => {
    const config = botStore.getConfig(id)
    if (!config) {
      throw Object.assign(new Error(`Bot not found: ${id}`), { code: 'invalid_params' })
    }
    return {
      config,
      secrets: botStore.getSecretMask(id),
      runtime: botManager.getRuntime(id),
      stats: botStore.getStats(id)
    }
  }

  orca.panels.handle('bridge.getState', async (): Promise<BridgeSnapshot> => {
    capabilities = await probeHostCapabilities(orca)
    const { environments, defaultWorkspaceId, defaultCwd, workspaces } = await readWorkspaceDefaults(orca)
    return jsonClean({
      bots: botStore.listConfigs().map((c) => toBotView(c.id)),
      agents: agentRegistry.listCached(),
      capabilities,
      environments,
      defaultWorkspaceId,
      defaultCwd,
      workspaces,
      recentTasks: pipeline.listRecentTasks(),
      sessions: sessionStore.listAll(),
      logs: logs.list()
    })
  })

  orca.panels.handle('bots.create', async (raw) => {
    const input = validateBotCreateInput(raw)
    const cached = getCachedBotIdentity(input.appId)
    if (!input.avatarDataUri && cached?.avatarDataUri) {
      input.avatarDataUri = cached.avatarDataUri
    }
    if (!input.botOpenId && cached?.botOpenId) {
      input.botOpenId = cached.botOpenId
    }
    const created = await botStore.create(input)
    logs.info('bots', `Created bot "${created.name}" (${created.domain})`, created.id)
    if (created.enabled) {
      void botManager.startBot(created.id)
    }
    const bot = jsonClean(toBotView(created.id))
    orca.panels.post('bridge.botUpdated', { bot })
    await syncStatusBar()
    return { bot }
  })

  orca.panels.handle('bots.update', async (raw) => {
    const input = validateBotUpdateInput(raw)
    const before = botStore.getConfig(input.id)
    const updated = await botStore.update(input)
    const credsChanged =
      before &&
      (before.appId !== updated.appId ||
        before.domain !== updated.domain ||
        Boolean(input.appSecret) ||
        input.verificationToken !== undefined ||
        input.encryptKey !== undefined)
    if (updated.enabled && (credsChanged || !before?.enabled)) {
      void botManager.startBot(updated.id)
    } else if (!updated.enabled) {
      botManager.stopBot(updated.id)
    }
    if (
      before &&
      (before.environment !== updated.environment ||
        before.workspaceId !== updated.workspaceId ||
        before.agentId !== updated.agentId)
    ) {
      await sessionStore.clearAllOrcaBindingsForBot(updated.id)
      orca.panels.post('bridge.sessionsUpdated', {
        botId: updated.id,
        sessions: jsonClean(sessionStore.listByBot(updated.id))
      })
    }
    if (
      before &&
      (before.systemPrompt !== updated.systemPrompt || before.contextDir !== updated.contextDir)
    ) {
      await sessionStore.resetContextSyncForBot(updated.id)
      orca.panels.post('bridge.sessionsUpdated', {
        botId: updated.id,
        sessions: jsonClean(sessionStore.listByBot(updated.id))
      })
    }
    logs.info('bots', `Updated bot "${updated.name}"`, updated.id)
    const bot = jsonClean(toBotView(updated.id))
    orca.panels.post('bridge.botUpdated', { bot })
    await syncStatusBar()
    return { bot }
  })

  orca.panels.handle('bots.delete', async (raw) => {
    const { id } = validateIdInput(raw)
    const existing = botStore.getConfig(id)
    botManager.stopBot(id)
    await sessionStore.clear(id)
    pipeline.clearHistory(id)
    await botStore.delete(id)
    logs.info('bots', `Deleted bot "${existing?.name ?? id}"`)
    orca.panels.post('bridge.botDeleted', { id })
    await syncStatusBar()
    return { ok: true as const }
  })

  orca.panels.handle('bots.toggle', async (raw) => {
    const { id, enabled } = validateToggleInput(raw)
    await botStore.update({ id, enabled })
    if (enabled) {
      void botManager.startBot(id)
    } else {
      botManager.stopBot(id)
    }
    logs.info('bots', `Bot ${enabled ? 'enabled' : 'disabled'}`, id)
    const bot = jsonClean(toBotView(id))
    orca.panels.post('bridge.botUpdated', { bot })
    await syncStatusBar()
    return { bot }
  })

  orca.panels.handle('bots.reconnect', async (raw) => {
    const { id } = validateIdInput(raw)
    const cfg = botStore.getConfig(id)
    if (!cfg) {
      throw Object.assign(new Error(`Bot not found: ${id}`), { code: 'invalid_params' })
    }
    if (!cfg.enabled) {
      await botStore.update({ id, enabled: true })
    }
    void botManager.startBot(id)
    const bot = jsonClean(toBotView(id))
    orca.panels.post('bridge.botUpdated', { bot })
    return { bot }
  })

  orca.panels.handle('bots.testConnection', async (raw) => {
    const input = validateTestConnectionInput(raw)
    let appSecret = input.appSecret
    if (!appSecret && input.botId) {
      const saved = await botStore.getSecrets(input.botId)
      appSecret = saved?.appSecret
    }
    if (!appSecret) {
      throw Object.assign(new Error('App Secret is missing.'), { code: 'invalid_params' })
    }
    logs.registerSecret(appSecret)
    logs.info('feishu', `Testing connection for App ID ${input.appId} (${input.domain})`, input.botId)
    const res = jsonClean(
      await testFeishuConnection({
        domain: input.domain,
        appId: input.appId,
        appSecret
      })
    )
    if (res.ok) {
      logs.info('feishu', `Connection verified: ${res.botName}`, input.botId)
      if (input.botId && botStore.getConfig(input.botId) && (res.avatarDataUri || res.botOpenId)) {
        await botStore.update({
          id: input.botId,
          ...(res.avatarDataUri ? { avatarDataUri: res.avatarDataUri } : {}),
          ...(res.botOpenId ? { botOpenId: res.botOpenId } : {})
        })
        const updatedBot = jsonClean(toBotView(input.botId))
        orca.panels.post('bridge.botUpdated', { bot: updatedBot })
      }
    } else {
      logs.warn('feishu', `Connection failed: ${res.error ?? 'unknown'}`, input.botId)
    }
    return res
  })

  orca.panels.handle('bots.startQrAuth', async (raw) => {
    const payload = (raw ?? {}) as { domain?: unknown; botName?: unknown }
    const domain = payload.domain === 'lark' ? 'lark' : 'feishu'
    const botName = typeof payload.botName === 'string' ? payload.botName.trim() : undefined
    logs.info('feishu', `Starting Feishu QR/browser bot authorization (${domain})`)
    const res = await qrOnboarding.start({ domain, botName })
    return jsonClean(res)
  })

  orca.panels.handle('bots.cancelQrAuth', async (raw) => {
    const payload = (raw ?? {}) as { sessionId?: unknown }
    if (typeof payload.sessionId === 'string' && payload.sessionId) {
      qrOnboarding.cancel(payload.sessionId)
    }
    return { ok: true as const }
  })

  orca.panels.handle('agents.refresh', async () => {
    const agents = jsonClean(await agentRegistry.detectAll())
    logs.info(
      'agents',
      `Detected ${agents.filter((a) => a.available).length}/${agents.length} local coding agents`
    )
    orca.panels.post('bridge.agentsUpdated', { agents })
    return { agents }
  })

  function panelSession(raw: unknown) {
    const p = raw as { botId?: string; sessionKey?: string } | undefined
    const bot = p?.botId && botStore.getConfig(p.botId)
    const session = bot && p?.sessionKey && sessionStore.get(bot.id, p.sessionKey)
    if (!bot || !session) throw new Error('Feishu chat not found.')
    return { bot, session }
  }
  orca.panels.handle('sessions.options', async raw => {
    const { bot, session } = panelSession(raw)
    return pipeline.sessionOptions(bot, session.sessionKey)
  })
  orca.panels.handle('sessions.select', async raw => {
    const { bot, session } = panelSession(raw)
    const { id } = raw as { id?: unknown }
    if (id !== null && typeof id !== 'string') throw new Error('Invalid session id.')
    await pipeline.selectSession(
      bot,
      session.sessionKey,
      session.chatId,
      session.chatType,
      id,
      session.threadId
    )
    return { ok: true as const }
  })
  orca.panels.handle('sessions.clear', async (raw) => {
    const payload = raw as { botId?: string; sessionKey?: string } | undefined
    if (!payload?.botId) {
      throw Object.assign(new Error('botId is required'), { code: 'invalid_params' })
    }
    if (pipeline.isChatBusy(payload.botId, payload.sessionKey)) throw new Error('Finish or cancel pending tasks before clearing sessions.')
    await sessionStore.clear(payload.botId, payload.sessionKey)
    const remaining = jsonClean(sessionStore.listByBot(payload.botId))
    orca.panels.post('bridge.sessionsUpdated', { botId: payload.botId, sessions: remaining })
    logs.info('sessions', `Cleared session history${payload.sessionKey ? ` (${payload.sessionKey})` : ''}`, payload.botId)
    return { ok: true as const }
  })

  orca.panels.handle('history.clear', async (raw) => {
    const botId =
      raw && typeof raw === 'object' && typeof (raw as { botId?: unknown }).botId === 'string'
        ? (raw as { botId: string }).botId
        : undefined
    pipeline.clearHistory(botId)
    return { ok: true as const }
  })

  orca.panels.handle('logs.clear', async (raw) => {
    const botId =
      raw && typeof raw === 'object' && typeof (raw as { botId?: unknown }).botId === 'string'
        ? (raw as { botId: string }).botId
        : undefined
    logs.clear(botId)
    return { ok: true as const }
  })

  orca.commands.register('feishu.status', () => {
    const all = botStore.listConfigs()
    const online = all.filter((b) => botManager.getRuntime(b.id).state === 'connected').length
    const availAgents = agentRegistry
      .listCached()
      .filter((a) => a.available)
      .map((a) => a.id)
      .join(', ')
    return `Feishu Agent Bridge: ${online}/${all.length} bot(s) connected. Agents: ${availAgents || 'none'}.`
  })

  orca.commands.register('feishu.reconnectAll', async () => {
    await botManager.syncAllEnabled()
    return 'Feishu Agent Bridge: reconnecting all enabled bots.'
  })

  const avail = agentRegistry.listCached().filter((a) => a.available).map((a) => a.id)
  logs.info(
    'worker',
    `Activated (Host API ${orca.api.major}.${orca.api.minor}, agents: ${avail.join(', ') || 'none'})`
  )
  await botManager.syncAllEnabled()
  await syncStatusBar()

  const stopReportInbox = process.platform === 'darwin'
    ? await startReportInbox({ host: orca.host, botStore, sessions: sessionStore, botManager },
      event => logs.info('scheduled-report', event)).catch(() => {
      logs.warn('scheduled-report', 'Could not start the private report inbox')
      return undefined
    })
    : undefined

  activeTeardown = async () => {
    stopReportInbox?.()
    logs.info('worker', 'Worker shutting down, closing Feishu sockets...')
    try {
      agentStatusSub?.dispose()
    } catch {
      // Ignore
    }
    qrOnboarding.cancelAll()
    botManager.stopAll()
  }
}

export async function deactivate(): Promise<void> {
  if (activeTeardown) {
    const fn = activeTeardown
    activeTeardown = null
    await fn()
  }
}
