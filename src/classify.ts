// Multilingual (English + Arabic) live classification + optional Bot status.json merger.
// Core rule: an open chat is NEVER guessed as Done by age or silence.
// Done is reserved strictly for chats that completed a handoff/close or were explicitly marked Done by the user.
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

export type BotStatusFile = {
  generatedAt?: string
  conversations?: Array<{
    orcaSessionId?: string | null
    title?: string
    repo?: string
    bucket?: string
    ask?: string | null
    due?: string | null
    since?: string | null
    /** The chat's `updatedAt` this row was written from. */
    updatedAt?: number | null
  }>
  projects?: Array<{
    name?: string
    where?: string
    next?: string
  }>
  automations?: Array<{
    id?: string
    name?: string
    repo?: string
    status?: string
    summary?: string
  }>
}

const GENERIC_CLOSERS = [
  /إذا بدك قل[ّ]?ي/i,
  /خبرني إذا احتجت/i,
  /إذا احتجت شي/i,
  /جاهز[,،]?\s*(ب?شو\s*(حابب|بدك)\s*نبل[ّ]?ش|كيف\s*بقدر\s*ساعدك)?[?؟]?/i,
  /let me know if you need/i,
  /feel free to ask/i,
  /happy to help/i
]

// Explicit handoff / ready-to-close confirmation phrases.
const HANDOFF_DONE_SIGNALS = [
  /انحفظ الهاندوف/,
  /فيك تسك[ّ]?ر/,
  /جاهز[ةه]?\s+للتسكير/,
  /\b(handoff saved|ready to close|safe to close)\b/i
]

const WAITING_SIGNALS = [
  /[?؟]/,
  /(?<![\u0600-\u06FF])انشر(?![\u0600-\u06FF])/,
  /(?<![\u0600-\u06FF])(اكتب|قل[ّ]?ي|جاوب)\s*[*«"]/,
  /موافقتك/,
  /قرارك/,
  /ناطر[ةه]?\s*(كلمة|جواب|رد|موافق)/,
  /بانتظار\s*(ردك|موافقتك|قرارك|تأكيدك|كلمة|إشارت)/,
  /الضوء الأخضر/,
  /(?<![\u0600-\u06FF])رد\s*(بـ|ب\s*)?[\u0600-\u06FF*«"]/,
  /(?<![\u0600-\u06FF])شو\s*(رأيك|حابب|هو|التفسير)/,
  /(?<![\u0600-\u06FF])هل\s+/,
  /(?<![\u0600-\u06FF])تأكيدك(?![\u0600-\u06FF])/,
  /(?<![\u0600-\u06FF])جر[ّ]?ب(ها|و|يها|هم)?(?![\u0600-\u06FF])/,
  /(?<![\u0600-\u06FF])شوف(ها|و|هم)(?![\u0600-\u06FF])/,
  /(?<![\u0600-\u06FF])ابعتلي(?![\u0600-\u06FF])/,
  /(?<![\u0600-\u06FF])اختار(?![\u0600-\u06FF])/,
  /\b(approve|approval|confirm|publish|waiting for your|please choose|should i|would you like me to|let me know which|please test|take a look)\b/i
]

const URGENT_SIGNALS = [
  /بكرا|غد[اً]|اليوم|مستعجل|قبل الخميس|قبل آخر السنة|آخر موعد/,
  /\b(urgent|tomorrow|today|deadline|expires|expiring|asap)\b/i
]

const AUTO_ISSUE_SIGNALS = [
  /خطأ|فشل|تعطّل|ما اشتغل|مشكلة|timeout|503|502|500|error|failed|exception|crash|refused/i
]

const AUTO_FIXED_SIGNALS = [
  /اتصل[ّ]?ح|أعاد[ت]?\s*تشغيل|أعدت\s*تشغيل|auto[- ]?fix|retried and succeeded|recovered/i
]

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

/** For longer messages, pull the last non-empty question/action paragraph so the card shows the real ask. */
function extractBestSnippet(msg: string, isWaiting: boolean): string {
  if (!msg) return ''
  if (isWaiting && msg.length > 160) {
    const lines = msg
      .split(/\n+/)
      .map((l) => cleanSnippet(l, 150))
      .filter((l) => l.length > 8)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (WAITING_SIGNALS.some((re) => re.test(lines[i]!))) {
        return lines[i]!
      }
    }
    const tail = lines[lines.length - 1]
    if (tail) return tail
  }
  return cleanSnippet(msg, 145)
}

/** The chat has a newer message than the one its bot row was written from. Files without `updatedAt` count as current. */
export const botRowStale = (row: { updatedAt?: number | null } | undefined, agent: RawAgent): boolean =>
  typeof row?.updatedAt === 'number' && typeof agent.updatedAt === 'number' && row.updatedAt < agent.updatedAt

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

  // Waiting checks run before Done so a message asking a question while mentioning closing another tab is never treated as Done.
  if (meaningful.trim() && WAITING_SIGNALS.some((re) => re.test(meaningful))) {
    return { bucket: 'waiting', urgent, summary: extractBestSnippet(meaningful, true) }
  }

  // Only explicit handoff-saved / ready-to-close chats are auto-classified as Done.
  if (HANDOFF_DONE_SIGNALS.some((re) => re.test(cleanForSignals))) {
    return { bucket: 'done', urgent: false, summary: cleanSnippet(msg, 145) }
  }

  // Every other open chat stays visible in Follow-up until the user marks it Done, Closes, or Cancels it.
  return { bucket: 'followup', urgent, summary: cleanSnippet(msg, 145) }
}

export function parseHiddenProjects(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

export function isHiddenProject(repo: string | undefined | null, hidden: readonly string[]): boolean {
  if (!hidden.length || !repo) return false
  const norm = repo.trim().toLowerCase()
  return hidden.some((h) => norm === h || norm.includes(h))
}

function normalizeBucket(value: string | undefined): ChatBucket | null {
  if (value === 'waiting' || value === 'followup' || value === 'working' || value === 'done') {
    return value
  }
  return null
}

function normalizeAutoStatus(value: string | undefined): AutomationStatus | null {
  if (value === 'issue' || value === 'fixed' || value === 'ok' || value === 'scheduled') {
    return value
  }
  return null
}

/** Chats outside a repo, such as a bot's own chat, go by their workspace name. */
export const projectOf = (agent: RawAgent): string | undefined => agent.repo || agent.workspace

export function mergeChats(
  liveChats: Array<{ env: string; envName: string; agent: RawAgent }>,
  bot: BotStatusFile | null,
  hiddenProjects: readonly string[],
  now: number = Date.now()
): DeckChat[] {
  const botBySession = new Map<string, NonNullable<BotStatusFile['conversations']>[number]>()
  const memoryOnly: NonNullable<BotStatusFile['conversations']> = []

  for (const item of bot?.conversations ?? []) {
    if (item.bucket === 'auto') continue
    if (isHiddenProject(item.repo, hiddenProjects)) continue
    if (item.orcaSessionId) {
      botBySession.set(item.orcaSessionId, item)
    } else {
      memoryOnly.push(item)
    }
  }

  const rows: DeckChat[] = []

  for (const { env, envName, agent } of liveChats) {
    if (!agent.orcaSessionId) continue
    if (isHiddenProject(projectOf(agent), hiddenProjects)) continue

    const live = classifyLiveChat(agent)
    const botRow = botBySession.get(agent.orcaSessionId)
    const botBucket = normalizeBucket(botRow?.bucket)
    const isWorkingLive = agent.state === 'working' || agent.state === 'running'

    // An active turn, open question, or newer message beats the bot file, which was written from an older message.
    const stale = botRowStale(botRow, agent)
    const useLive = isWorkingLive || needsPerson(agent) || stale
    // When a bot status file is synced, let the bot confirm Done instead of regex-guessing Done on new or stale chats.
    const liveBucket: ChatBucket = bot && live.bucket === 'done' ? 'followup' : live.bucket
    const sorted: ChatBucket = useLive || !botBucket ? liveBucket : botBucket
    // A reply without a question does not mean the user left: the chat moves to Follow-up only after it goes quiet.
    // A saved handoff is on its way to Done, so it is not lifted while the bot file catches up.
    const bucket: ChatBucket =
      sorted === 'followup' && live.bucket !== 'done' && recentlyActive(agent, now) ? 'waiting' : sorted
    const botAsk = useLive ? '' : (botRow?.ask ?? '')
    const summary = botAsk ? cleanSnippet(botAsk, 160) : live.summary
    const due = useLive ? null : (botRow?.due ?? null)
    const urgent =
      !useLive && botRow
        ? Boolean(due && URGENT_SIGNALS.some((re) => re.test(due))) ||
          Boolean(botAsk && URGENT_SIGNALS.some((re) => re.test(botAsk)))
        : live.urgent

    rows.push({
      key: `${env}:${agent.orcaSessionId}`,
      env,
      envName,
      sessionId: agent.orcaSessionId,
      worktreeId: agent.worktreeId ?? '',
      worktree: agent.repo ? (agent.workspace ?? '').trim() : '',
      title: (agent.title || botRow?.title || 'Untitled chat').trim(),
      repo: (projectOf(agent) || botRow?.repo || 'Workspace').trim(),
      bucket,
      summary,
      urgent,
      due,
      state: agent.state ?? 'done',
      updatedAt: typeof agent.updatedAt === 'number' ? agent.updatedAt : null,
      source: !useLive && botRow ? 'bot' : 'live',
      hasTab: true,
      isBot: Boolean(agent.isBot)
    })
  }

  // Add bot-reported memory items that do not have an open chat tab yet.
  memoryOnly.forEach((item, idx) => {
    const bucket = normalizeBucket(item.bucket) ?? 'followup'
    const summary = cleanSnippet(item.ask ?? '', 160)
    const itemDue = item.due ?? null
    rows.push({
      key: `memory:${idx}:${item.repo ?? 'global'}:${item.title ?? idx}`,
      env: 'memory',
      envName: 'Memory',
      sessionId: null,
      worktreeId: '',
      worktree: '',
      title: (item.title || 'Follow-up item').trim(),
      repo: (item.repo || 'Project memory').trim(),
      bucket,
      summary,
      urgent: Boolean(itemDue && URGENT_SIGNALS.some((re) => re.test(itemDue))),
      due: itemDue,
      state: 'memory',
      updatedAt: null,
      source: 'bot',
      hasTab: false,
      isBot: false
    })
  })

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
  bot: BotStatusFile | null,
  hiddenProjects: readonly string[]
): DeckAutomation[] {
  const botById = new Map<string, NonNullable<BotStatusFile['automations']>[number]>()
  const botByName = new Map<string, NonNullable<BotStatusFile['automations']>[number]>()
  for (const item of bot?.automations ?? []) {
    if (item.id) botById.set(item.id, item)
    if (item.name) botByName.set(item.name.trim().toLowerCase(), item)
  }

  const rows: DeckAutomation[] = []
  for (const { env, envName, auto } of rawAutos) {
    const name = (auto.name || 'Scheduled task').trim()
    const id = auto.id || name
    const runs = autoRunsByEnv.get(env) ?? []
    const latestRun = matchLatestRun(name, runs)
    const botEntry = botById.get(id) ?? botByName.get(name.toLowerCase())
    const repo = (botEntry?.repo || latestRun?.repo || envName).trim()
    if (isHiddenProject(repo, hiddenProjects)) continue

    const lastRunAt =
      typeof auto.lastRunAt === 'number'
        ? auto.lastRunAt
        : typeof latestRun?.updatedAt === 'number'
          ? latestRun.updatedAt
          : null
    const nextRunAt = typeof auto.nextRunAt === 'number' ? auto.nextRunAt : null

    const runMsg = latestRun?.lastAssistantMessage ?? ''
    let status: AutomationStatus = 'scheduled'
    const botStatus = normalizeAutoStatus(botEntry?.status)
    if (botStatus) {
      status = botStatus
    } else if (lastRunAt === null) {
      status = 'scheduled'
    } else if (
      auto.lastRunStatus === 'failed' ||
      auto.lastRunStatus === 'error' ||
      AUTO_ISSUE_SIGNALS.some((re) => re.test(runMsg))
    ) {
      status = AUTO_FIXED_SIGNALS.some((re) => re.test(runMsg)) ? 'fixed' : 'issue'
    } else {
      status = 'ok'
    }

    const summary = botEntry?.summary
      ? cleanSnippet(botEntry.summary, 150)
      : runMsg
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
