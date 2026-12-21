// Chat Deck panel: English-only UI with BiDi-safe Arabic/mixed text layout,
// 3 tabs (Status / Projects / Scheduled), All + 4 status filter pills, and Open / Done / Close / Cancel actions.
// Done section strictly holds chats that completed a handoff or were explicitly marked Done by the user.
import {
  atom,
  Badge,
  Box,
  Button,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  update,
  type PanelContext
} from 'orca'
import type { AutomationStatus, ChatBucket, DeckAutomation, DeckChat, DeckSnapshot } from './protocol'

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
type IconName = 'bell' | 'flag' | 'zap' | 'check' | 'folder' | 'calendar' | 'warning'

const BUCKET_META: Record<ChatBucket, { label: string; short: string; tone: Tone; icon: IconName }> = {
  waiting: { label: 'Waiting for you', short: 'Waiting', tone: 'warning', icon: 'bell' },
  followup: { label: 'Needs follow-up', short: 'Follow-up', tone: 'accent', icon: 'flag' },
  working: { label: 'Working now', short: 'Working', tone: 'success', icon: 'zap' },
  done: { label: 'Done', short: 'Done', tone: 'neutral', icon: 'check' }
}

const AUTO_META: Record<AutomationStatus, { label: string; tone: Tone }> = {
  issue: { label: 'Needs review', tone: 'danger' },
  fixed: { label: 'Auto-fixed', tone: 'accent' },
  ok: { label: 'Succeeded', tone: 'success' },
  scheduled: { label: 'Scheduled', tone: 'neutral' }
}

// Unicode First-Strong Isolate keeps Arabic/mixed titles and summaries cleanly ordered in an English LTR UI.
const bidi = (text: string): string => (text ? `\u2068${text}\u2069` : '')

type Banner = { tone: Tone; text: string; undo?: { key: string; from: 'done' | 'later' } }

const snapshot = atom<DeckSnapshot | null>(null)
const loading = atom(false)
const activeTab = atom<string>('status')
const bucketFilter = atom<ChatBucket | null>(null)
const searchQuery = atom<string>('')
const projectFilter = atom<string>('ALL')
const openingKey = atom<string | null>(null)
const localClosing = atom<Record<string, 'close' | 'cancel'>>({})
const pendingConfirm = atom<{ key: string; mode: 'close' | 'cancel' } | null>(null)
const banner = atom<Banner | null>(null)
const activeKey = atom<string | null>(null)
const activeDetail = atom<string>('not checked yet')
const updateVersion = atom<string | null>(null)
const updateDetail = atom<string>('not checked yet')
const updating = atom(false)
const marksDetail = atom<string>('not saved yet')

// Persisted map of user-marked Done chat key -> updatedAt timestamp when marked Done.
// Any newer activity automatically moves the chat back out of Done.
const markedDone = atom<Record<string, number>>('marked-done', {}, { persist: 'storage' })

// Persisted map of chat key -> updatedAt when the user pushed a waiting chat to Follow-up.
// Like Done, newer activity in the chat lets it return to Waiting.
const markedLater = atom<Record<string, number>>('marked-later', {}, { persist: 'storage' })

const ACTIVE_POLL_MS = 2000
const UPDATE_CHECK_MS = 30 * 60 * 1000

let activeTimer: ReturnType<typeof setTimeout> | null = null
let activeInFlight = false
let activeHoldUntil = 0
let lastUpdateCheck = 0
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let bannerTimer: ReturnType<typeof setTimeout> | null = null
let panelVisibleAtom: PanelContext['visible'] | null = null
let activeIntervalSeconds = 5
let refreshInFlight = false
let disposed = false

function isUserMarkedDone(chat: DeckChat, doneMap: Record<string, number>): boolean {
  const markedAt = doneMap[chat.key]
  if (markedAt === undefined) return false
  if (chat.state === 'working' || chat.state === 'running') return false
  if (chat.updatedAt !== null && chat.updatedAt > markedAt) return false
  return true
}

function isUserMarkedLater(chat: DeckChat, laterMap: Record<string, number>): boolean {
  const markedAt = laterMap[chat.key]
  return markedAt !== undefined && (chat.updatedAt === null || chat.updatedAt <= markedAt)
}

function effectiveBucket(
  chat: DeckChat,
  doneMap: Record<string, number>,
  laterMap: Record<string, number>
): ChatBucket {
  if (chat.state === 'working' || chat.state === 'running') return 'working'
  if (isUserMarkedDone(chat, doneMap)) return 'done'
  if (chat.bucket === 'waiting' && isUserMarkedLater(chat, laterMap)) return 'followup'
  return chat.bucket
}

function showBanner(next: Banner, autoClearMs?: number): void {
  if (bannerTimer) {
    clearTimeout(bannerTimer)
    bannerTimer = null
  }
  set(banner, next)
  if (autoClearMs && autoClearMs > 0) {
    bannerTimer = setTimeout(() => {
      if (read(banner)?.text === next.text) set(banner, null)
      bannerTimer = null
    }, autoClearMs)
  }
}

function scheduleNextRefresh(): void {
  if (refreshTimer) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }
  if (disposed || activeIntervalSeconds <= 0) return
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    if (disposed) return
    if (panelVisibleAtom && !read(panelVisibleAtom)) {
      scheduleNextRefresh()
      return
    }
    void refresh(true)
  }, activeIntervalSeconds * 1000)
}

async function refresh(silent = false): Promise<void> {
  if (refreshInFlight) return
  refreshInFlight = true
  if (!silent) set(loading, true)
  try {
    const data = await plugin.request('deck.scan', {}, { timeoutMs: 60000 })
    set(snapshot, data)
    void checkForUpdate()
    const active: Record<string, 'close' | 'cancel'> = {}
    for (const job of data.closingJobs) {
      active[job.key] = job.mode
    }
    set(localClosing, active)
    activeIntervalSeconds = data.autoRefreshSeconds
  } catch (e) {
    if (!silent) {
      showBanner({ tone: 'warning', text: `Refresh failed: ${String((e as Error)?.message ?? e)}` })
    }
  } finally {
    refreshInFlight = false
    if (!silent) set(loading, false)
    scheduleNextRefresh()
  }
}

// Light poll, separate from the full scan, so the highlighted card follows tab switches quickly.
async function pollActive(): Promise<void> {
  if (activeInFlight) return
  activeInFlight = true
  if (activeTimer) {
    clearTimeout(activeTimer)
    activeTimer = null
  }
  const startedAt = Date.now()
  try {
    if (!panelVisibleAtom || read(panelVisibleAtom)) {
      const res = await plugin.request('deck.active', {}, { timeoutMs: 15000 })
      // An answer asked for before (or just after) pressing Open may still name the previous tab.
      if (startedAt >= activeHoldUntil && read(activeKey) !== res.key) set(activeKey, res.key)
      if (read(activeDetail) !== res.detail) set(activeDetail, res.detail)
    }
  } catch (e) {
    set(activeKey, null)
    set(activeDetail, `FAILED: ${String((e as Error)?.message ?? e)}`)
  } finally {
    activeInFlight = false
    if (!disposed && activeIntervalSeconds > 0) {
      activeTimer = setTimeout(() => void pollActive(), ACTIVE_POLL_MS)
    }
  }
}

async function checkForUpdate(force = false): Promise<void> {
  if (!force && Date.now() - lastUpdateCheck < UPDATE_CHECK_MS) return
  lastUpdateCheck = Date.now()
  try {
    const info = await plugin.request('deck.checkUpdate', {}, { timeoutMs: 40000 })
    set(updateVersion, info.latest)
    set(updateDetail, info.detail)
  } catch (e) {
    set(updateDetail, `FAILED: ${String((e as Error)?.message ?? e)}`)
  }
}

async function installUpdate(): Promise<void> {
  if (read(updating)) return
  set(updating, true)
  try {
    const res = await plugin.request('deck.update', {}, { timeoutMs: 130000 })
    if (res.ok) {
      set(updateVersion, null)
      showBanner({ tone: 'success', text: 'Chat Deck updated.' }, 6000)
    } else {
      showBanner({ tone: 'warning', text: `Update did not finish: ${res.detail}` })
    }
  } catch {
    // Orca restarts the plugin while updating, which can cut this request off before it answers.
    showBanner({ tone: 'neutral', text: 'Orca restarted Chat Deck. Press Refresh to confirm the update.' })
  } finally {
    set(updating, false)
  }
}

async function openRow(chat: DeckChat): Promise<void> {
  if (!chat.hasTab || !chat.sessionId) return
  set(openingKey, chat.key)
  try {
    const res = await plugin.request(
      'deck.open',
      { env: chat.env, sessionId: chat.sessionId, worktreeId: chat.worktreeId },
      { timeoutMs: 25000 }
    )
    if (!res.ok) {
      showBanner({ tone: 'warning', text: `Could not open ${bidi(chat.title)}: ${res.detail}` })
    } else {
      activeHoldUntil = Date.now() + 1500
      set(activeKey, chat.key)
      if (read(banner)?.tone === 'warning') set(banner, null)
    }
  } catch (e) {
    showBanner({
      tone: 'warning',
      text: `Could not open ${bidi(chat.title)}: ${String((e as Error)?.message ?? e)}`
    })
  } finally {
    if (read(openingKey) === chat.key) set(openingKey, null)
  }
}

async function openAutoRun(auto: DeckAutomation): Promise<void> {
  if (!auto.runWorktreeId) return
  set(openingKey, auto.key)
  try {
    const res = await plugin.request(
      'deck.openRun',
      {
        env: auto.env,
        worktreeId: auto.runWorktreeId,
        paneKey: auto.runPaneKey,
        sessionId: auto.runSessionId
      },
      { timeoutMs: 25000 }
    )
    if (!res.ok) {
      showBanner({ tone: 'warning', text: `Could not open run: ${res.detail}` })
    } else if (read(banner)?.tone === 'warning') {
      set(banner, null)
    }
  } catch (e) {
    showBanner({ tone: 'warning', text: `Could not open run: ${String((e as Error)?.message ?? e)}` })
  } finally {
    if (read(openingKey) === auto.key) set(openingKey, null)
  }
}

async function saveMarks(): Promise<void> {
  try {
    const res = await plugin.request(
      'deck.saveMarks',
      { done: read(markedDone), later: read(markedLater) },
      { timeoutMs: 15000 }
    )
    set(marksDetail, res.ok ? 'saved' : `save FAILED: ${res.detail}`)
  } catch (e) {
    set(marksDetail, `save FAILED: ${String((e as Error)?.message ?? e)}`)
  }
}

const hasMarks = (): boolean =>
  Object.keys(read(markedDone)).length > 0 || Object.keys(read(markedLater)).length > 0

// Orca wipes plugin storage when the plugin is removed; a reinstall then starts empty and restores from the backup.
async function restoreMarks(): Promise<void> {
  if (!hasMarks()) {
    try {
      const saved = await plugin.request('deck.loadMarks', {}, { timeoutMs: 15000 })
      if (!saved) return
      if (!hasMarks()) {
        set(markedDone, saved.done)
        set(markedLater, saved.later)
        set(marksDetail, 'restored from backup')
        return
      }
    } catch (e) {
      set(marksDetail, `restore FAILED: ${String((e as Error)?.message ?? e)}`)
      return
    }
  }
  await saveMarks()
}

function markChatDone(chat: DeckChat): void {
  const stamp = chat.updatedAt ?? Date.now()
  update(markedDone, (prev) => ({ ...prev, [chat.key]: stamp }))
  void saveMarks()
  set(pendingConfirm, null)
  showBanner(
    {
      tone: 'neutral',
      text: `Moved ${bidi(chat.title)} to Done.`,
      undo: { key: chat.key, from: 'done' }
    },
    6000
  )
}

function reopenChat(key: string): void {
  update(markedDone, (prev) => {
    const next = { ...prev }
    delete next[key]
    return next
  })
  void saveMarks()
  set(banner, null)
}

function markChatLater(chat: DeckChat): void {
  const stamp = chat.updatedAt ?? Date.now()
  update(markedLater, (prev) => ({ ...prev, [chat.key]: stamp }))
  void saveMarks()
  set(pendingConfirm, null)
  showBanner(
    {
      tone: 'neutral',
      text: `Moved ${bidi(chat.title)} to Follow-up.`,
      undo: { key: chat.key, from: 'later' }
    },
    6000
  )
}

function returnToWaiting(key: string): void {
  update(markedLater, (prev) => {
    const next = { ...prev }
    delete next[key]
    return next
  })
  void saveMarks()
  set(banner, null)
}

async function startCloseOrCancel(chat: DeckChat, mode: 'close' | 'cancel'): Promise<void> {
  if (!chat.sessionId) return
  set(pendingConfirm, null)
  update(localClosing, (prev) => ({ ...prev, [chat.key]: mode }))
  try {
    const res = await plugin.request(
      'deck.closeChat',
      {
        key: chat.key,
        env: chat.env,
        sessionId: chat.sessionId,
        worktreeId: chat.worktreeId,
        title: chat.title,
        mode
      },
      { timeoutMs: 25000 }
    )
    if (res.ok) {
      showBanner({
        tone: 'accent',
        text:
          mode === 'close'
            ? `Running save-and-handoff on ${bidi(chat.title)}. Tab will close once saved.`
            : `Cancelling ${bidi(chat.title)} and closing its tab...`
      })
    } else {
      update(localClosing, (prev) => {
        const next = { ...prev }
        delete next[chat.key]
        return next
      })
      showBanner({ tone: 'warning', text: res.detail })
    }
  } catch (e) {
    update(localClosing, (prev) => {
      const next = { ...prev }
      delete next[chat.key]
      return next
    })
    showBanner({ tone: 'warning', text: String((e as Error)?.message ?? e) })
  }
}

export function setup(ctx: PanelContext): () => void {
  disposed = false
  panelVisibleAtom = ctx.visible
  const sub = plugin.on('deck.jobUpdate', (ev) => {
    update(localClosing, (prev) => {
      const next = { ...prev }
      delete next[ev.key]
      return next
    })
    showBanner(
      {
        tone: ev.ok ? 'success' : 'warning',
        text: ev.ok
          ? ev.mode === 'close'
            ? `Handoff saved & closed ${bidi(ev.title)}.`
            : `Cancelled & closed ${bidi(ev.title)}.`
          : `${bidi(ev.title)}: ${ev.detail}`
      },
      ev.ok ? 5000 : undefined
    )
    void refresh(true)
  })
  ctx.subscriptions.push(sub)
  void restoreMarks()
  void refresh()
  void pollActive()
  void checkForUpdate(true)
  return () => {
    disposed = true
    if (activeTimer) {
      clearTimeout(activeTimer)
      activeTimer = null
    }
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    if (bannerTimer) {
      clearTimeout(bannerTimer)
      bannerTimer = null
    }
  }
}

function ChatCard({
  chat,
  bucket,
  userDone,
  showRepo
}: {
  chat: DeckChat
  bucket: ChatBucket
  userDone: boolean
  showRepo: boolean
}) {
  const meta = BUCKET_META[bucket]
  const busyOpen = read(openingKey) === chat.key
  const closingMode = read(localClosing)[chat.key]
  const confirm = read(pendingConfirm)
  const isConfirming = confirm?.key === chat.key
  const disabled = Boolean(closingMode)
  const isActive = read(activeKey) === chat.key
  const isLater = bucket === 'followup' && chat.bucket === 'waiting'

  return (
    <Box
      border={isActive ? 'warning' : 'neutral'}
      background={isActive || bucket === 'waiting' ? 'warning' : 'card'}
      radius="md"
      padding="sm"
      direction="column"
      gap="xs"
    >
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center" wrap>
          {isActive ? <Badge tone="warning">You're here</Badge> : null}
          {showRepo ? (
            <Badge tone="neutral">{chat.repo}</Badge>
          ) : (
            <Badge tone={meta.tone}>{meta.short}</Badge>
          )}
          {chat.urgent && bucket !== 'done' ? <Badge tone="danger">Urgent</Badge> : null}
          {!chat.hasTab ? <Badge tone="accent">Memory</Badge> : null}
          {closingMode ? (
            <Badge tone="accent">{closingMode === 'close' ? 'Saving handoff...' : 'Cancelling...'}</Badge>
          ) : null}
        </Row>
        {/* Keeps the time on one line when the badges fill the row. */}
        <Box shrink={false}>
          {chat.updatedAt ? <RelativeTime at={chat.updatedAt} muted /> : <Text muted size="xs">Memory</Text>}
        </Box>
      </Row>

      <Stack gap="xs">
        <Text weight="semibold">{bidi(chat.title)}</Text>
        {chat.summary ? (
          <Text muted size="xs">
            {bidi(chat.summary)}
          </Text>
        ) : null}
      </Stack>

      {isConfirming && confirm ? (
        <Box
          border={confirm.mode === 'cancel' ? 'danger' : 'warning'}
          background="muted"
          radius="sm"
          padding="xs"
          direction="column"
          gap="xs"
        >
          <Text size="xs">
            {confirm.mode === 'cancel'
              ? 'Cancel this chat? Sends a cancel notice and closes its tab (no handoff).'
              : 'Close this chat? Runs your handoff prompt, waits until saved, then closes the tab.'}
          </Text>
          <Row gap="xs">
            <Button
              size="xs"
              variant="solid"
              tone={confirm.mode === 'cancel' ? 'danger' : 'accent'}
              icon={confirm.mode === 'cancel' ? 'close' : 'check'}
              onPress={() => startCloseOrCancel(chat, confirm.mode)}
            >
              {confirm.mode === 'cancel' ? 'Confirm cancel' : 'Save handoff & close'}
            </Button>
            <Button size="xs" variant="outline" onPress={() => set(pendingConfirm, null)}>
              Back
            </Button>
          </Row>
        </Box>
      ) : null}

      <Row justify="between" align="center" gap="xs">
        <Button
          size="xs"
          icon="open-external"
          disabled={!chat.hasTab || disabled || busyOpen}
          onPress={() => openRow(chat)}
        >
          {busyOpen ? '...' : 'Open'}
        </Button>
        <Row gap="xs" align="center">
          {bucket === 'waiting' ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              tooltip="Move to Follow-up for later (returns to Waiting on new activity)"
              onPress={() => markChatLater(chat)}
            >
              Later
            </Button>
          ) : null}
          {isLater ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              tooltip="Move back to Waiting"
              onPress={() => returnToWaiting(chat.key)}
            >
              Now
            </Button>
          ) : null}
          {bucket === 'done' ? (
            userDone ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={disabled}
                tooltip="Move back to active chats"
                onPress={() => reopenChat(chat.key)}
              >
                Reopen
              </Button>
            ) : null
          ) : (
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              tooltip="Move to Done without closing the tab (reappears on new activity)"
              onPress={() => markChatDone(chat)}
            >
              Done
            </Button>
          )}
          {chat.hasTab ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={disabled}
                tooltip="Run handoff prompt, wait until saved, then close tab"
                onPress={() => set(pendingConfirm, { key: chat.key, mode: 'close' })}
              >
                Close
              </Button>
              <IconButton
                icon="close"
                label="Cancel task and close tab"
                tooltip="Cancel task and close tab"
                size="xs"
                variant="ghost"
                tone="danger"
                disabled={disabled}
                onPress={() => set(pendingConfirm, { key: chat.key, mode: 'cancel' })}
              />
            </>
          ) : null}
        </Row>
      </Row>
    </Box>
  )
}

function AutomationCard({ auto }: { auto: DeckAutomation }) {
  const meta = AUTO_META[auto.status]
  const busyOpen = read(openingKey) === auto.key
  return (
    <Box border={meta.tone} background="card" radius="md" padding="sm" direction="column" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <Badge tone="neutral">{auto.repo}</Badge>
          {!auto.enabled ? <Badge tone="neutral">Paused</Badge> : null}
        </Row>
        {auto.lastRunAt ? <RelativeTime at={auto.lastRunAt} muted /> : <Text muted size="xs">Not run yet</Text>}
      </Row>

      <Stack gap="xs">
        <Text weight="semibold">{bidi(auto.name)}</Text>
        <Text muted size="xs">
          {bidi(auto.summary)}
        </Text>
      </Stack>

      <Row justify="between" align="center" gap="xs">
        {auto.runWorktreeId ? (
          <Button
            size="xs"
            icon="open-external"
            disabled={busyOpen}
            onPress={() => openAutoRun(auto)}
          >
            {busyOpen ? '...' : 'Open last run'}
          </Button>
        ) : (
          <Text muted size="xs">No run tab</Text>
        )}
        {auto.nextRunAt ? (
          <Row gap="xs" align="center">
            <Text muted size="xs">Next:</Text>
            <RelativeTime at={auto.nextRunAt} muted />
          </Row>
        ) : null}
      </Row>
    </Box>
  )
}

export default function Panel() {
  const data = read(snapshot)
  const isLoading = read(loading)
  const tab = read(activeTab)
  const filterBucket = read(bucketFilter)
  const query = read(searchQuery).trim().toLowerCase()
  const proj = read(projectFilter)
  const doneMap = read(markedDone)
  const laterMap = read(markedLater)
  const newVersion = read(updateVersion)
  const isUpdating = read(updating)
  const msg = read(banner)

  const allChats = (data?.chats ?? []).map((chat) => ({
    chat,
    bucket: effectiveBucket(chat, doneMap, laterMap),
    userDone: isUserMarkedDone(chat, doneMap)
  }))

  const openNow = allChats.find((item) => item.chat.key === read(activeKey))?.chat

  const counts: Record<ChatBucket, number> = { waiting: 0, followup: 0, working: 0, done: 0 }
  for (const item of allChats) counts[item.bucket]++

  const filteredChats = allChats.filter(({ chat, bucket }) => {
    if (filterBucket && bucket !== filterBucket) return false
    if (proj !== 'ALL' && chat.repo !== proj) return false
    if (query && !`${chat.title} ${chat.repo} ${chat.summary}`.toLowerCase().includes(query)) return false
    return true
  })

  const allAutos = data?.automations ?? []
  const filteredAutos = allAutos.filter((a) => {
    if (proj !== 'ALL' && a.repo !== proj) return false
    if (query && !`${a.name} ${a.repo} ${a.summary}`.toLowerCase().includes(query)) return false
    return true
  })

  const repoSet = new Set<string>()
  for (const { chat } of allChats) repoSet.add(chat.repo)
  for (const a of allAutos) repoSet.add(a.repo)
  const projectOptions = [
    { value: 'ALL', label: 'All' },
    ...[...repoSet].sort().map((r) => ({ value: r, label: r }))
  ]

  const byProject = new Map<string, typeof filteredChats>()
  for (const item of filteredChats) {
    const list = byProject.get(item.chat.repo) ?? []
    list.push(item)
    byProject.set(item.chat.repo, list)
  }

  const toggleBucket = (b: ChatBucket) => {
    set(activeTab, 'status')
    set(bucketFilter, filterBucket === b ? null : b)
  }

  // All covers active chats only; Done chats live behind their own filter.
  const bucketOrder: ChatBucket[] = filterBucket ? [filterBucket] : ['working', 'waiting', 'followup']
  const statusChats = filteredChats.filter((item) => bucketOrder.includes(item.bucket))
  const hiddenDone = filteredChats.length - statusChats.length

  return (
    <Stack gap="sm">
      {/* Header */}
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Chat Deck</Heading>
          <Badge tone={data?.botSynced ? 'success' : 'neutral'}>
            {data?.botSynced ? 'Bot synced' : 'Live'}
          </Badge>
        </Row>
        <Button
          icon="refresh"
          size="xs"
          variant="ghost"
          disabled={isLoading}
          onPress={() => {
            void refresh(false)
            void pollActive()
            void checkForUpdate(true)
          }}
        >
          Refresh
        </Button>
      </Row>

      {newVersion ? (
        <Button size="xs" variant="solid" tone="accent" disabled={isUpdating} onPress={() => installUpdate()}>
          {isUpdating ? 'Updating...' : `Update to ${newVersion}`}
        </Button>
      ) : null}

      {openNow ? (
        <Box border="warning" background="warning" radius="sm" paddingX="sm" paddingY="xs">
          <Text size="xs" weight="semibold">{`Open now: ${bidi(openNow.title)}`}</Text>
        </Box>
      ) : null}

      {/* Clickable Status Filter Bar (All + 4 statuses) */}
      <Row gap="xs" wrap>
        <Button
          size="xs"
          variant={filterBucket === null ? 'solid' : 'outline'}
          tone="neutral"
          onPress={() => {
            set(activeTab, 'status')
            set(bucketFilter, null)
          }}
        >
          All
        </Button>
        {(['waiting', 'followup', 'working', 'done'] as const).map((b) => {
          const meta = BUCKET_META[b]
          const selected = filterBucket === b
          return (
            <Button
              key={b}
              size="xs"
              variant={selected ? 'solid' : 'outline'}
              tone={meta.tone}
              onPress={() => toggleBucket(b)}
            >
              {`${meta.short} (${counts[b]})`}
            </Button>
          )
        })}
      </Row>

      {/* Search & Project Filter */}
      <Row gap="xs" align="center">
        <Box grow>
          <Input
            label="Search chats"
            labelHidden
            type="search"
            placeholder="Search chats or projects..."
            value={read(searchQuery)}
            onChange={(v) => set(searchQuery, v)}
          />
        </Box>
        <Select
          label="Filter by project"
          labelHidden
          value={proj}
          options={projectOptions}
          onChange={(v) => set(projectFilter, v)}
        />
      </Row>

      {/* Feedback Banner (errors, Undo after Done, Close/Cancel status) */}
      {msg ? (
        <Box border={msg.tone} background="muted" radius="sm" paddingX="sm" paddingY="xs">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" tone={msg.tone === 'neutral' ? undefined : msg.tone}>{msg.text}</Text>
            <Row gap="xs" align="center">
              {msg.undo ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() => {
                    const { key, from } = msg.undo!
                    if (from === 'later') returnToWaiting(key)
                    else reopenChat(key)
                  }}
                >
                  Undo
                </Button>
              ) : null}
              <IconButton
                icon="close"
                label="Dismiss notice"
                size="xs"
                variant="ghost"
                onPress={() => set(banner, null)}
              />
            </Row>
          </Row>
        </Box>
      ) : null}

      {isLoading && !data ? <Spinner label="Loading chats and automations..." /> : null}

      {/* 3 Main View Tabs */}
      <Tabs
        label="Chat Deck views"
        value={tab}
        onChange={(v) => {
          set(activeTab, v)
          if (v === 'scheduled') set(bucketFilter, null)
        }}
      >
        <Tab value="status" label="Status" icon="bell">
          <Stack gap="sm">
            {statusChats.length === 0 && !isLoading ? (
              <EmptyState
                title={hiddenDone > 0 ? 'No active chats' : 'No matching chats'}
                description={
                  hiddenDone > 0 ? 'Open the Done filter to see finished chats.' : 'Try clearing your search or filters.'
                }
                icon="agent"
              />
            ) : null}
            {bucketOrder.map((b) => {
              const items = statusChats.filter((item) => item.bucket === b)
              if (items.length === 0) return null
              const meta = BUCKET_META[b]
              return (
                <Collapsible
                  key={b}
                  title={`${meta.label} (${items.length})`}
                  defaultOpen
                >
                  <Stack gap="xs">
                    {items.map(({ chat, bucket, userDone }) => (
                      <ChatCard key={chat.key} chat={chat} bucket={bucket} userDone={userDone} showRepo />
                    ))}
                  </Stack>
                </Collapsible>
              )
            })}
          </Stack>
        </Tab>

        <Tab value="projects" label="Projects" icon="folder">
          <Stack gap="sm">
            {byProject.size === 0 && !isLoading ? (
              <EmptyState title="No matching projects" description="Try clearing your search or filters." icon="folder" />
            ) : null}
            {[...byProject.entries()].map(([repo, items]) => {
              const w = items.filter((i) => i.bucket === 'waiting').length
              const f = items.filter((i) => i.bucket === 'followup').length
              const wk = items.filter((i) => i.bucket === 'working').length
              const parts: string[] = []
              if (w) parts.push(`${w} waiting`)
              if (f) parts.push(`${f} follow-up`)
              if (wk) parts.push(`${wk} working`)
              const desc = parts.length ? parts.join(' · ') : `${items.length} done`
              return (
                <Collapsible
                  key={repo}
                  title={`${repo} (${items.length})`}
                  description={desc}
                  defaultOpen={w > 0 || f > 0 || wk > 0}
                >
                  <Stack gap="xs">
                    {items.map(({ chat, bucket, userDone }) => (
                      <ChatCard key={chat.key} chat={chat} bucket={bucket} userDone={userDone} showRepo={false} />
                    ))}
                  </Stack>
                </Collapsible>
              )
            })}
          </Stack>
        </Tab>

        <Tab value="scheduled" label={`Scheduled (${filteredAutos.length})`} icon="calendar">
          <Stack gap="xs">
            {filteredAutos.length === 0 && !isLoading ? (
              <EmptyState
                title="No scheduled tasks"
                description="Scheduled Orca automations across your hosts will appear here."
                icon="calendar"
              />
            ) : null}
            {filteredAutos.map((auto) => (
              <AutomationCard key={auto.key} auto={auto} />
            ))}
          </Stack>
        </Tab>
      </Tabs>

      {/* Technical diagnostics */}
      {data ? (
        <Collapsible title="Diagnostics">
          <CodeView
            code={[
              ...data.diagnostics,
              `active chat: ${read(activeDetail)}`,
              `update: ${read(updateDetail)}`,
              `marks: ${read(marksDetail)}`
            ].join('\n')}
            wrap
          />
        </Collapsible>
      ) : null}
    </Stack>
  )
}
