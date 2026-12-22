// Keeps the user's Done / Later / Waiting marks outside Orca's plugin storage, which Orca deletes when the plugin is removed.
// A copy goes next to the bot status file (when set) so a follow-up bot can respect the marks. Holds chat IDs only.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Marks } from './protocol'

export function backupPath(home: string = homedir()): string {
  return join(home, '.chat-deck', 'marks.json')
}

function toMap(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(
    Object.entries(value).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))
  )
}

/** Null when nothing was saved yet or the file cannot be read. */
export async function loadMarks(path: string = backupPath()): Promise<Marks | null> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as { done?: unknown; later?: unknown; waiting?: unknown }
    return { done: toMap(raw.done), later: toMap(raw.later), waiting: toMap(raw.waiting) }
  } catch {
    return null
  }
}

async function writeAtomic(path: string, body: string): Promise<void> {
  await writeFile(`${path}.tmp`, body, 'utf8')
  await rename(`${path}.tmp`, path)
}

let queue: Promise<void> = Promise.resolve()

/** Writes run one after another, so quick presses never leave an older state on disk. */
export function saveMarks(marks: Marks, statusFilePath: string, path: string = backupPath()): Promise<void> {
  const body = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), ...marks }, null, 2)
  const next = queue.then(async () => {
    await mkdir(dirname(path), { recursive: true })
    await writeAtomic(path, body)
    const shared = statusFilePath.trim() ? dirname(statusFilePath.trim()) : ''
    if (shared && existsSync(shared)) await writeAtomic(join(shared, 'chat-deck-marks.json'), body)
  })
  queue = next.catch(() => undefined)
  return next
}
