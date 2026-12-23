// Chat Deck trusted-worker: scans local/paired Orca hosts, opens chats, and closes tabs (instant or wrap-up).
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { isHiddenProject, parseHiddenProjects } from './classify'
import {
  closeTabImmediate,
  findActiveChat,
  openAutomationRun,
  openChat,
  projectIcon,
  scanDeck,
  scanProjectMeta,
  wrapUpAndCloseChat
} from './paired'
import { loadMarks, saveMarks } from './marks'
import type { ClosingJob, DeckSettings, DeckSnapshot, HostScope } from './protocol'
import { checkUpdate, runUpdate } from './update'

const DEFAULT_SETTINGS: DeckSettings = {
  hostScope: 'auto',
  hiddenHosts: '',
  hiddenProjects: '',
  wrapUpPrompt:
    'Summarize what was completed and any remaining next steps in 3-5 brief bullet points so this chat can be closed.',
  autoRefreshSeconds: 5,
  motion: true
}

const text = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 320)

function parseHostScope(raw: Record<string, unknown>): HostScope {
  if (raw.hostScope === 'auto' || raw.hostScope === 'local' || raw.hostScope === 'remote') {
    return raw.hostScope
  }
  // Smooth upgrade from v1.x where `includeLocal: false` meant paired servers only.
  if (raw.includeLocal === false) return 'remote'
  return DEFAULT_SETTINGS.hostScope
}

async function readSettings(orca: OrcaWorkerApi): Promise<DeckSettings> {
  try {
    const raw = (await orca.settings.get()) as Record<string, unknown>
    return {
      hostScope: parseHostScope(raw),
      hiddenHosts: typeof raw.hiddenHosts === 'string' ? raw.hiddenHosts : DEFAULT_SETTINGS.hiddenHosts,
      hiddenProjects: typeof raw.hiddenProjects === 'string' ? raw.hiddenProjects : DEFAULT_SETTINGS.hiddenProjects,
      wrapUpPrompt:
        typeof raw.wrapUpPrompt === 'string' && raw.wrapUpPrompt.trim()
          ? raw.wrapUpPrompt
          : DEFAULT_SETTINGS.wrapUpPrompt,
      autoRefreshSeconds:
        typeof raw.autoRefreshSeconds === 'number' && Number.isFinite(raw.autoRefreshSeconds)
          ? Math.max(0, Math.min(600, Math.round(raw.autoRefreshSeconds)))
          : DEFAULT_SETTINGS.autoRefreshSeconds,
      motion: typeof raw.motion === 'boolean' ? raw.motion : DEFAULT_SETTINGS.motion
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const closingJobs = new Map<string, ClosingJob>()
  let last: DeckSnapshot | null = null

  orca.panels.handle('deck.scan', async () => {
    const settings = await readSettings(orca)
    try {
      const data = await scanDeck(settings)
      last = {
        ...data,
        closingJobs: [...closingJobs.values()],
        autoRefreshSeconds: settings.autoRefreshSeconds,
        motion: settings.motion
      }
      return last
    } catch (e) {
      const hidden = parseHiddenProjects(settings.hiddenProjects)
      return {
        // The last good scan stays on screen; projects hidden since then do not.
        hosts: last?.hosts ?? [],
        chats: (last?.chats ?? []).filter((c) => !isHiddenProject(c.repo, hidden)),
        automations: (last?.automations ?? []).filter((a) => !isHiddenProject(a.repo, hidden)),
        offline: last?.offline ?? [],
        closingJobs: [...closingJobs.values()],
        autoRefreshSeconds: settings.autoRefreshSeconds,
        motion: settings.motion,
        diagnostics: [`scan FAILED: ${text(e)}`, `platform=${process.platform}`, `exe=${process.execPath}`]
      }
    }
  })

  orca.panels.handle('deck.last', async () => last && { ...last, closingJobs: [...closingJobs.values()] })

  // A failure reaches the panel as an error, so it keeps the colors it already shows.
  orca.panels.handle('deck.projectMeta', async (input) => scanProjectMeta(await readSettings(orca), Boolean(input?.force)))
  orca.panels.handle('deck.projectIcon', async ({ key }) => projectIcon(key))

  orca.panels.handle('deck.active', async () => {
    try {
      return await findActiveChat()
    } catch (e) {
      return { key: null, detail: `FAILED: ${text(e)}` }
    }
  })

  orca.panels.handle('deck.loadMarks', () => loadMarks())
  orca.panels.handle('deck.saveMarks', async (marks) => {
    try {
      await saveMarks(marks)
      return { ok: true, detail: '' }
    } catch (e) {
      return { ok: false, detail: text(e) }
    }
  })

  orca.panels.handle('deck.checkUpdate', () => checkUpdate())
  orca.panels.handle('deck.update', () => runUpdate())

  orca.panels.handle('deck.open', async ({ env, sessionId, worktreeId }) => {
    try {
      return await openChat(env, sessionId, worktreeId)
    } catch (e) {
      return { ok: false, detail: text(e) }
    }
  })

  orca.panels.handle('deck.openRun', async ({ env, worktreeId, paneKey, sessionId }) => {
    try {
      return await openAutomationRun(env, worktreeId, paneKey, sessionId)
    } catch (e) {
      return { ok: false, detail: text(e) }
    }
  })

  orca.panels.handle('deck.closeChat', async ({ key, env, sessionId, worktreeId, title, mode }) => {
    if (closingJobs.has(key)) {
      return { ok: false, detail: 'Already closing this chat.' }
    }
    const settings = await readSettings(orca)
    const isWrapUp = mode === 'wrapup'
    const job: ClosingJob = { key, mode, title, stage: isWrapUp ? 'sending' : 'closing' }
    closingJobs.set(key, job)

    void (async () => {
      try {
        const res = isWrapUp
          ? await wrapUpAndCloseChat(env, sessionId, worktreeId, settings.wrapUpPrompt, (stage) => {
              const current = closingJobs.get(key)
              if (current) closingJobs.set(key, { ...current, stage })
            })
          : await closeTabImmediate(env, sessionId, worktreeId)
        closingJobs.delete(key)
        orca.panels.post('deck.jobUpdate', {
          key,
          mode,
          title,
          done: true,
          ok: res.ok,
          detail: res.detail
        })
      } catch (e) {
        closingJobs.delete(key)
        orca.panels.post('deck.jobUpdate', {
          key,
          mode,
          title,
          done: true,
          ok: false,
          detail: text(e)
        })
      }
    })()

    return { ok: true, detail: isWrapUp ? 'Wrapping up chat...' : 'Closing tab...' }
  })
}
