// One-click self update for Git URL installs. Catalog installs are managed natively by Orca.
// Compares the installed version with the published Git tags, then runs Orca's own `plugin update`.
// Never passes --approve: an update that asks for new access is left for the user to approve.
import { runCli, type Run } from './paired'
import type { ActionResult, UpdateInfo } from './protocol'

export const PLUGIN_KEY = 'ahmedalnahhass-commits.chat-deck'
const REFS_URL = 'https://github.com/ahmedalnahhass-commits/chat-deck.git/info/refs?service=git-upload-pack'

type PluginRow = {
  pluginKey?: string
  version?: string
  isDev?: boolean
  source?: string | { kind?: string }
  catalog?: string | null
  marketplace?: string | null
}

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

/** Highest vX.Y.Z tag in a Git ref listing, without the `v`. */
export function latestTag(refs: string): string | null {
  let best: string | null = null
  for (const m of refs.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)(?![\w.-])/g)) {
    if (best === null || isNewer(m[1]!, best)) best = m[1]!
  }
  return best
}

function isCatalogInstall(row: PluginRow): boolean {
  if (row.catalog || row.marketplace) return true
  const src = typeof row.source === 'string' ? row.source : row.source?.kind
  return Boolean(src && /catalog|marketplace/i.test(src))
}

// The live ref listing is never cached, unlike raw files, and holds the same tags `plugin update` installs from.
async function fetchLatestVersion(): Promise<string> {
  const res = await fetch(REFS_URL, { signal: AbortSignal.timeout(10000), cache: 'no-store' })
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  const version = latestTag(await res.text())
  if (!version) throw new Error('no version tag published')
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
    if (isCatalogInstall(mine)) return { latest: null, detail: `${mine.version} (managed by Orca catalog)` }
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
    const message = String((e as Error)?.message ?? e)
    // Orca keeps the running version until the user has read and approved the new access themselves.
    if (/needs approval|approval_required/i.test(message)) {
      return {
        ok: false,
        detail: `Orca needs your approval first. In a terminal on this computer run: orca plugin update ${PLUGIN_KEY} , then run the --approve command it prints.`
      }
    }
    const reason = message.slice(0, 200)
    return { ok: false, detail: `${reason} You can also run: orca plugin update ${PLUGIN_KEY}` }
  }
}
