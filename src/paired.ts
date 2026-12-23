// Reaches local and paired Orca servers from the desktop app.
// Reads use Orca's official CLI. Navigation & tab closing use Orca's desktop/paired runtime RPCs
// until Orca ships official plugin navigation/close APIs (stablyai/orca PR #63525).
// Parts adapted from orca-nagne-custom, MIT License, Copyright (c) 2026 nagne.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  projectOf,
  isHiddenName,
  isHiddenProject,
  buildAutomations,
  mergeChats,
  needsPerson,
  parseHiddenList,
  parseHiddenProjects,
  type RawAgent,
  type RawAutomation
} from './classify'
import type {
  ActionResult,
  ActiveChat,
  DeckAutomation,
  DeckChat,
  DeckSettings,
  HostStatus,
  OfflineHost,
  ProjectMetaMap
} from './protocol'

const STRUCTURED_CAPS = [
  'agent-session.structured.v1',
  'agent-session.structured.claude.v1',
  'agent-session.structured.registered-agents.v1',
  'agent-session.structured.pi-dialogs.v1'
] as const

export function worktreeSelector(worktreeId: string): string {
  return worktreeId.startsWith('id:') || worktreeId.startsWith('folder:') ? worktreeId : `id:${worktreeId}`
}

export function resourcesDir(
  execPath: string = process.execPath,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const fromEnv = env.ORCA_APP_RESOURCES_PATH?.trim()
  if (fromEnv) return fromEnv.replaceAll('\\', '/').replace(/\/+$/, '')
  const path = execPath.replaceAll('\\', '/')
  const contents = path.indexOf('.app/Contents/')
  if (platform === 'darwin' && contents > 0) {
    return `${path.slice(0, contents)}.app/Contents/Resources`
  }
  const slash = path.lastIndexOf('/')
  if (slash > 0) return `${path.slice(0, slash)}/resources`
  return null
}

export function cliPath(
  execPath: string = process.execPath,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  const res = resourcesDir(execPath, platform, env)
  if (platform === 'win32') return res ? `${res}/bin/orca.exe` : 'orca.exe'
  if (platform === 'darwin' && res) return `${res}/bin/orca`
  if (res && existsSync(`${res}/bin/orca`)) return `${res}/bin/orca`
  return 'orca'
}

export function candidateClientPaths(
  execPath: string = process.execPath,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const rel = 'app.asar.unpacked/out/cli/runtime/client.js'
  const list: string[] = []
  const add = (dir: string | null | undefined) => {
    const clean = dir?.trim().replaceAll('\\', '/').replace(/\/+$/, '')
    if (!clean) return
    const full = `${clean}/${rel}`
    if (!list.includes(full)) list.push(full)
  }
  add(env.ORCA_APP_RESOURCES_PATH)
  add(resourcesDir(execPath, platform, env))
  if (platform === 'darwin') {
    add('/Applications/Orca.app/Contents/Resources')
  } else if (platform === 'linux') {
    add('/opt/Orca/resources')
    add('/usr/lib/orca/resources')
  } else if (platform === 'win32' && env.LOCALAPPDATA) {
    add(`${env.LOCALAPPDATA}/Programs/Orca/resources`)
  }
  return list
}

export function clientPath(
  execPath: string = process.execPath,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync
): string | null {
  const candidates = candidateClientPaths(execPath, platform, env)
  for (const c of candidates) {
    if (exists(c)) return c
  }
  return null
}

export type Run = (args: string[], timeoutMs?: number) => Promise<any>

export const runCli: Run = (args, timeoutMs = 20000) =>
  new Promise((resolve, reject) => {
    execFile(
      cliPath(),
      [...args, '--json'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        try {
          const reply = JSON.parse(stdout)
          if (reply.ok === false) reject(new Error(reply.error?.message ?? 'Orca refused the call'))
          else resolve(reply.result)
        } catch {
          const detail = stderr?.trim() || error?.message || 'Orca returned no JSON'
          reject(new Error(detail))
        }
      }
    )
  })

function envArgs(env: string): string[] {
  return env === 'local' ? [] : ['--environment', env]
}

function isAutomationRun(agent: RawAgent): boolean {
  if (agent.kind && agent.kind !== 'chat') return true
  const ws = (agent.workspace ?? '').toLowerCase()
  return ws.startsWith('auto-')
}

// Slash commands that are housekeeping, not a new user prompt waiting for an assistant reply.
const IGNORED_USER_COMMANDS = new Set(['/compact', '/clear', '/help', '/status', '/cost'])

// Cache full last assistant replies per chat + updatedAt so `agent read` runs only once per new message.
const fullMessageCache = new Map<
  string,
  { updatedAt: number; text: string; question?: string; lastRole?: 'assistant' | 'user' }
>()

async function enrichFullMessages(
  liveChats: Array<{ env: string; envName: string; agent: RawAgent }>,
  hidden: readonly string[],
  run: Run,
  diagnostics: string[]
): Promise<void> {
  const toFetch: Array<{ env: string; agent: RawAgent; cacheKey: string; stamp: number }> = []
  for (const { env, agent } of liveChats) {
    if (!agent.orcaSessionId) continue
    if (agent.state === 'working' || agent.state === 'running') continue
    if (isHiddenProject(projectOf(agent), hidden)) continue

    const asking = needsPerson(agent)
    const cacheKey = `${env}:${agent.orcaSessionId}${asking ? ':asking' : ''}`
    const stamp = typeof agent.updatedAt === 'number' ? agent.updatedAt : 0
    const cached = fullMessageCache.get(cacheKey)
    if (cached && cached.updatedAt === stamp) {
      if (cached.text) agent.lastAssistantMessage = cached.text
      agent.question = cached.question
      agent.lastRole = cached.lastRole
      continue
    }
    toFetch.push({ env, agent, cacheKey, stamp })
  }

  if (toFetch.length === 0) return

  // Fetch up to 6 at a time, newest first, capping at 30 per refresh so cold startup stays fast.
  toFetch.sort((a, b) => b.stamp - a.stamp)
  const batchList = toFetch.slice(0, 30)
  const CONCURRENCY = 6
  let fetched = 0

  for (let i = 0; i < batchList.length; i += CONCURRENCY) {
    const slice = batchList.slice(i, i + CONCURRENCY)
    await Promise.allSettled(
      slice.map(async ({ env, agent, cacheKey, stamp }) => {
        try {
          const res = await run(['agent', 'read', agent.orcaSessionId!, '--limit', '20', ...envArgs(env)], 12000)
          const entries: Array<{ kind?: string; role?: string; text?: string; pending?: boolean }> = res?.entries ?? []
          let fullText = ''
          let lastRole: 'assistant' | 'user' | undefined
          for (let j = entries.length - 1; j >= 0; j--) {
            const e = entries[j]
            if (e?.kind !== 'message' || typeof e.text !== 'string') continue
            const txt = e.text.trim()
            if (!txt) continue
            if (e.role === 'user') {
              const cmd = txt.split(/\s+/, 1)[0]?.toLowerCase() ?? ''
              if (IGNORED_USER_COMMANDS.has(cmd)) continue
              if (!lastRole) lastRole = 'user'
            } else if (e.role === 'assistant') {
              if (!lastRole) lastRole = 'assistant'
              if (!fullText) fullText = txt
            }
            if (lastRole && fullText) break
          }
          const question = entries.findLast((e) => e?.kind === 'question' && e.pending && e.text?.trim())?.text
          agent.question = question
          agent.lastRole = lastRole
          fullMessageCache.set(cacheKey, { updatedAt: stamp, text: fullText, question, lastRole })
          if (fullText) {
            agent.lastAssistantMessage = fullText
            fetched++
          }
        } catch {
          // Keep truncated snippet from `agent list` on read timeout/failure.
        }
      })
    )
  }
  diagnostics.push(`full-message reads: ${fetched}/${batchList.length} (cache size ${fullMessageCache.size})`)
}

const settle = async <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> => (await Promise.allSettled([p]))[0]!

const BOT_LIST_MS = 5 * 60 * 1000
const botNamesCache = new Map<string, { at: number; names: Set<string> }>()

const PROJECT_META_MS = 10 * 60 * 1000
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif|avif|svg\+xml);base64,/i
// Orca refuses a panel answer over 1 MiB, and one answer carries one icon.
const MAX_ICON_URI_CHARS = 1000 * 1024
const DEFAULT_ORCA_BADGE = '#737373'
/** `data` holds the pictures themselves; the panel gets ids and asks for each picture on its own. */
let projectMetaCache: { at: number; key: string; data: ProjectMetaMap; complete: boolean } | null = null

export function normalizeProjectKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function projectMetaKey(env: string, name: string): string {
  return `${env}:${normalizeProjectKey(name)}`
}

type RawRepo = {
  displayName?: string
  badgeColor?: string
  hiddenAt?: number | null
  repoIcon?: { type?: string; src?: string } | null
}

type HostEntry = { id: string; name: string; kind: 'local' | 'remote' }

/** Paired servers from the last good `environment list`, used while that call fails. */
let knownPaired: HostEntry[] | null = null

async function listHosts(
  settings: DeckSettings,
  run: Run,
  diagnostics?: string[]
): Promise<{ hosts: HostEntry[]; complete: boolean; envListFailed: boolean; envError: string | null }> {
  const scope = settings.hostScope ?? 'auto'
  const hiddenHosts = parseHiddenList(settings.hiddenHosts ?? '')
  const hosts: HostEntry[] = []
  let complete = true
  let envListFailed = false
  let envError: string | null = null

  if (scope !== 'remote') {
    hosts.push({ id: 'local', name: 'Local', kind: 'local' })
  }

  if (scope !== 'local') {
    try {
      const listed = await run(['environment', 'list'])
      const paired: Array<{ id: string; name?: string }> = listed?.environments ?? []
      knownPaired = paired.map((e) => ({ id: e.id, name: e.name ?? e.id, kind: 'remote' as const }))
      const visible = knownPaired.filter((h) => !isHiddenName(h.name, hiddenHosts) && !isHiddenName(h.id, hiddenHosts))
      hosts.push(...visible)
    } catch (e) {
      complete = false
      envListFailed = true
      envError = (e as Error).message
      const visible = (knownPaired ?? []).filter(
        (h) => !isHiddenName(h.name, hiddenHosts) && !isHiddenName(h.id, hiddenHosts)
      )
      hosts.push(...visible)
      diagnostics?.push(`environment list FAILED: ${envError}`)
    }
  }

  diagnostics?.push(`scope=${scope} hosts=${hosts.map((h) => h.name).join(', ') || 'none'}`)
  return { hosts, complete, envListFailed, envError }
}

const iconId = (src: string): string => createHash('sha1').update(src).digest('hex').slice(0, 16)
const withIconIds = (data: ProjectMetaMap): ProjectMetaMap =>
  Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.icon ? { ...v, icon: iconId(v.icon) } : v]))

/** The picture behind an id from the last `scanProjectMeta`. */
export const projectIcon = (key: string): string | null =>
  projectMetaCache && Object.hasOwn(projectMetaCache.data, key) ? (projectMetaCache.data[key]?.icon ?? null) : null

/** Reads project badge colors and uploaded icons from Orca, scoped per host so same-named repos never collide. */
export async function scanProjectMeta(
  settings: DeckSettings,
  force = false,
  run: Run = runCli
): Promise<ProjectMetaMap> {
  const cacheKey = `${settings.hostScope}:${settings.hiddenHosts}:${settings.hiddenProjects}`
  const known = projectMetaCache?.key === cacheKey ? projectMetaCache : null
  if (!force && known?.complete && Date.now() - known.at < PROJECT_META_MS) return withIconIds(known.data)

  const listed = await listHosts(settings, run)
  let complete = listed.complete
  const hidden = parseHiddenProjects(settings.hiddenProjects)
  const visibleMap: ProjectMetaMap = {}
  const hiddenMap: ProjectMetaMap = {}

  await Promise.all(
    listed.hosts.map(async (host) => {
      const res = await settle(run(['repo', 'list', ...envArgs(host.id)], 15000))
      if (res.status !== 'fulfilled') {
        complete = false
        return
      }
      const repos: RawRepo[] = Array.isArray(res.value?.repos)
        ? res.value.repos
        : Array.isArray(res.value)
          ? res.value
          : []
      for (const r of repos) {
        const rawName = typeof r?.displayName === 'string' ? r.displayName : ''
        const norm = normalizeProjectKey(rawName)
        if (!norm || isHiddenProject(rawName, hidden)) continue

        const key = `${host.id}:${norm}`
        const target = r.hiddenAt ? hiddenMap : visibleMap
        const entry = { ...(target[key] ?? {}) }
        const color = typeof r.badgeColor === 'string' ? r.badgeColor.trim() : ''
        if (!entry.color && HEX_COLOR_RE.test(color) && color.toLowerCase() !== DEFAULT_ORCA_BADGE) {
          entry.color = color
        }
        const iconSrc = r.repoIcon?.type === 'image' && typeof r.repoIcon.src === 'string' ? r.repoIcon.src : ''
        if (!entry.icon && iconSrc.length <= MAX_ICON_URI_CHARS && DATA_IMAGE_RE.test(iconSrc)) {
          entry.icon = iconSrc
        }
        if (entry.color || entry.icon) target[key] = entry
      }
    })
  )

  // Visible repos take precedence over archived/hidden entries with the same display name on the same host.
  // While a host is out of reach, its projects keep the last known look, and the next request asks again.
  const data: ProjectMetaMap = { ...(complete ? {} : known?.data), ...hiddenMap }
  for (const [k, v] of Object.entries(visibleMap)) {
    data[k] = { ...data[k], ...v }
  }
  projectMetaCache = { at: Date.now(), key: cacheKey, data, complete }
  return withIconIds(data)
}

/** Names of the bots on one host. Older Orca versions have no `bot list`; their chats just show without the bot icon. */
async function botNames(env: string, run: Run, diagnostics: string[]): Promise<Set<string>> {
  const cached = botNamesCache.get(env)
  if (cached && Date.now() - cached.at < BOT_LIST_MS) return cached.names
  let names = cached?.names ?? new Set<string>()
  try {
    const res = await run(['bot', 'list', ...envArgs(env)], 8000)
    names = new Set(((res?.bots ?? []) as Array<{ name?: string }>).flatMap((b) => (b.name ? [b.name] : [])))
  } catch (e) {
    diagnostics.push(`bot list skipped: ${(e as Error)?.message ?? e}`)
  }
  botNamesCache.set(env, { at: Date.now(), names })
  return names
}

const BOT_TITLES_MS = 60 * 1000
const BOT_TITLES_RETRY_MS = 15 * 1000
const botTitlesCache = new Map<string, { at: number; titles: Map<string, string> }>()

/** `agent list` titles every bot chat with the bot's own name; `bot chats` has each chat's real title. */
async function applyBotTitles(
  liveChats: Array<{ env: string; agent: RawAgent }>,
  hidden: readonly string[],
  run: Run,
  diagnostics: string[]
): Promise<void> {
  const groups = new Map<string, { env: string; name: string; agents: RawAgent[] }>()
  for (const { env, agent } of liveChats) {
    const name = agent.workspace
    if (!agent.isBot || !name || isHiddenProject(name, hidden)) continue
    if (agent.title?.trim() && agent.title.trim() !== name.trim()) continue
    const key = `${env}:${name}`
    const group = groups.get(key) ?? { env, name, agents: [] }
    group.agents.push(agent)
    groups.set(key, group)
  }

  const queue = [...groups]
  const next = async (): Promise<void> => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const [key, { env, name, agents }] = item
      let cached = botTitlesCache.get(key)
      // A chat without a known title is asked about sooner, since Orca names new chats after their first turn.
      const maxAge = agents.every((a) => cached?.titles.has(a.orcaSessionId!)) ? BOT_TITLES_MS : BOT_TITLES_RETRY_MS
      if (!cached || Date.now() - cached.at >= maxAge) {
        let titles = cached?.titles ?? new Map<string, string>()
        try {
          const res = await run(['bot', 'chats', '--bot', name, ...envArgs(env)], 8000)
          titles = new Map(
            ((res?.chats ?? []) as Array<{ id?: string; title?: string }>).flatMap((c) =>
              c.id && c.title?.trim() ? [[c.id, c.title.trim()] as const] : []
            )
          )
        } catch (e) {
          diagnostics.push(`bot chat titles skipped: ${(e as Error)?.message ?? e}`)
        }
        cached = { at: Date.now(), titles }
        botTitlesCache.set(key, cached)
      }
      for (const a of agents) a.title = cached.titles.get(a.orcaSessionId!) ?? a.title
    }
  }
  await Promise.all(Array.from({ length: 6 }, next))
}

/** Last good answers per host, shown while the host cannot be read so its chats do not vanish for a refresh. */
const lastAgents = new Map<string, { at: number; agents: RawAgent[] }>()
const lastAutos = new Map<string, RawAutomation[]>()

// Kept across scans, since a failed read is usually over before anyone opens Diagnostics.
const MAX_EVENTS = 8
const readEvents: string[] = []
function noteEvent(text: string): void {
  readEvents.unshift(`${new Date().toISOString()} ${text}`)
  readEvents.length = Math.min(readEvents.length, MAX_EVENTS)
}

/** Resets in-memory worker caches (intended for tests). */
export function resetCachesForTest(): void {
  knownPaired = null
  projectMetaCache = null
  lastAgents.clear()
  lastAutos.clear()
  fullMessageCache.clear()
  botNamesCache.clear()
  botTitlesCache.clear()
  readEvents.length = 0
}

export async function scanDeck(
  settings: DeckSettings,
  run: Run = runCli
): Promise<{
  hosts: HostStatus[]
  chats: DeckChat[]
  automations: DeckAutomation[]
  offline: OfflineHost[]
  diagnostics: string[]
}> {
  const diagnostics: string[] = [
    `platform=${process.platform}`,
    `resources=${resourcesDir() ?? 'none'}`,
    `cli=${cliPath()}`
  ]

  const { hosts: listedHosts, complete, envListFailed, envError } = await listHosts(settings, run, diagnostics)
  const offline: OfflineHost[] = []

  if (envListFailed) {
    noteEvent(`environment list FAILED: ${envError ?? 'unknown'}`)
    // Only surface an offline paired-servers notice when the user explicitly asked for remote servers
    // and none were previously discovered. Local-only users should never see a server offline warning.
    if (settings.hostScope === 'remote' && (!knownPaired || knownPaired.length === 0)) {
      offline.push({ id: '__paired__', name: 'Paired servers', kind: 'remote', since: null })
    }
  }

  const hostStateById = new Map<string, HostStatus>()
  for (const h of listedHosts) {
    hostStateById.set(h.id, {
      id: h.id,
      name: h.name,
      kind: h.kind,
      online: true,
      lastGoodAt: lastAgents.get(h.id)?.at ?? null,
      chatCount: 0,
      autoCount: 0,
      error: null
    })
  }

  const liveChats: Array<{ env: string; envName: string; agent: RawAgent }> = []
  // Chats kept from an earlier read already carry their full message and title, and their host would not answer.
  const freshChats: typeof liveChats = []
  const autoRunsByEnv = new Map<string, RawAgent[]>()
  const rawAutos: Array<{ env: string; envName: string; auto: RawAutomation }> = []

  await Promise.all(
    listedHosts.map(async (host) => {
      const [agentsRes, autosRes, bots] = await Promise.all([
        settle(run(['agent', 'list', ...envArgs(host.id)])),
        settle(run(['automations', 'list', ...envArgs(host.id)])),
        botNames(host.id, run, diagnostics)
      ])

      const hs = hostStateById.get(host.id)!
      const known = lastAgents.get(host.id)
      const fresh = agentsRes.status === 'fulfilled'
      if (agentsRes.status === 'fulfilled') {
        const listed: RawAgent[] = agentsRes.value?.agents ?? []
        if (!listed.length && known?.agents.length) noteEvent(`${host.name}: chats went from ${known.agents.length} to 0`)
        const now = Date.now()
        lastAgents.set(host.id, { at: now, agents: listed })
        hs.online = true
        hs.lastGoodAt = now
      } else {
        const reason = (agentsRes.reason as Error)?.message ?? String(agentsRes.reason)
        const failure = `${host.name} agent list FAILED: ${reason}`
        diagnostics.push(failure)
        noteEvent(failure)
        hs.online = false
        hs.lastGoodAt = known?.at ?? null
        hs.error = reason
        offline.push({ id: host.id, name: host.name, kind: host.kind, since: known?.at ?? null })
      }

      const agents = lastAgents.get(host.id)?.agents
      if (agents) {
        const runs: RawAgent[] = []
        let chatCount = 0
        for (const a of agents) {
          if (isAutomationRun(a)) {
            runs.push(a)
          } else if (a.kind === 'chat' && a.orcaSessionId) {
            chatCount++
            if (!a.repo && a.workspace && bots.has(a.workspace)) a.isBot = true
            const chat = { env: host.id, envName: host.name, agent: a }
            liveChats.push(chat)
            if (fresh) freshChats.push(chat)
          }
        }
        autoRunsByEnv.set(host.id, runs)
        diagnostics.push(`${host.name}: ${chatCount} chats, ${runs.length} automation runs${fresh ? '' : ' (last good read)'}`)
      }

      if (autosRes.status === 'fulfilled') {
        const list: RawAutomation[] = Array.isArray(autosRes.value?.automations)
          ? autosRes.value.automations
          : Array.isArray(autosRes.value)
            ? autosRes.value
            : []
        lastAutos.set(host.id, list)
        diagnostics.push(`${host.name}: ${list.length} scheduled automations`)
      } else {
        const reason = (autosRes.reason as Error)?.message ?? String(autosRes.reason)
        diagnostics.push(`${host.name} automations list FAILED: ${reason}`)
        if (!hs.error) hs.error = `automations: ${reason}`
      }
      for (const auto of lastAutos.get(host.id) ?? []) rawAutos.push({ env: host.id, envName: host.name, auto })
    })
  )

  if (complete) {
    const activeIds = new Set(listedHosts.map((h) => h.id))
    for (const id of [...lastAgents.keys()]) {
      if (id !== 'local' && !activeIds.has(id)) {
        lastAgents.delete(id)
        lastAutos.delete(id)
      }
    }
  }

  const hidden = parseHiddenProjects(settings.hiddenProjects)
  await Promise.all([
    enrichFullMessages(freshChats, hidden, run, diagnostics),
    applyBotTitles(freshChats, hidden, run, diagnostics)
  ])
  const chats = mergeChats(liveChats, hidden)
  const automations = buildAutomations(rawAutos, autoRunsByEnv, hidden)

  for (const c of chats) {
    const hs = hostStateById.get(c.env)
    if (hs) hs.chatCount++
  }
  for (const a of automations) {
    const hs = hostStateById.get(a.env)
    if (hs) hs.autoCount++
  }

  if (readEvents.length) diagnostics.push('recent read problems:', ...readEvents.map((e) => `  ${e}`))

  return {
    hosts: listedHosts.map((h) => hostStateById.get(h.id)!),
    chats,
    automations,
    offline,
    diagnostics
  }
}

function loadRuntimeModules() {
  const path = clientPath()
  if (!path) {
    const checked = candidateClientPaths().join(', ') || 'none'
    throw new Error(`Orca desktop runtime client not found (exe=${process.execPath}; checked: ${checked})`)
  }
  const outRoot = path.replace(/\/cli\/runtime\/client\.js$/, '')
  const load = createRequire(path)
  return { path, outRoot, load }
}

async function callPairedWithStructuredCaps(
  env: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 8000
): Promise<any> {
  const { outRoot, load } = loadRuntimeModules()
  const store = load(`${outRoot}/shared/remote-runtime/host-store/runtime-environment-store-execution.js`)
  if (!store.environmentStoreRunsInline()) store.useInlineEnvironmentStoreForCli()
  const { getDefaultUserDataPath } = load(`${outRoot}/cli/runtime/profile/metadata.js`)
  const { resolveRemoteConnection } = load(`${outRoot}/cli/runtime/pairing/runtime-remote-pairing.js`)
  const { sendRemoteRuntimeRequestOnSocket } = load(
    `${outRoot}/shared/remote-runtime/requests/remote-runtime-request-socket.js`
  )
  const connection = await resolveRemoteConnection(getDefaultUserDataPath(), null, env)
  if (!connection) throw new Error(`No paired connection for ${env}`)
  return await sendRemoteRuntimeRequestOnSocket(
    connection,
    method,
    params,
    timeoutMs,
    undefined,
    undefined,
    undefined,
    STRUCTURED_CAPS
  )
}

/** Selects the chat's tab, in its own project, in this desktop's window. */
export async function openChat(env: string, sessionId: string, worktreeId: string): Promise<ActionResult> {
  if (!worktreeId) return { ok: false, detail: 'Missing worktreeId for this chat' }
  const { path, load } = loadRuntimeModules()
  const { RuntimeClient } = load(path)
  const desktop = new RuntimeClient(undefined, 12000, null, null)
  const selector = worktreeSelector(worktreeId)

  if (env === 'local') {
    await desktop.call('agentSession.reveal', { sessionId }).catch(() => null)
    const nav = await desktop.call('terminal.reveal', {
      executionHostId: 'local',
      worktreeId,
      tabId: `agent-session:${sessionId}`
    })
    // Also activate the exact chat tab on the local workspace when another tab was active.
    await desktop
      .call('session.tabs.activate', {
        worktree: selector,
        tabId: `agent-session:${sessionId}`,
        notifyClients: true
      })
      .catch(() => null)
    return nav?.result?.reveal?.navigated === true
      ? { ok: true, detail: '' }
      : { ok: false, detail: `Desktop did not navigate to local chat (${worktreeId})` }
  }

  // Step 1: Switch the local desktop window to the paired project.
  const nav = await desktop.call('terminal.reveal', {
    executionHostId: `runtime:${encodeURIComponent(env)}`,
    worktreeId,
    tabId: `agent-session:${sessionId}`
  })
  const switchedProject = nav?.result?.reveal?.navigated === true

  // Step 2: Activate the exact chat tab on the paired host with `navigation: 'clients'`.
  let tabDetail = ''
  try {
    const activateParams = {
      worktree: selector,
      tabId: `agent-session:${sessionId}`,
      notifyClients: true,
      navigation: 'clients'
    }
    let act = await callPairedWithStructuredCaps(env, 'session.tabs.activate', activateParams, 8000)
    if (!act?.ok) {
      await callPairedWithStructuredCaps(env, 'agentSession.reveal', { sessionId, navigation: 'caller' }, 6000).catch(
        () => null
      )
      act = await callPairedWithStructuredCaps(env, 'session.tabs.activate', activateParams, 8000)
    }
    if (!act?.ok) tabDetail = act?.error?.message ?? 'tab activate failed'
  } catch (e) {
    tabDetail = (e as Error)?.message ?? String(e)
  }

  if (switchedProject && !tabDetail) return { ok: true, detail: '' }
  if (switchedProject && tabDetail) return { ok: false, detail: `Project opened, tab switch warning: ${tabDetail}` }
  return {
    ok: false,
    detail: `Desktop did not navigate (host=runtime:${env})${tabDetail ? `; ${tabDetail}` : ''}`
  }
}

type WindowRow = {
  kind?: string
  focused?: boolean
  view?: { activeWorkspace?: { hostId?: string; workspaceKey?: string } | null }
}
type TabsFrame = {
  activeTabId?: string | null
  tabs?: Array<{ type?: string; id?: string; sessionId?: string; isActive?: boolean }>
}

/** Workspace shown in the focused window, else in the main window. */
export function pickActiveWorkspace(windows: WindowRow[]): { env: string; worktreeId: string } | null {
  const row = windows.find((w) => w.focused) ?? windows.find((w) => w.kind === 'main') ?? windows[0]
  const active = row?.view?.activeWorkspace
  if (!active?.workspaceKey) return null
  const host = active.hostId ?? 'local'
  const env = host.startsWith('runtime:') ? decodeURIComponent(host.slice('runtime:'.length)) : host
  return { env, worktreeId: active.workspaceKey.replace(/^worktree:/, '') }
}

/** Session ID of the chat tab in front, or null when a terminal, file or browser tab is. */
export function pickActiveSession(frame: TabsFrame | null | undefined): string | null {
  const tabs = frame?.tabs ?? []
  const front = tabs.find((t) => t.id === frame?.activeTabId) ?? tabs.find((t) => t.isActive)
  if (front) return front.type === 'agent-session' ? (front.sessionId ?? null) : null
  const id = frame?.activeTabId ?? ''
  return id.startsWith('agent-session:') ? id.slice('agent-session:'.length) : null
}

/** Finds the chat the user is looking at in this desktop's window. Read-only. */
export async function findActiveChat(): Promise<ActiveChat> {
  const { path, load } = loadRuntimeModules()
  const { RuntimeClient } = load(path)
  const desktop = new RuntimeClient(undefined, 5000, null, null)
  const listed = await desktop.call('window.list')
  const workspace = pickActiveWorkspace(listed?.result?.windows ?? [])
  if (!workspace) return { key: null, detail: 'no workspace in front' }

  const { env, worktreeId } = workspace
  const params = { worktree: worktreeSelector(worktreeId) }
  const reply =
    env === 'local'
      ? await desktop.call('session.tabs.list', params)
      : await callPairedWithStructuredCaps(env, 'session.tabs.list', params, 5000)
  if (reply?.ok === false) throw new Error(reply.error?.message ?? 'tab list refused')
  const sessionId = pickActiveSession(reply?.result)
  return sessionId
    ? { key: `${env}:${sessionId}`, detail: 'chat tab in front' }
    : { key: null, detail: 'front tab is not a chat' }
}

/** Opens the workspace/pane of an automation's latest run. */
export async function openAutomationRun(
  env: string,
  worktreeId: string,
  paneKey?: string | null,
  sessionId?: string | null
): Promise<ActionResult> {
  if (!worktreeId) return { ok: false, detail: 'No workspace recorded for this automation run' }
  const { path, load } = loadRuntimeModules()
  const { RuntimeClient } = load(path)
  const desktop = new RuntimeClient(undefined, 12000, null, null)

  let tabId = sessionId ? `agent-session:${sessionId}` : 'terminal'
  let leafId: string | undefined
  if (paneKey && paneKey.includes(':')) {
    const idx = paneKey.indexOf(':')
    tabId = paneKey.slice(0, idx)
    leafId = paneKey.slice(idx + 1)
  }

  const executionHostId = env === 'local' ? 'local' : `runtime:${encodeURIComponent(env)}`
  const nav = await desktop.call('terminal.reveal', {
    executionHostId,
    worktreeId,
    tabId,
    ...(leafId && leafId.length <= 128 ? { leafId } : {})
  })
  return nav?.result?.reveal?.navigated === true
    ? { ok: true, detail: '' }
    : { ok: false, detail: 'Could not open automation run workspace' }
}

export type CloseTabFn = (env: string, sessionId: string, worktreeId: string) => Promise<ActionResult>

/** Closes a chat tab immediately without sending any prompt to the agent. */
export async function closeTabImmediate(
  env: string,
  sessionId: string,
  worktreeId: string
): Promise<ActionResult> {
  if (!worktreeId) return { ok: false, detail: 'Missing worktreeId for this chat.' }
  const selector = worktreeSelector(worktreeId)
  if (env === 'local') {
    const { path, load } = loadRuntimeModules()
    const { RuntimeClient } = load(path)
    const desktop = new RuntimeClient(undefined, 10000, null, null)
    const closed = await desktop.call('session.tabs.close', {
      worktree: selector,
      tabId: `agent-session:${sessionId}`,
      reason: 'user'
    })
    return closed?.result?.refused === true
      ? { ok: false, detail: 'Orca refused to close the local tab.' }
      : { ok: true, detail: '' }
  }

  const closed = await callPairedWithStructuredCaps(
    env,
    'session.tabs.close',
    {
      worktree: selector,
      tabId: `agent-session:${sessionId}`,
      reason: 'user'
    },
    10000
  )
  if (!closed?.ok || closed?.result?.refused === true) {
    const reason = closed?.error?.message ?? 'tab close refused'
    return { ok: false, detail: `Tab stayed open (${reason}).` }
  }
  return { ok: true, detail: '' }
}

/** Sends a wrap-up prompt, waits for the turn to complete cleanly, then closes the tab. */
export async function wrapUpAndCloseChat(
  env: string,
  sessionId: string,
  worktreeId: string,
  prompt: string,
  onStage?: (stage: 'sending' | 'waiting' | 'closing') => void,
  run: Run = runCli,
  closeTab: CloseTabFn = closeTabImmediate
): Promise<ActionResult> {
  onStage?.('sending')
  const sendRes = await run(['agent', 'send', sessionId, prompt, ...envArgs(env)], 30000)
  const requestId: string | undefined = sendRes?.receipt?.requestId ?? sendRes?.requestId
  if (!requestId) {
    return { ok: false, detail: 'Message sent but Orca returned no requestId; tab left open for safety.' }
  }

  onStage?.('waiting')
  const waitRes = await run(['agent', 'wait', requestId, '--timeout', '300', ...envArgs(env)], 315000)
  const status = waitRes?.status
  const outcome = waitRes?.outcome
  if (status !== 'done' || outcome !== 'success') {
    return {
      ok: false,
      detail: `Turn did not finish cleanly (${status ?? 'unknown'}/${outcome ?? 'unknown'}); tab kept open.`
    }
  }

  onStage?.('closing')
  const closed = await closeTab(env, sessionId, worktreeId)
  if (!closed.ok) {
    return { ok: false, detail: `Wrap-up finished, but ${closed.detail}` }
  }
  return { ok: true, detail: '' }
}
