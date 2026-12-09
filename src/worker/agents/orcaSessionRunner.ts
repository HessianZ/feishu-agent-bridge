import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { deliverChatMail } from './orcaChatRelay'
import type { FeishuChatType, OrcaEnvironmentOption, SafetyMode, WorkspaceOption } from '../../shared/types'
import { findBinary, spawnCli } from './cliRunner'
import type { AgentProcessStep, AgentRunResult, AgentStreamUpdate } from './types'

export interface OrcaInstalledAgent {
  id: string
  name: string
  default: boolean
}

export interface OrcaSessionBinding {
  orcaSessionId: string
  orcaHandle: string
  orcaSurface: 'chat' | 'terminal'
}

interface OrcaCliEnvelope<T = unknown> {
  ok?: boolean
  result?: T
  error?: { code?: string; message?: string }
}

interface OrcaReadEntry {
  kind?: 'message' | 'error' | 'tool' | string
  role?: 'user' | 'assistant' | string
  name?: string
  state?: string
  text?: string
}

interface OrcaReadResult {
  orcaSessionId?: string
  kind?: 'chat' | 'terminal'
  entries?: OrcaReadEntry[]
  state?: 'working' | 'blocked' | 'waiting' | 'done' | string
}

interface OrcaShowPlace {
  orcaSessionId?: string
  kind?: 'chat' | 'terminal'
  agent?: string
  state?: 'working' | 'blocked' | 'waiting' | 'done' | string
  paneKey?: string
  title?: string
  worktreeId?: string
  lastAssistantMessage?: string
  updatedAt?: number
}

interface OrcaShowResult {
  orcaSessionId?: string
  kind?: 'chat' | 'terminal'
  places?: OrcaShowPlace[]
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Normalizes a workspace path for comparison: unified separators, no trailing slash, case-insensitive on Windows. */
function normalizeWorkspacePath(raw: string): string {
  const unified = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

export async function resolveOrcaBinary(): Promise<string | null> {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) {
    const found = await findBinary(fromEnv)
    if (found) return found
  }
  if (process.platform === 'linux') {
    const configHome = process.env.XDG_CONFIG_HOME
    const configDir = configHome && isAbsolute(configHome)
      ? configHome
      : join(homedir(), '.config')
    // Bare `orca` on Linux can launch GNOME's screen reader instead of Orca IDE.
    return (await findBinary('orca-ide'))
      ?? (await findBinary('/opt/stably-orca/resources/bin/orca-ide'))
      ?? findBinary(join(configDir, 'orca', 'linux-orca-cli-shim', 'orca'))
  }
  return findBinary('orca')
}

export async function runOrcaJson<T>(
  orcaBin: string,
  args: string[],
  signal: AbortSignal,
  cwd?: string
): Promise<OrcaCliEnvelope<T>> {
  const res = await spawnCli({
    binaryPath: orcaBin,
    args: [...args, '--json'],
    cwd,
    signal
  })
  const raw = res.stdout.trim()
  if (!raw) {
    return {
      ok: false,
      error: { message: res.stderr.trim() || `orca ${args[0]} exited with ${res.exitCode}` }
    }
  }
  try {
    return JSON.parse(raw) as OrcaCliEnvelope<T>
  } catch {
    return {
      ok: false,
      error: { message: res.stderr.trim() || raw.slice(0, 300) }
    }
  }
}

export async function listOrcaInstalledAgents(): Promise<OrcaInstalledAgent[] | null> {
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 6000)
  try {
    const env = await runOrcaJson<{ agents?: OrcaInstalledAgent[] }>(
      orcaBin,
      ['agent', 'installed', '--environment', 'local'],
      ctrl.signal
    )
    if (!env.ok || !Array.isArray(env.result?.agents)) return null
    return env.result.agents
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

interface OrcaEnvironmentListRow {
  id?: string
  name?: string
  connectionDependency?: string
  orcadDeployment?: { sshTargetId?: string }
}

interface OrcaHostListRow {
  kind?: string
  id?: string
  name?: string
  connected?: boolean
  connectionStatus?: string
}

export async function listOrcaEnvironments(): Promise<OrcaEnvironmentOption[]> {
  const localEnv: OrcaEnvironmentOption = {
    id: 'local',
    name: 'local',
    kind: 'local',
    connected: true
  }
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return [localEnv]
  const signal = AbortSignal.timeout(5000)
  try {
    const [envRes, hostRes] = await Promise.all([
      runOrcaJson<{ environments?: OrcaEnvironmentListRow[] }>(orcaBin, ['environment', 'list'], signal),
      runOrcaJson<{ hosts?: OrcaHostListRow[] }>(orcaBin, ['host', 'list'], signal)
    ])
    const sshStatusById = new Map<string, boolean>()
    for (const h of hostRes.result?.hosts ?? []) {
      if (h.kind === 'ssh' && h.id) {
        sshStatusById.set(h.id, h.connected === true || h.connectionStatus === 'connected')
      }
    }
    const out: OrcaEnvironmentOption[] = [localEnv]
    const seen = new Set<string>(['local'])
    for (const row of envRes.result?.environments ?? []) {
      const envId = (row.name || row.id || '').trim()
      if (!envId || seen.has(envId)) continue
      seen.add(envId)
      const isSsh = row.connectionDependency === 'ssh-tunnel' || Boolean(row.orcadDeployment?.sshTargetId)
      const sshId = row.orcadDeployment?.sshTargetId
      const connected = sshId ? (sshStatusById.get(sshId) ?? true) : true
      out.push({
        id: envId,
        name: row.name?.trim() || envId,
        kind: isSsh ? 'ssh' : 'remote',
        connected
      })
    }
    return out
  } catch {
    return [localEnv]
  }
}

interface OrcaWorktreePsRow {
  worktreeId?: string
  repo?: string
  bot?: string | null
  displayName?: string
  path?: string
  branch?: string
  hostId?: string
  workspaceKind?: string
  isArchived?: boolean
  isActive?: boolean
  agents?: Array<{ agentType?: string }>
  address?: { environment?: string; worktree?: string } | null
}

interface OrcaWorktreeListRow {
  id?: string
  displayName?: string
  path?: string
  branch?: string
  hostId?: string
  isArchived?: boolean
  createdWithAgent?: string
}

export interface ResolvedOrcaWorkspace {
  selector: string
  id?: string
  resolvedPath?: string
  displayName?: string
  defaultAgentId?: string
}

/**
 * Resolves a selector accepted by `orca ... --worktree` for one worktree row.
 * `address.worktree` is already a selector; otherwise `id:` / `path:` are valid forms.
 */
function worktreeSelector(row: OrcaWorktreePsRow): string | undefined {
  if (row.address?.worktree) return row.address.worktree
  if (row.worktreeId) return `id:${row.worktreeId}`
  if (row.path) return `path:${row.path}`
  return undefined
}

function createdAgentFor(
  createdAgentMap: Map<string, string>,
  worktreeId: string | undefined
): string | undefined {
  if (!worktreeId) return undefined
  const bare = worktreeId.replace(/^id:/, '')
  return (
    createdAgentMap.get(worktreeId) ??
    createdAgentMap.get(bare) ??
    createdAgentMap.get(`id:${bare}`)
  )
}

function toResolvedWorkspace(
  row: OrcaWorktreePsRow,
  createdAgentMap: Map<string, string>
): ResolvedOrcaWorkspace | null {
  const selector = worktreeSelector(row)
  if (!selector) return null
  const defaultAgentId =
    createdAgentFor(createdAgentMap, row.worktreeId) ||
    row.agents?.find((a) => typeof a.agentType === 'string' && a.agentType)?.agentType
  return {
    selector,
    ...(row.worktreeId ? { id: row.worktreeId } : {}),
    ...(row.path ? { resolvedPath: row.path } : {}),
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(defaultAgentId ? { defaultAgentId } : {})
  }
}

function toResolvedFromList(row: OrcaWorktreeListRow): ResolvedOrcaWorkspace | null {
  if (!row.id) return null
  return {
    selector: row.id.startsWith('folder:') ? row.id : `id:${row.id}`,
    id: row.id,
    ...(row.path ? { resolvedPath: row.path } : {}),
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(row.createdWithAgent ? { defaultAgentId: row.createdWithAgent } : {})
  }
}

function rowMatchesWorkspaceId(row: OrcaWorktreePsRow, workspaceId: string): boolean {
  const bare = workspaceId.replace(/^id:/, '')
  const candidates = [row.worktreeId, row.address?.worktree, row.address?.worktree?.replace(/^id:/, '')]
  return candidates.some(
    (value) => value === workspaceId || value === bare || (value && `id:${value}` === workspaceId)
  )
}

export async function listOrcaWorkspaces(environment = 'local'): Promise<{
  defaultWorkspaceId: string
  defaultCwd: string
  workspaces: WorkspaceOption[]
} | null> {
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return null
  const envName = environment.trim() || 'local'
  const signal = AbortSignal.timeout(6000)

  const [psEnv, listEnv] = await Promise.all([
    runOrcaJson<{ worktrees?: OrcaWorktreePsRow[] }>(
      orcaBin,
      ['worktree', 'ps', '--environment', envName],
      signal
    ),
    runOrcaJson<{ worktrees?: OrcaWorktreeListRow[] }>(
      orcaBin,
      ['worktree', 'list', '--environment', envName],
      signal
    )
  ])

  const createdAgentMap = new Map<string, string>()
  for (const row of listEnv.result?.worktrees ?? []) {
    if (row.id && row.createdWithAgent) {
      createdAgentMap.set(row.id, row.createdWithAgent)
    }
  }

  const listRows = (listEnv.result?.worktrees ?? []).filter(
    (r) => !r.isArchived && r.id && (!r.hostId || r.hostId === 'local')
  )
  const psRows = (psEnv.result?.worktrees ?? []).filter(
    (r) => !r.isArchived && r.worktreeId && (!r.hostId || r.hostId === 'local')
  )

  const workspaces: WorkspaceOption[] = []
  const seen = new Set<string>()
  for (const r of psRows) {
    const resolved = toResolvedWorkspace(r, createdAgentMap)
    if (!resolved?.id) continue
    seen.add(resolved.id)
    workspaces.push({
      id: resolved.id,
      environment: envName,
      selector: resolved.selector,
      name: r.displayName || resolved.id,
      project: r.repo || null,
      ...(r.bot ? { bot: r.bot } : {}),
      path: r.path || '',
      branch: r.branch || null,
      kind: r.workspaceKind === 'folder-workspace' ? 'folder' : 'worktree',
      hostId: envName,
      ...(resolved.defaultAgentId ? { defaultAgentId: resolved.defaultAgentId } : {}),
      ...(r.isActive ? { isActive: true } : {})
    })
  }

  // `worktree ps` may omit idle workspaces; `worktree list` still knows them.
  for (const row of listRows) {
    if (!row.id || seen.has(row.id)) continue
    const resolved = toResolvedFromList(row)
    if (!resolved?.id) continue
    workspaces.push({
      id: resolved.id,
      environment: envName,
      selector: resolved.selector,
      name: row.displayName || resolved.id,
      project: null,
      path: row.path || '',
      branch: row.branch || null,
      kind: 'worktree',
      hostId: envName,
      ...(resolved.defaultAgentId ? { defaultAgentId: resolved.defaultAgentId } : {})
    })
  }

  if (workspaces.length === 0) return null
  workspaces.sort(
    (a, b) =>
      (a.project ?? '').localeCompare(b.project ?? '') ||
      a.name.localeCompare(b.name) ||
      a.path.localeCompare(b.path)
  )
  const active = workspaces.find((w) => w.isActive) ?? workspaces[0]
  return {
    defaultWorkspaceId: active?.id ?? '',
    defaultCwd: active?.path ?? '',
    workspaces
  }
}

export async function resolveOrcaWorktreeSelector(
  orcaBin: string,
  workspaceId: string | undefined,
  cwd: string | undefined,
  signal: AbortSignal,
  selectorHint?: string,
  displayNameHint?: string,
  environment = 'local'
): Promise<ResolvedOrcaWorkspace | null> {
  const envName = environment.trim() || 'local'
  const [ps, listEnv] = await Promise.all([
    runOrcaJson<{ worktrees?: OrcaWorktreePsRow[] }>(
      orcaBin,
      ['worktree', 'ps', '--environment', envName],
      signal
    ),
    runOrcaJson<{ worktrees?: OrcaWorktreeListRow[] }>(
      orcaBin,
      ['worktree', 'list', '--environment', envName],
      signal
    )
  ])

  const rows = (ps.result?.worktrees ?? []).filter(
    (r) => !r.isArchived && (!r.hostId || r.hostId === 'local')
  )

  const createdAgentMap = new Map<string, string>()
  for (const w of listEnv.result?.worktrees ?? []) {
    if (w.id && w.createdWithAgent) {
      createdAgentMap.set(w.id, w.createdWithAgent)
    }
  }

  const cleanWsId = workspaceId?.trim()
  const cleanCwd = cwd?.trim() ? normalizeWorkspacePath(cwd.trim()) : undefined

  // 1. Exact workspaceId match. This is the only reliable identity when several
  //    workspaces share the same directory.
  if (cleanWsId) {
    const byId = rows.find((r) => rowMatchesWorkspaceId(r, cleanWsId))
    const resolved = byId ? toResolvedWorkspace(byId, createdAgentMap) : null
    if (resolved) return resolved

    // Idle worktrees can be absent from `worktree ps` but present in `worktree list`.
    const bareId = cleanWsId.replace(/^id:/, '')
    const listMatch = (listEnv.result?.worktrees ?? []).find(
      (w) =>
        (!w.hostId || w.hostId === 'local') &&
        !w.isArchived &&
        (w.id === cleanWsId || w.id === bareId)
    )
    const fromList = listMatch ? toResolvedFromList(listMatch) : null
    if (fromList) return fromList

    // Folder workspaces (and host-only rows) are not always returned by
    // `worktree ps`; trust the explicit selector we obtained from workspace.list.
    if (selectorHint) {
      return {
        selector: selectorHint,
        id: cleanWsId,
        ...(cleanCwd ? { resolvedPath: cleanCwd } : {}),
        ...(displayNameHint ? { displayName: displayNameHint } : {})
      }
    }
    // Explicit workspaceId was configured, do not silently jump to an unrelated workspace.
    return null
  }

  // 2. Active focused workspace when no workspaceId & no explicit path override.
  if (rows.length === 0) return null
  if (!cleanCwd) {
    const active = rows.find((r) => r.isActive) ?? rows[0]
    return active ? toResolvedWorkspace(active, createdAgentMap) : null
  }

  // 3. Legacy fallback by path (prefer active workspace on that path if multiple share it).
  const exactMatches = rows.filter((r) => r.path && normalizeWorkspacePath(r.path) === cleanCwd)
  const exact = exactMatches.find((r) => r.isActive) ?? exactMatches[0]
  if (exact) {
    const resolved = toResolvedWorkspace(exact, createdAgentMap)
    if (resolved) return resolved
  }

  const enclosing = rows
    .filter((r) => r.path && cleanCwd.startsWith(`${normalizeWorkspacePath(r.path)}/`))
    .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))[0]
  if (enclosing) {
    return toResolvedWorkspace(enclosing, createdAgentMap)
  }

  return null
}

async function inspectSession(
  orcaBin: string,
  orcaSessionId: string,
  signal: AbortSignal,
  environment = 'local'
): Promise<{
  show: OrcaShowResult | null
  read: OrcaReadResult | null
  unknownSession: boolean
}> {
  const envName = environment.trim() || 'local'
  const fullId = orcaSessionId.startsWith('orca_session_id:')
    ? orcaSessionId
    : `orca_session_id:${orcaSessionId}`

  const [showEnv, readEnv] = await Promise.all([
    runOrcaJson<OrcaShowResult>(
      orcaBin,
      ['agent', 'show', fullId, '--environment', envName],
      signal
    ),
    runOrcaJson<OrcaReadResult>(
      orcaBin,
      ['agent', 'read', fullId, '--limit', '50', '--environment', envName],
      signal
    )
  ])

  return {
    show: showEnv.ok ? (showEnv.result ?? null) : null,
    read: readEnv.ok ? (readEnv.result ?? null) : null,
    unknownSession: showEnv.error?.code === 'agent_unknown' && readEnv.error?.code === 'agent_unknown'
  }
}

function normalizeUuid(raw: string): string {
  let out = raw.trim()
  if (out.startsWith('orca_session_id:')) {
    out = out.slice('orca_session_id:'.length)
  }
  if (out.startsWith('structured-agent-session-')) {
    out = out.slice('structured-agent-session-'.length)
  }
  const colonIdx = out.indexOf(':')
  if (colonIdx > 0) {
    out = out.slice(0, colonIdx)
  }
  return out
}

function extractLaunchHandles(rawResult: Record<string, unknown>): {
  orcaSessionId?: string
  handle?: string
  surface: 'chat' | 'terminal'
  paneKey?: string
} {
  const launch = (rawResult.launch ?? rawResult) as Record<string, unknown>
  const outcome = (launch.outcome ?? {}) as Record<string, unknown>
  const kind = outcome.kind === 'terminal' ? 'terminal' : 'chat'
  const handle =
    typeof outcome.handle === 'string'
      ? outcome.handle
      : typeof rawResult.agentTerminalHandle === 'string'
        ? rawResult.agentTerminalHandle
        : undefined

  let sessionId: string | undefined
  if (typeof outcome.sessionId === 'string' && outcome.sessionId) {
    sessionId = normalizeUuid(outcome.sessionId)
  } else if (handle?.startsWith('orca_session_id:')) {
    sessionId = normalizeUuid(handle)
  } else if (typeof launch.sessionId === 'string' && launch.sessionId) {
    sessionId = normalizeUuid(launch.sessionId)
  } else if (typeof launch.orcaSessionId === 'string' && launch.orcaSessionId) {
    sessionId = normalizeUuid(launch.orcaSessionId)
  } else if (typeof rawResult.sessionId === 'string' && rawResult.sessionId) {
    sessionId = normalizeUuid(rawResult.sessionId)
  } else if (kind === 'chat' && handle && !handle.startsWith('term_')) {
    sessionId = normalizeUuid(handle)
  }

  return {
    orcaSessionId: sessionId,
    handle: handle ?? (sessionId ? `orca_session_id:${sessionId}` : undefined),
    paneKey: typeof outcome.paneKey === 'string' ? outcome.paneKey : undefined,
    surface: kind
  }
}

async function discoverNewSessionId(
  orcaBin: string,
  worktreeSelector: string,
  agentId: string,
  paneKey: string,
  signal: AbortSignal,
  environment = 'local'
): Promise<string | undefined> {
  const envName = environment.trim() || 'local'
  for (let i = 0; i < 12 && !signal.aborted; i++) {
    const env = await runOrcaJson<{ agents?: OrcaShowPlace[] }>(orcaBin,
      ['agent', 'list', '--environment', envName, '--worktree', worktreeSelector], signal)
    const row = env.result?.agents?.find(a => a.agent === agentId && a.paneKey === paneKey)
    if (row?.orcaSessionId) return normalizeUuid(row.orcaSessionId)
    await sleep(600, signal)
  }
  return undefined
}

export async function listSelectableChats(
  workspaceId: string | undefined,
  cwd: string,
  agentId?: string,
  selectorHint?: string,
  environment = 'local'
) {
  const envName = environment.trim() || 'local'
  const signal = AbortSignal.timeout(8000)
  const bin = await resolveOrcaBinary()
  if (!bin) throw new Error('Orca CLI not found.')
  const wt = await resolveOrcaWorktreeSelector(bin, workspaceId, cwd, signal, selectorHint, undefined, envName)
  if (!wt) throw new Error(`No matching Orca workspace in environment "${envName}".`)
  const effectiveAgent = agentId || wt.defaultAgentId
  const env = await runOrcaJson<{ agents?: OrcaShowPlace[] }>(
    bin,
    ['agent', 'list', '--environment', envName, '--worktree', wt.selector, '--state', 'done'],
    signal
  )
  if (!env.ok) throw new Error(env.error?.message || 'Could not list Orca sessions.')
  return (env.result?.agents ?? [])
    .filter((a) => {
      if (a.kind !== 'chat' || !a.orcaSessionId) return false
      if (effectiveAgent && a.agent !== effectiveAgent) return false
      // `--worktree` already scoped the list. Only reject when both ids are known
      // and differ (folder workspaces may not report worktreeId).
      if (a.worktreeId && wt.id && a.worktreeId !== wt.id) return false
      return true
    })
    .map((a) => ({
      id: a.orcaSessionId!,
      title: `${a.title || a.agent || 'Chat'}${a.agent ? ` [${a.agent}]` : ''}`
    }))
}

function formatOrcaTabTitle(
  botName: string,
  chatType?: FeishuChatType,
  threadId?: string
): string {
  if (chatType === 'topic') {
    const shortTopic = threadId ? threadId.replace(/^omt_/, '').slice(-6) : ''
    return shortTopic ? `飞书 · ${botName} · 话题#${shortTopic}` : `飞书 · ${botName} · 话题`
  }
  if (chatType === 'group') {
    return `飞书 · ${botName} · 群聊`
  }
  if (chatType === 'p2p') {
    return `飞书 · ${botName} · 私聊`
  }
  return `飞书 · ${botName}`
}

// Keep this extremely short: it is re-injected on every relayed turn.
const FEISHU_RULES =
  '[FEISHU_BRIDGE] Answer here; ignore Orca botRequest/handoff JSON; no orchestration reply. Image: `![alt](/abs/path)`. Quick replies: only when 2–3 topic-specific next steps fit, end with `<followups>a|b|c</followups>` (≤12 chars each); else omit. [/FEISHU_BRIDGE]'

export async function runViaOrcaWorkspaceSession(params: {
  /** Explicit agentId override, or empty ('') to inherit the workspace's default agent. */
  agentId: string
  fallbackDefaultAgentId: string
  botName: string
  chatType?: FeishuChatType
  threadId?: string
  environment?: string
  workspaceId?: string
  /** `--worktree` selector for the exact workspace (folder workspaces included). */
  workspaceSelector?: string
  workspaceName?: string
  workspacePath?: string
  cwd?: string
  userPrompt: string
  systemPrompt?: string
  /** Inject the role/context block once into an already bound session. */
  injectSystemPrompt?: boolean
  model?: string
  safetyMode: SafetyMode
  existingBinding?: OrcaSessionBinding
  signal: AbortSignal
  onBinding: (binding: OrcaSessionBinding) => Promise<void>
  onChunk?: (text: string, update?: AgentStreamUpdate) => void
}): Promise<{ handledByOrca: boolean; resolvedAgentId?: string; resolvedCwd?: string; result?: AgentRunResult }> {
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return { handledByOrca: false }
  const envName = params.environment?.trim() || 'local'

  const wt = await resolveOrcaWorktreeSelector(
    orcaBin,
    params.workspaceId,
    params.workspacePath || params.cwd,
    params.signal,
    params.workspaceSelector,
    params.workspaceName,
    envName
  )
  if (!wt) {
    return { handledByOrca: false }
  }

  const effectiveAgentId =
    params.agentId.trim() || wt.defaultAgentId || params.fallbackDefaultAgentId
  if (!effectiveAgentId) {
    return {
      handledByOrca: true,
      result: {
        ok: false,
        text: '',
        error: 'No agent harness configured on this workspace or enabled in Orca.'
      }
    }
  }

  const readOnlyPrefix =
    params.safetyMode === 'read-only'
      ? '[STRICT_READ_ONLY_MODE]\nOnly inspect/read files and explain; do NOT edit files or run mutating commands.\n[/STRICT_READ_ONLY_MODE]\n\n'
      : ''

  let activeBinding = params.existingBinding
    ? {
        ...params.existingBinding,
        orcaSessionId: normalizeUuid(params.existingBinding.orcaSessionId)
      }
    : undefined
  let resolvedAgentForPoll = effectiveAgentId
  let mailSubject: string | undefined
  let terminalBaseline: OrcaReadEntry[] = []
  let baselineUpdatedAt = 0
  let baselineLastMsg = ''
  if (activeBinding) {
    const check = await inspectSession(orcaBin, activeBinding.orcaSessionId, params.signal, envName)
    const sessionId = activeBinding.orcaSessionId
    const places = check.show?.places ?? []
    const workspacePlaces = places.filter((p) =>
      !p.worktreeId || !wt.id || p.worktreeId.replace(/^id:/, '') === wt.id.replace(/^id:/, '')
    )
    const place =
      workspacePlaces.find(
        (p) => p.orcaSessionId && normalizeUuid(p.orcaSessionId) === sessionId
      ) ??
      workspacePlaces.find(
        (p) =>
          !p.orcaSessionId &&
          p.kind === activeBinding!.orcaSurface &&
          (!params.agentId.trim() || p.agent === params.agentId.trim())
      )
    if (!place || (!check.read && place.kind !== 'terminal')) {
      // A closed tab can still have readable history. Only renew an explicitly scoped
      // binding when neither the session nor the workspace lists a dispatchable place.
      const closedSession = Array.isArray(check.show?.places) && check.show.places.length === 0 &&
        normalizeUuid(check.show.orcaSessionId ?? '') === sessionId &&
        normalizeUuid(check.read?.orcaSessionId ?? '') === sessionId && check.read?.state === 'done'
      if (params.workspaceId?.trim() && wt.id && (closedSession || check.unknownSession) &&
          !params.signal.aborted) {
        const roster = await runOrcaJson<{ agents?: OrcaShowPlace[]; truncated?: boolean }>(
          orcaBin,
          ['agent', 'list', '--environment', envName, '--worktree', wt.selector],
          params.signal
        )
        if (roster.ok && roster.result?.truncated === false && Array.isArray(roster.result.agents) &&
            !roster.result.agents.some((a) => a.orcaSessionId && normalizeUuid(a.orcaSessionId) === sessionId)) {
          activeBinding = undefined
        }
      }
      if (activeBinding) return {
        handledByOrca: true,
        resolvedAgentId: effectiveAgentId,
        resolvedCwd: wt.resolvedPath,
        result: { ok: false, text: '', error: 'Bound Orca session unavailable in this workspace. Select another session or send /new.' }
      }
    } else {
      if (place.state !== 'done' || ['working', 'blocked', 'waiting'].some(state => state === check.read?.state)) {
        return {
          handledByOrca: true,
          resolvedAgentId: effectiveAgentId,
          resolvedCwd: wt.resolvedPath,
          result: { ok: false, text: '', error: 'Orca session is busy or waiting for input.' }
        }
      }
      if (place.agent) resolvedAgentForPoll = place.agent
      terminalBaseline = check.read?.entries ?? []
      baselineUpdatedAt = place.updatedAt ?? 0
      baselineLastMsg = place.lastAssistantMessage?.trim() ?? ''
    }
  }

  const launching = !activeBinding
  if (!activeBinding) {
    // Launch a fresh visible Chat / Agent tab inside the target Orca workspace!
    const firstTurnParts: string[] = []
    if (params.systemPrompt?.trim()) {
      firstTurnParts.push(params.systemPrompt.trim())
    }
    firstTurnParts.push(FEISHU_RULES)
    firstTurnParts.push(`${readOnlyPrefix}${params.userPrompt}`)
    const fullFirstPrompt = firstTurnParts.join('\n\n')

    const launchArgs = [
      'agent',
      'launch',
      '--environment',
      envName,
      '--agent',
      effectiveAgentId,
      '--worktree',
      wt.selector,
      '--prompt',
      fullFirstPrompt
    ]
    if (params.model?.trim()) {
      launchArgs.push('--model', params.model.trim())
    }

    const launchEnv = await runOrcaJson<Record<string, unknown>>(
      orcaBin,
      launchArgs,
      params.signal,
      envName === 'local' ? (wt.resolvedPath || params.cwd) : undefined
    )

    if (!launchEnv.ok || !launchEnv.result) {
      return {
        handledByOrca: true,
        resolvedAgentId: effectiveAgentId,
        resolvedCwd: wt.resolvedPath,
        result: {
          ok: false,
          text: '',
          error: launchEnv.error?.message || 'Failed to launch agent in Orca workspace.'
        }
      }
    }

    const extracted = extractLaunchHandles(launchEnv.result)
    let sessionId = extracted.orcaSessionId
    if (!sessionId && extracted.paneKey) {
      sessionId = await discoverNewSessionId(
        orcaBin,
        wt.selector,
        effectiveAgentId,
        extracted.paneKey,
        params.signal,
        envName
      )
    }

    if (!sessionId) {
      return {
        handledByOrca: true,
        resolvedAgentId: effectiveAgentId,
        resolvedCwd: wt.resolvedPath,
        result: {
          ok: false,
          text: '',
          error: 'Agent launched in Orca, but session ID could not be resolved.'
        }
      }
    }

    const tabTitle = formatOrcaTabTitle(params.botName, params.chatType, params.threadId)
    if (extracted.surface === 'chat') {
      void runOrcaJson(
        orcaBin,
        ['chat', 'rename', '--environment', envName, '--session', sessionId, '--name', tabTitle],
        params.signal
      ).catch(() => undefined)
    } else if (extracted.handle?.startsWith('term_')) {
      void runOrcaJson(
        orcaBin,
        [
          'terminal',
          'rename',
          '--environment',
          envName,
          '--terminal',
          extracted.handle,
          '--title',
          tabTitle
        ],
        params.signal
      ).catch(() => undefined)
    }

    activeBinding = {
      orcaSessionId: sessionId,
      orcaHandle:
        extracted.surface === 'chat'
          ? `orca_session_id:${sessionId}`
          : extracted.handle || `orca_session_id:${sessionId}`,
      orcaSurface: extracted.surface
    }
    await params.onBinding(activeBinding)
  } else {
    // Follow-up turn into the existing Orca session:
    // 1. Do NOT re-inject systemPrompt (already sent on session creation / context).
    // 2. Tell the agent explicitly that this mail came via an ephemeral Feishu relay terminal
    //    so it answers directly in chat instead of calling `orca orchestration reply`.
    const contextPrefix =
      params.injectSystemPrompt && params.systemPrompt?.trim()
        ? `${params.systemPrompt.trim()}\n\n`
        : ''
    const body = `${readOnlyPrefix}${contextPrefix}${params.userPrompt}\n\n${FEISHU_RULES}`
    // Send only agent mail: raw PTY input could reach a shell if the agent exits.
    const subject = `Feishu ${randomUUID()}`
    if (activeBinding.orcaSurface === 'chat') mailSubject = subject
    try {
      const targetAddress =
        activeBinding.orcaSurface === 'terminal' && activeBinding.orcaHandle?.startsWith('term_')
          ? activeBinding.orcaHandle
          : `orca_session_id:${activeBinding.orcaSessionId}`
      await deliverChatMail(orcaBin, wt.selector, targetAddress, subject,
        body, params.signal, (args, signal) => runOrcaJson(orcaBin, args, signal), envName)
    } catch (err) {
      return { handledByOrca: true, resolvedAgentId: resolvedAgentForPoll, resolvedCwd: wt.resolvedPath, result: { ok: false, text: '', error: String(err) } }
    }
  }

  // Poll `orca agent show` + `orca agent read` to stream chunks and capture completion
  let lastStreamKey = ''
  let lastStreamed = ''
  let latestSteps: AgentProcessStep[] = []
  let latestNotes: string[] = []
  let sawTurnActivity = false
  const pollStart = Date.now()

  while (!params.signal.aborted) {
    await sleep(650, params.signal)
    if (params.signal.aborted) break

    const { show, read } = await inspectSession(orcaBin, activeBinding.orcaSessionId, params.signal, envName)
    const places = show?.places ?? []
    const place =
      places.find(
        (p) => p.orcaSessionId && normalizeUuid(p.orcaSessionId) === activeBinding!.orcaSessionId
      ) ??
      places.find(
        (p) =>
          (!resolvedAgentForPoll || p.agent === resolvedAgentForPoll) &&
          (!p.worktreeId || !wt.id || p.worktreeId === wt.id)
      )
    const placeState = place?.state ?? places[0]?.state
    const readState = read?.state
    const entries = read?.entries ?? []

    // `read` returns a rolling window: a full window does not grow on the next turn.
    let start = 0
    if (!mailSubject && terminalBaseline.length) {
      let overlap = Math.min(entries.length, terminalBaseline.length)
      while (overlap && !terminalBaseline.slice(-overlap).every((e, i) =>
        e.kind === entries[i]?.kind && e.role === entries[i]?.role && e.text === entries[i]?.text)) overlap--
      start = overlap
    }
    const hasTranscript = read !== null
    const userIdx = entries.findIndex((e, i) => i >= start && e.kind === 'message' && e.role === 'user' &&
      (!mailSubject || e.text?.split('\n').includes(`Subject: ${mailSubject}`)))
    if (hasTranscript && userIdx < 0 && !launching) continue
    const later = entries.slice(userIdx >= 0 ? userIdx + 1 : start)
    const nextUser = later.findIndex(e => e.kind === 'message' && e.role === 'user')
    const afterUser = nextUser < 0 ? later : later.slice(0, nextUser)
    if (userIdx >= 0 || placeState === 'working') sawTurnActivity = true

    latestSteps = afterUser
      .filter((e) => e.kind === 'tool' && typeof e.name === 'string')
      .map((e) => ({
        name: e.name!,
        state: typeof e.state === 'string' ? e.state : 'running'
      }))

    // A turn can contain several assistant messages: tool/image progress and the
    // final answer. Only the last one is the user-facing reply; earlier ones are
    // process. This is structural (message order), not text matching/truncation.
    const assistantEntries = afterUser
      .filter((e) => e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string')
      .map((e) => e.text!.trim())
      .filter(Boolean)
    const assistantText = assistantEntries.length > 0
      ? assistantEntries[assistantEntries.length - 1]!
      : ''
    latestNotes = assistantEntries.slice(0, -1)

    const isWaiting = placeState === 'blocked' || placeState === 'waiting'
    const streamKey = `${assistantText}::${isWaiting ? 'wait' : 'run'}::${latestSteps.map((s) => `${s.name}:${s.state}`).join(',')}::${latestNotes.join('\u001f')}`

    if ((assistantText || latestSteps.length > 0 || latestNotes.length > 0 || isWaiting) && streamKey !== lastStreamKey) {
      lastStreamKey = streamKey
      lastStreamed = assistantText
      params.onChunk?.(assistantText, {
        text: assistantText,
        steps: latestSteps,
        notes: latestNotes,
        waitingForInput: isWaiting
      })
    }

    if (isWaiting) {
      continue
    }

    const errEntry = afterUser.find((e) => e.kind === 'error' && typeof e.text === 'string')
    const isSettled =
      placeState === 'done' && readState !== 'working' && (sawTurnActivity || Date.now() - pollStart > 5000)

    if (errEntry && placeState !== 'working' && readState !== 'working') {
      return {
        handledByOrca: true,
        resolvedAgentId: resolvedAgentForPoll,
        resolvedCwd: wt.resolvedPath,
        result: {
          ok: false,
          text: assistantText,
          steps: latestSteps,
          processNotes: latestNotes,
          error: errEntry.text
        }
      }
    }

    const fallbackMsg = place?.lastAssistantMessage?.trim() ?? ''
    const hasNewFallbackMsg =
      fallbackMsg.length > 0 &&
      (launching ||
        (place?.updatedAt ?? 0) > baselineUpdatedAt ||
        fallbackMsg !== baselineLastMsg)

    if (isSettled && (assistantText.length > 0 || userIdx >= 0 || (!hasTranscript && hasNewFallbackMsg))) {
      const finalReply = assistantText || (hasNewFallbackMsg ? fallbackMsg : '')
      if (finalReply) {
        return {
          handledByOrca: true,
          resolvedAgentId: resolvedAgentForPoll,
          resolvedCwd: wt.resolvedPath,
          result: {
            ok: true,
            text: finalReply,
            steps: latestSteps,
            processNotes: latestNotes
          }
        }
      }
    }
  }

  return {
    handledByOrca: true,
    resolvedAgentId: resolvedAgentForPoll,
    resolvedCwd: wt.resolvedPath,
    result: {
      ok: false,
      aborted: params.signal.aborted,
      text: lastStreamed,
      steps: latestSteps,
      processNotes: latestNotes,
      error: params.signal.aborted ? 'Task stopped or timed out.' : 'Task timed out.'
    }
  }
}
