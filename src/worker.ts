// Chat Deck trusted-worker: scans local/paired Orca hosts, opens chats, and runs safe handoff-close jobs.
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { isHiddenProject, parseHiddenProjects } from './classify'
import { closeOrCancelChat, findActiveChat, openAutomationRun, openChat, projectIcon, scanDeck, scanProjectMeta } from './paired'
import { loadMarks, saveMarks } from './marks'
import type { ClosingJob, DeckSettings, DeckSnapshot } from './protocol'
import { checkUpdate, runUpdate } from './update'

const DEFAULT_SETTINGS: DeckSettings = {
  hiddenProjects: '',
  statusFilePath: '',
  includeLocal: true,
  closePrompt:
    'Save a concise handoff summary and update project memory/docs if present (commit and push if applicable), then confirm you are ready to close.',
  cancelPrompt:
    'Stop work on this task. It has been cancelled; briefly acknowledge cancellation so this tab can be closed.',
  autoRefreshSeconds: 5,
  motion: true
}

const text = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 320)

async function readSettings(orca: OrcaWorkerApi): Promise<DeckSettings> {
  try {
    const raw = (await orca.settings.get()) as Record<string, unknown>
    return {
      hiddenProjects: typeof raw.hiddenProjects === 'string' ? raw.hiddenProjects : DEFAULT_SETTINGS.hiddenProjects,
      statusFilePath: typeof raw.statusFilePath === 'string' ? raw.statusFilePath : DEFAULT_SETTINGS.statusFilePath,
      includeLocal: typeof raw.includeLocal === 'boolean' ? raw.includeLocal : DEFAULT_SETTINGS.includeLocal,
      closePrompt:
        typeof raw.closePrompt === 'string' && raw.closePrompt.trim()
          ? raw.closePrompt
          : DEFAULT_SETTINGS.closePrompt,
      cancelPrompt:
        typeof raw.cancelPrompt === 'string' && raw.cancelPrompt.trim()
          ? raw.cancelPrompt
          : DEFAULT_SETTINGS.cancelPrompt,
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
        chats: (last?.chats ?? []).filter((c) => !isHiddenProject(c.repo, hidden)),
        automations: (last?.automations ?? []).filter((a) => !isHiddenProject(a.repo, hidden)),
        botSynced: last?.botSynced ?? false,
        botGeneratedAt: last?.botGeneratedAt ?? null,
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
      await saveMarks(marks, (await readSettings(orca)).statusFilePath)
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
    const prompt = mode === 'cancel' ? settings.cancelPrompt : settings.closePrompt

    const job: ClosingJob = { key, mode, title, stage: 'sending' }
    closingJobs.set(key, job)

    void (async () => {
      try {
        const res = await closeOrCancelChat(env, sessionId, worktreeId, prompt, (stage) => {
          const current = closingJobs.get(key)
          if (current) closingJobs.set(key, { ...current, stage })
        })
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

    return { ok: true, detail: mode === 'cancel' ? 'Cancelling chat...' : 'Saving handoff...' }
  })
}
