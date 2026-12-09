import type { OrcaWorkerApi } from 'orca/worker'
import type { FeishuChatType, SessionRecord, SessionTurn } from '../../shared/types'
import { callHostWithRetry } from '../store/hostCall.ts'

const SESSIONS_STORAGE_KEY = 'fab:sessions:v1'
const MAX_TOTAL_SESSIONS = 100
const MAX_TURN_CHARS = 4000

export function makeSessionKey(
  chatType: FeishuChatType,
  chatId: string,
  senderOpenId: string,
  threadId?: string
): string {
  if (chatType === 'p2p') {
    return `p2p:${senderOpenId || chatId}`
  }
  if (chatType === 'topic' || threadId) {
    return `topic:${chatId}:${threadId || chatId}`
  }
  return `group:${chatId}`
}

export class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly orca?: OrcaWorkerApi

  constructor(orca?: OrcaWorkerApi) {
    this.orca = orca
  }

  private mapKey(botId: string, sessionKey: string): string {
    return `${botId}::${sessionKey}`
  }

  async load(): Promise<void> {
    if (!this.orca || !this.orca.host.has('storage.get')) return
    try {
      const res = await callHostWithRetry(() =>
        this.orca!.host.call('storage.get', { key: SESSIONS_STORAGE_KEY })
      )
      if (Array.isArray(res.value)) {
        for (const raw of res.value) {
          const rec = raw as unknown as SessionRecord
          if (rec && typeof rec.botId === 'string' && typeof rec.sessionKey === 'string') {
            this.sessions.set(this.mapKey(rec.botId, rec.sessionKey), rec)
          }
        }
      }
    } catch {
      // Ignore corrupt/absent session cache
    }
  }

  private async persist(): Promise<void> {
    if (!this.orca || !this.orca.host.has('storage.set')) return
    const list = JSON.parse(
      JSON.stringify(
        Array.from(this.sessions.values())
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, MAX_TOTAL_SESSIONS)
      )
    )
    await callHostWithRetry(() =>
      this.orca!.host.call('storage.set', {
        key: SESSIONS_STORAGE_KEY,
        value: list as import('orca/worker').JsonValue
      })
    ).catch(() => undefined)
  }

  listByBot(botId: string): SessionRecord[] {
    return Array.from(this.sessions.values())
      .filter((s) => s.botId === botId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  listAll(): SessionRecord[] {
    return Array.from(this.sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(botId: string, sessionKey: string): SessionRecord | undefined {
    return this.sessions.get(this.mapKey(botId, sessionKey))
  }

  async appendTurn(params: {
    botId: string
    sessionKey: string
    chatId: string
    chatType: FeishuChatType
    threadId?: string
    senderOpenId?: string
    userText: string
    assistantText: string
    maxHistoryTurns: number
  }): Promise<SessionRecord> {
    const key = this.mapKey(params.botId, params.sessionKey)
    const now = Date.now()
    const existing = this.sessions.get(key)
    const turns: SessionTurn[] = existing ? [...existing.turns] : []
    turns.push(
      { role: 'user', content: params.userText.slice(0, MAX_TURN_CHARS), timestamp: now },
      { role: 'assistant', content: params.assistantText.slice(0, MAX_TURN_CHARS), timestamp: now }
    )

    const maxEntries = Math.max(1, params.maxHistoryTurns) * 2
    const trimmed = turns.length > maxEntries ? turns.slice(turns.length - maxEntries) : turns

    const rec: SessionRecord = {
      sessionKey: params.sessionKey,
      botId: params.botId,
      chatId: params.chatId,
      chatType: params.chatType,
      threadId: params.threadId ?? existing?.threadId,
      senderOpenId: params.senderOpenId ?? existing?.senderOpenId,
      paused: existing?.paused,
      contextSynced: existing?.contextSynced,
      agentIdOverride: existing?.agentIdOverride,
      modelOverride: existing?.modelOverride,
      orcaSessionId: existing?.orcaSessionId,
      orcaHandle: existing?.orcaHandle,
      orcaSurface: existing?.orcaSurface,
      turns: trimmed,
      updatedAt: now
    }
    this.sessions.set(key, rec)
    await this.persist()
    return rec
  }

  async bindOrcaSession(params: {
    botId: string
    sessionKey: string
    chatId: string
    chatType: FeishuChatType
    threadId?: string
    senderOpenId?: string
    orcaSessionId: string
    orcaHandle: string
    orcaSurface: 'chat' | 'terminal'
    preserveTurns?: boolean
  }): Promise<SessionRecord> {
    const key = this.mapKey(params.botId, params.sessionKey)
    const existing = this.sessions.get(key)
    const rec: SessionRecord = existing
      ? {
          ...existing,
          chatType: params.chatType,
          threadId: params.threadId ?? existing.threadId,
          turns: params.preserveTurns || existing.orcaSessionId === params.orcaSessionId ? existing.turns : [],
          contextSynced:
            existing.orcaSessionId === params.orcaSessionId ? existing.contextSynced : false,
          orcaSessionId: params.orcaSessionId,
          orcaHandle: params.orcaHandle,
          orcaSurface: params.orcaSurface,
          updatedAt: Date.now()
        }
      : {
          sessionKey: params.sessionKey,
          botId: params.botId,
          chatId: params.chatId,
          chatType: params.chatType,
          threadId: params.threadId,
          senderOpenId: params.senderOpenId,
          contextSynced: false,
          orcaSessionId: params.orcaSessionId,
          orcaHandle: params.orcaHandle,
          orcaSurface: params.orcaSurface,
          turns: [],
          updatedAt: Date.now()
        }
    this.sessions.set(key, rec)
    await this.persist()
    return rec
  }

  isBoundElsewhere(id: string, botId: string, sessionKey: string): boolean {
    return this.listAll().some(s => s.orcaSessionId === id && (s.botId !== botId || s.sessionKey !== sessionKey))
  }

  async clearOrcaBinding(botId: string, sessionKey: string): Promise<void> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    if (!existing) return
    const next: SessionRecord = { ...existing, paused: false, turns: [], updatedAt: Date.now() }
    delete next.orcaSessionId
    delete next.orcaHandle
    delete next.orcaSurface
    delete next.contextSynced
    this.sessions.set(key, next)
    await this.persist()
  }

  async clearAllOrcaBindingsForBot(botId: string): Promise<void> {
    let changed = false
    for (const [key, rec] of this.sessions.entries()) {
      if (rec.botId === botId && rec.orcaSessionId) {
        const next: SessionRecord = { ...rec, updatedAt: Date.now() }
        delete next.orcaSessionId
        delete next.orcaHandle
        delete next.orcaSurface
        delete next.contextSynced
        this.sessions.set(key, next)
        changed = true
      }
    }
    if (changed) {
      await this.persist()
    }
  }

  async markContextSynced(botId: string, sessionKey: string): Promise<void> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    if (!existing || existing.contextSynced) return
    this.sessions.set(key, { ...existing, contextSynced: true, updatedAt: Date.now() })
    await this.persist()
  }

  async resetContextSyncForBot(botId: string): Promise<void> {
    let changed = false
    for (const [key, rec] of this.sessions.entries()) {
      if (rec.botId === botId && rec.contextSynced) {
        this.sessions.set(key, { ...rec, contextSynced: false, updatedAt: Date.now() })
        changed = true
      }
    }
    if (changed) await this.persist()
  }

  async setPaused(
    botId: string,
    sessionKey: string,
    chatId: string,
    chatType: FeishuChatType,
    paused: boolean,
    threadId?: string,
    senderOpenId?: string
  ): Promise<SessionRecord> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    const rec: SessionRecord = existing
      ? {
          ...existing,
          chatType,
          threadId: threadId ?? existing.threadId,
          paused,
          updatedAt: Date.now()
        }
      : {
          sessionKey,
          botId,
          chatId,
          chatType,
          threadId,
          senderOpenId,
          paused,
          turns: [],
          updatedAt: Date.now()
        }
    this.sessions.set(key, rec)
    await this.persist()
    return rec
  }

  async setAgentOverride(
    botId: string,
    sessionKey: string,
    chatId: string,
    chatType: FeishuChatType,
    agentId: string,
    threadId?: string
  ): Promise<SessionRecord> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    const rec: SessionRecord = existing
      ? {
          ...existing,
          chatType,
          threadId: threadId ?? existing.threadId,
          agentIdOverride: agentId,
          // Switching agent starts a fresh Orca session for the new agent
          orcaSessionId: undefined,
          orcaHandle: undefined,
          orcaSurface: undefined,
          contextSynced: undefined,
          updatedAt: Date.now()
        }
      : {
          sessionKey,
          botId,
          chatId,
          chatType,
          threadId,
          agentIdOverride: agentId,
          turns: [],
          updatedAt: Date.now()
        }
    this.sessions.set(key, rec)
    await this.persist()
    return rec
  }

  async setModelOverride(
    botId: string,
    sessionKey: string,
    chatId: string,
    chatType: FeishuChatType,
    model: string | undefined,
    threadId?: string
  ): Promise<SessionRecord> {
    const key = this.mapKey(botId, sessionKey)
    const existing = this.sessions.get(key)
    const rec: SessionRecord = existing
      ? { ...existing, chatType, threadId: threadId ?? existing.threadId, modelOverride: model, updatedAt: Date.now() }
      : {
          sessionKey,
          botId,
          chatId,
          chatType,
          threadId,
          modelOverride: model,
          turns: [],
          updatedAt: Date.now()
        }
    this.sessions.set(key, rec)
    await this.persist()
    return rec
  }

  async clear(botId: string, sessionKey?: string): Promise<void> {
    if (sessionKey) {
      this.sessions.delete(this.mapKey(botId, sessionKey))
    } else {
      for (const [k, rec] of this.sessions.entries()) {
        if (rec.botId === botId) this.sessions.delete(k)
      }
    }
    await this.persist()
  }

  buildPromptWithContext(botId: string, sessionKey: string, userMessage: string): string {
    const rec = this.get(botId, sessionKey)
    if (!rec || rec.turns.length === 0) {
      return userMessage
    }
    const historyLines = rec.turns.map(
      (t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`
    )
    return `Previous conversation context:\n${historyLines.join('\n\n')}\n\nCurrent user message:\n${userMessage}`
  }
}
