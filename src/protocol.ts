// Shared contract between the Chat Deck panel and its worker.
export type ChatBucket = 'waiting' | 'followup' | 'working' | 'done'

export type HostScope = 'auto' | 'local' | 'remote'

export type HostStatus = {
  id: string
  name: string
  kind: 'local' | 'remote'
  online: boolean
  lastGoodAt: number | null
  chatCount: number
  autoCount: number
  error: string | null
}

export type DeckChat = {
  key: string
  env: string
  envName: string
  sessionId: string | null
  worktreeId: string
  /** The worktree's name in Orca's sidebar, empty for chats outside a repo. */
  worktree: string
  title: string
  repo: string
  bucket: ChatBucket
  summary: string
  urgent: boolean
  due: string | null
  state: string
  updatedAt: number | null
  hasTab: boolean
  isBot: boolean
}

export type AutomationStatus = 'issue' | 'fixed' | 'ok' | 'scheduled'

export type DeckAutomation = {
  key: string
  env: string
  envName: string
  id: string
  name: string
  repo: string
  enabled: boolean
  status: AutomationStatus
  summary: string
  lastRunAt: number | null
  nextRunAt: number | null
  runWorktreeId: string | null
  runPaneKey: string | null
  runSessionId: string | null
}

export type DeckSettings = {
  hostScope: HostScope
  hiddenHosts: string
  hiddenProjects: string
  wrapUpPrompt: string
  autoRefreshSeconds: number
  motion: boolean
}

export type CloseMode = 'close' | 'wrapup'

export type ClosingJob = {
  key: string
  mode: CloseMode
  title: string
  stage: 'sending' | 'waiting' | 'closing'
}

/**
 * Orca's badge color for a project, keyed by `${env}:${normalizedName}` (with fallback to `normalizedName`).
 * `icon` only identifies the uploaded picture: Orca refuses panel answers over 1 MiB, so each picture is
 * requested on its own with `deck.projectIcon`.
 */
export type ProjectMeta = {
  color?: string
  icon?: string
}

export type ProjectMetaMap = Record<string, ProjectMeta>

/** A host the last scan could not read. `since` is its last good read, null when there was none. */
export type OfflineHost = { id: string; name: string; kind: 'local' | 'remote'; since: number | null }

export type DeckSnapshot = {
  hosts: HostStatus[]
  /** Hosts whose chats come from their last good read (or have not been read yet). */
  offline: OfflineHost[]
  chats: DeckChat[]
  automations: DeckAutomation[]
  closingJobs: ClosingJob[]
  autoRefreshSeconds: number
  motion: boolean
  diagnostics: string[]
}

export type ActionResult = { ok: boolean; detail: string }

/** Chat tab currently shown in the desktop window; `key` matches `DeckChat.key`, null when no chat is shown. */
export type ActiveChat = { key: string | null; detail: string }

/** Each map holds chat keys and the chat's `updatedAt` when the user marked it. */
export type Marks = { done: Record<string, number>; later: Record<string, number>; waiting?: Record<string, number> }

/** `latest` is set only when a newer version can be installed. */
export type UpdateInfo = { latest: string | null; detail: string }

export type JobUpdateEvent = {
  key: string
  mode: CloseMode
  title: string
  done: boolean
  ok: boolean
  detail: string
}

declare module 'orca' {
  interface PluginRequests {
    'deck.scan': { input: Record<string, never>; output: DeckSnapshot }
    /** The last scan of this worker, null before the first one. */
    'deck.last': { input: Record<string, never>; output: DeckSnapshot | null }
    'deck.projectMeta': { input: { force?: boolean }; output: ProjectMetaMap }
    /** One project's picture as a data URI, null when it has none. */
    'deck.projectIcon': { input: { key: string }; output: string | null }
    'deck.active': { input: Record<string, never>; output: ActiveChat }
    'deck.loadMarks': { input: Record<string, never>; output: Marks | null }
    'deck.saveMarks': { input: Marks; output: ActionResult }
    'deck.checkUpdate': { input: Record<string, never>; output: UpdateInfo }
    'deck.update': { input: Record<string, never>; output: ActionResult }
    'deck.open': { input: { env: string; sessionId: string; worktreeId: string }; output: ActionResult }
    'deck.openRun': {
      input: { env: string; worktreeId: string; paneKey?: string | null; sessionId?: string | null }
      output: ActionResult
    }
    'deck.closeChat': {
      input: { key: string; env: string; sessionId: string; worktreeId: string; title: string; mode: CloseMode }
      output: ActionResult
    }
  }

  interface PluginPanelEvents {
    'deck.jobUpdate': JobUpdateEvent
  }
}
