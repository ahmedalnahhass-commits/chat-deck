// Language-neutral + clean English live classification for open Orca chats and scheduled automations.
// Core rule: an open chat is NEVER guessed as Done by age, silence, or prose phrases.
// Done is reserved strictly for chats explicitly marked Done by the user.
import type { AutomationStatus, ChatBucket, DeckAutomation, DeckChat } from './protocol'

export type RawAgent = {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  worktreeId?: string
  workspace?: string
  repo?: string
  hostId?: string
  paneKey?: string
  title?: string
  lastAssistantMessage?: string
  updatedAt?: number
  isBot?: boolean
  /** Who sent the last meaningful message, when read from the session transcript. */
  lastRole?: 'assistant' | 'user'
  /** The question card the chat is showing right now, when it has one. */
  question?: string
}

export type RawAutomation = {
  id?: string
  name?: string
  enabled?: boolean
  lastRunAt?: number | null
  nextRunAt?: number | null
  lastRunStatus?: string | null
  prompt?: string
}

// Generic polite closers stripped before checking whether the assistant is genuinely waiting on a decision.
const GENERIC_CLOSERS = [
  /let me know if you (need|have|want)\b[^.!?\n]*[.!?]?/gi,
  /feel free to (ask|reach out|let me know)\b[^.!?\n]*[.!?]?/gi,
  /happy to help\b[^.!?\n]*[.!?]?/gi,
  /anything else (i can|you(?:'d| would) like me to) help with[?؟？]?/gi
]

// Question punctuation (Latin, Arabic, CJK) and clean English decision requests.
const QUESTION_PUNCT = /[?؟？]/

const WAITING_PHRASES = [
  /\b(please confirm|waiting for your|would you like me to|should i|which option|please choose|let me know which|need your approval|needs your approval|awaiting your)\b/i
]

const URGENT_SIGNALS = [/\b(urgent|deadline|expires|expiring|asap)\b/i]

const AUTO_ISSUE_SIGNALS = [/\b(timeout|timed out|503|502|500|error|failed|exception|crash|crashed|refused)\b/i]

const AUTO_FIXED_SIGNALS = [/\b(auto[- ]?fix(?:ed)?|retried and succeeded|recovered|self[- ]?healed)\b/i]

export function cleanSnippet(text: string | undefined | null, maxLen = 140): string {
  if (!text) return ''
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+|file:\/\/\/\S+/g, '')
    .replace(/[*_`#>~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= maxLen) return plain
  return `${plain.slice(0, maxLen - 1).trimEnd()}…`
}

function hasWaitingSignal(text: string): boolean {
  return QUESTION_PUNCT.test(text) || WAITING_PHRASES.some((re) => re.test(text))
}

/** For longer messages, pull the last non-empty question/decision paragraph so the card shows the real ask. */
function extractBestSnippet(msg: string, isWaiting: boolean): string {
  if (!msg) return ''
  if (isWaiting && msg.length > 160) {
    const lines = msg
      .split(/\n+/)
      .map((l) => cleanSnippet(l, 150))
      .filter((l) => l.length > 8)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (hasWaitingSignal(lines[i]!)) {
        return lines[i]!
      }
    }
    const tail = lines[lines.length - 1]
    if (tail) return tail
  }
  return cleanSnippet(msg, 145)
}

/** A chat with activity this recent is one the user is most likely still in the middle of. */
export const ACTIVE_CHAT_MS = 60 * 60 * 1000

const recentlyActive = (agent: RawAgent, now: number): boolean =>
  typeof agent.updatedAt === 'number' && now - agent.updatedAt < ACTIVE_CHAT_MS

/** Orca's own word that the agent stopped for a person: a question card or an approval. */
export const needsPerson = (agent: RawAgent): boolean => agent.state === 'waiting' || agent.state === 'blocked'

/** Strip code blocks, inline code, and URLs before phrase/question checks so `?` in links or code never triggers Waiting. */
function stripNoise(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+|file:\/\/\/\S+/g, ' ')
}

/**
 * Only inspects the tail of a long message for bare `?` so rhetorical headings earlier in a long report
 * do not falsely pull a completed reply into Waiting.
 */
function meaningfulTail(text: string): string {
  const paras = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (paras.length <= 2) return text
  return paras.slice(-2).join('\n')
}

export function classifyLiveChat(agent: RawAgent): { bucket: ChatBucket; urgent: boolean; summary: string } {
  const msg = (agent.lastAssistantMessage ?? '').trim()
  const cleanForSignals = stripNoise(msg)
  const urgent = URGENT_SIGNALS.some((re) => re.test(cleanForSignals))

  if (agent.state === 'working' || agent.state === 'running') {
    return { bucket: 'working', urgent, summary: cleanSnippet(msg, 145) }
  }

  if (needsPerson(agent)) {
    return { bucket: 'waiting', urgent, summary: cleanSnippet(agent.question || msg, 160) }
  }

  // The user sent a newer message and the assistant has not replied yet (stopped/interrupted turn).
  if (agent.lastRole === 'user') {
    return { bucket: 'followup', urgent: false, summary: cleanSnippet(msg, 145) }
  }

  // Strip generic polite closers so they do not trigger false Waiting flags.
  let meaningful = cleanForSignals
  for (const re of GENERIC_CLOSERS) {
    meaningful = meaningful.replace(re, '')
  }

  const tail = meaningfulTail(meaningful).trim()
  if (tail && hasWaitingSignal(tail)) {
    return { bucket: 'waiting', urgent, summary: extractBestSnippet(meaningful, true) }
  }

  // Open chats are never guessed as Done; they stay visible in Follow-up until marked Done or closed.
  return { bucket: 'followup', urgent, summary: cleanSnippet(msg, 145) }
}

export function parseHiddenList(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

export const parseHiddenProjects = parseHiddenList

export function isHiddenName(name: string | undefined | null, hidden: readonly string[]): boolean {
  if (!hidden.length || !name) return false
  const norm = name.trim().toLowerCase()
  return hidden.some((h) => norm === h || norm.includes(h))
}

export const isHiddenProject = isHiddenName

/** Chats outside a repo, such as a bot's own chat, go by their workspace name. */
export const projectOf = (agent: RawAgent): string | undefined => agent.repo || agent.workspace

export function mergeChats(
  liveChats: Array<{ env: string; envName: string; agent: RawAgent }>,
  hiddenProjects: readonly string[],
  now: number = Date.now()
): DeckChat[] {
  const rows: DeckChat[] = []

  for (const { env, envName, agent } of liveChats) {
    if (!agent.orcaSessionId) continue
    if (isHiddenProject(projectOf(agent), hiddenProjects)) continue

    const live = classifyLiveChat(agent)
    // A reply without a question does not mean the user left: the chat moves to Follow-up only after it goes quiet.
    const bucket: ChatBucket =
      live.bucket === 'followup' && agent.lastRole !== 'user' && recentlyActive(agent, now) ? 'waiting' : live.bucket

    rows.push({
      key: `${env}:${agent.orcaSessionId}`,
      env,
      envName,
      sessionId: agent.orcaSessionId,
      worktreeId: agent.worktreeId ?? '',
      worktree: agent.repo ? (agent.workspace ?? '').trim() : '',
      title: (agent.title || 'Untitled chat').trim(),
      repo: (projectOf(agent) || 'Workspace').trim(),
      bucket,
      summary: live.summary,
      urgent: live.urgent,
      due: null,
      state: agent.state ?? 'done',
      updatedAt: typeof agent.updatedAt === 'number' ? agent.updatedAt : null,
      hasTab: true,
      isBot: Boolean(agent.isBot)
    })
  }

  const bucketOrder: Record<ChatBucket, number> = { waiting: 0, followup: 1, working: 2, done: 3 }
  rows.sort((a, b) => {
    if (bucketOrder[a.bucket] !== bucketOrder[b.bucket]) {
      return bucketOrder[a.bucket] - bucketOrder[b.bucket]
    }
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })

  return rows
}

function matchLatestRun(autoName: string, runs: RawAgent[]): RawAgent | null {
  const needle = autoName.trim().toLowerCase()
  if (!needle) return null
  const matching = runs.filter((r) => {
    const title = (r.title ?? '').toLowerCase()
    return title.startsWith(needle) || title.includes(needle)
  })
  if (!matching.length) return null
  matching.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return matching[0] ?? null
}

export function buildAutomations(
  rawAutos: Array<{ env: string; envName: string; auto: RawAutomation }>,
  autoRunsByEnv: Map<string, RawAgent[]>,
  hiddenProjects: readonly string[]
): DeckAutomation[] {
  const rows: DeckAutomation[] = []
  for (const { env, envName, auto } of rawAutos) {
    const name = (auto.name || 'Scheduled task').trim()
    const id = auto.id || name
    const runs = autoRunsByEnv.get(env) ?? []
    const latestRun = matchLatestRun(name, runs)
    const repo = (latestRun?.repo || envName).trim()
    if (isHiddenProject(repo, hiddenProjects)) continue

    const lastRunAt =
      typeof auto.lastRunAt === 'number'
        ? auto.lastRunAt
        : typeof latestRun?.updatedAt === 'number'
          ? latestRun.updatedAt
          : null
    const nextRunAt = typeof auto.nextRunAt === 'number' ? auto.nextRunAt : null

    const runMsg = latestRun?.lastAssistantMessage ?? ''
    const runStatus = (auto.lastRunStatus ?? '').toLowerCase()
    let status: AutomationStatus = 'scheduled'
    if (lastRunAt === null) {
      status = 'scheduled'
    } else if (
      runStatus === 'failed' ||
      runStatus === 'error' ||
      AUTO_ISSUE_SIGNALS.some((re) => re.test(runMsg))
    ) {
      status = AUTO_FIXED_SIGNALS.some((re) => re.test(runMsg)) ? 'fixed' : 'issue'
    } else {
      status = 'ok'
    }

    const summary = runMsg
      ? cleanSnippet(runMsg, 150)
      : lastRunAt
        ? 'Completed last scheduled run.'
        : 'Waiting for next scheduled run.'

    rows.push({
      key: `${env}:${id}`,
      env,
      envName,
      id,
      name,
      repo,
      enabled: auto.enabled !== false,
      status,
      summary,
      lastRunAt,
      nextRunAt,
      runWorktreeId: latestRun?.worktreeId ?? null,
      runPaneKey: latestRun?.paneKey ?? null,
      runSessionId: latestRun?.orcaSessionId ?? null
    })
  }

  const order: Record<AutomationStatus, number> = { issue: 0, fixed: 1, ok: 2, scheduled: 3 }
  rows.sort((a, b) => {
    if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status]
    return (b.lastRunAt ?? 0) - (a.lastRunAt ?? 0)
  })
  return rows
}
