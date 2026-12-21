// One-click self update. Compares the installed version with the published manifest, then runs Orca's own
// `plugin update`. Never passes --approve: an update that asks for new access is left for the user to approve.
import { runCli, type Run } from './paired'
import type { ActionResult, UpdateInfo } from './protocol'

const PLUGIN_KEY = 'ahmedalnahhass-commits.chat-deck'
const MANIFEST_URL = 'https://raw.githubusercontent.com/ahmedalnahhass-commits/chat-deck/main/orca-plugin.json'

type PluginRow = { pluginKey?: string; version?: string; isDev?: boolean }

export function isNewer(latest: string, current: string): boolean {
  const parse = (v: string): number[] | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const a = parse(latest)
  const b = parse(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!
  }
  return false
}

async function fetchLatestVersion(): Promise<string> {
  const res = await fetch(MANIFEST_URL, { signal: AbortSignal.timeout(10000), cache: 'no-store' })
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  const version = ((await res.json()) as { version?: unknown }).version
  if (typeof version !== 'string') throw new Error('published manifest has no version')
  return version
}

export async function checkUpdate(
  run: Run = runCli,
  latestVersion: () => Promise<string> = fetchLatestVersion
): Promise<UpdateInfo> {
  try {
    const listed = await run(['plugin', 'list'])
    const rows: PluginRow[] = Array.isArray(listed) ? listed : (listed?.plugins ?? [])
    const mine = rows.find((r) => r.pluginKey === PLUGIN_KEY)
    if (!mine?.version || mine.isDev) return { latest: null, detail: 'not a Git install, skipped' }
    const latest = await latestVersion()
    return isNewer(latest, mine.version)
      ? { latest, detail: `${mine.version} -> ${latest}` }
      : { latest: null, detail: `${mine.version} is current` }
  } catch (e) {
    return { latest: null, detail: `FAILED: ${(e as Error)?.message ?? e}` }
  }
}

export async function runUpdate(run: Run = runCli): Promise<ActionResult> {
  try {
    const res = await run(['plugin', 'update', PLUGIN_KEY], 120000)
    return res?.status === 'up-to-date'
      ? { ok: false, detail: 'Orca found nothing newer yet. Try again in a few minutes.' }
      : { ok: true, detail: '' }
  } catch (e) {
    const reason = String((e as Error)?.message ?? e).slice(0, 200)
    return { ok: false, detail: `${reason} You can also run: orca plugin update ${PLUGIN_KEY}` }
  }
}
