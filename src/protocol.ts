// Shared contract between the Chat Deck panel and its worker.
export type ChatBucket = 'waiting' | 'followup' | 'working' | 'done'

export type DeckChat = {
  key: string
  env: string
  envName: string
  sessionId: string | null
  worktreeId: string
  title: string
  repo: string
  bucket: ChatBucket
  summary: string
  urgent: boolean
  due: string | null
  state: string
  updatedAt: number | null
  source: 'bot' | 'live'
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
  hiddenProjects: string
  statusFilePath: string
  includeLocal: boolean
  closePrompt: string
  cancelPrompt: string
  autoRefreshSeconds: number
  motion: boolean
}

export type ClosingJob = {
  key: string
  mode: 'close' | 'cancel'
  title: string
  stage: 'sending' | 'waiting' | 'closing'
}

export type DeckSnapshot = {
  chats: DeckChat[]
  automations: DeckAutomation[]
  botSynced: boolean
  botGeneratedAt: string | null
  closingJobs: ClosingJob[]
  autoRefreshSeconds: number
  motion: boolean
  diagnostics: string[]
}

export type ActionResult = { ok: boolean; detail: string }

/** Chat tab currently shown in the desktop window; `key` matches `DeckChat.key`, null when no chat is shown. */
export type ActiveChat = { key: string | null; detail: string }

/** Chat key -> the chat's `updatedAt` when the user marked it. */
export type Marks = { done: Record<string, number>; later: Record<string, number> }

/** `latest` is set only when a newer version can be installed. */
export type UpdateInfo = { latest: string | null; detail: string }

export type JobUpdateEvent = {
  key: string
  mode: 'close' | 'cancel'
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
      input: { key: string; env: string; sessionId: string; worktreeId: string; title: string; mode: 'close' | 'cancel' }
      output: ActionResult
    }
  }

  interface PluginPanelEvents {
    'deck.jobUpdate': JobUpdateEvent
  }
}
