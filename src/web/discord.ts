/**
 * Discord HTTP client for the browser build.
 *
 * Mirrors `src-tauri/src/discord_api.rs`: same endpoints, payloads, header
 * set and error wording, but issued with `fetch` from the page. The token is
 * held in memory only (the encrypted-at-rest copy lives in `vault.ts`).
 *
 * Browser restrictions that differ from the Rust client:
 * - `User-Agent` and `Referer` are forbidden request headers, so the browser
 *   sends its own. Discord's CORS policy does not validate them.
 * - `x-installation-id` is absent by default in the Rust client too, so it is
 *   simply not sent.
 */

const DISCORD_API_BASE = 'https://discord.com/api/v9'

/** Returned as 403 `{"message":"User access to quests is suspended","code":260024}`. */
export const QUEST_ACCESS_SUSPENDED_CODE = 260024

/** Kept identical to the Rust constant so the frontend can match `code 260024`. */
export const QUEST_ACCESS_SUSPENDED_MESSAGE =
  'Discord has suspended quest access for this account (code 260024). ' +
  "The suspension is enforced by Discord's servers and cannot be lifted from this app; " +
  'wait for it to expire before starting more quests.'

// Fallback client identity (see `src-tauri/src/super_properties.rs`).
const DEFAULT_CLIENT_VERSION = '1.0.9260'
const DEFAULT_CHROME_VERSION = '148.0.7778.280'
const DEFAULT_ELECTRON_VERSION = '42.11.8'
const DEFAULT_OS_VERSION = '10.0.19045'
const DEFAULT_OS_SDK_VERSION = '19045'
const DEFAULT_CLIENT_BUILD_NUMBER = 627798
const DEFAULT_NATIVE_BUILD_NUMBER = 92473

const DISCORD_USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `discord/${DEFAULT_CLIENT_VERSION} Chrome/${DEFAULT_CHROME_VERSION} ` +
  `Electron/${DEFAULT_ELECTRON_VERSION} Safari/537.36`

let sessionToken: string | null = null

/** Session-level IDs; regenerated once per page load like the Rust client. */
const clientLaunchId = crypto.randomUUID()
const clientHeartbeatSessionId = crypto.randomUUID()
const launchSignature = crypto.randomUUID()
const clientAdSessionId = crypto.randomUUID()

export const sessionIds = {
  clientLaunchId,
  clientHeartbeatSessionId,
  launchSignature,
  clientAdSessionId,
}

export function setSessionToken(token: string | null): void {
  sessionToken = token
}

export function getSessionToken(): string | null {
  return sessionToken
}

function base64Encode(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function browserLocale(): string {
  return navigator.language || 'en-US'
}

function acceptLanguage(): string {
  const locale = browserLocale()
  return locale === 'en-US' ? 'en-US,en;q=0.9' : `${locale},en;q=0.9`
}

/** JSON payload for the `x-super-properties` header (Rust `SuperProperties`). */
export function superProperties(): Record<string, unknown> {
  return {
    os: 'Windows',
    browser: 'Discord Client',
    release_channel: 'stable',
    client_version: DEFAULT_CLIENT_VERSION,
    os_version: DEFAULT_OS_VERSION,
    os_arch: 'x64',
    app_arch: 'x64',
    system_locale: 'en-US',
    has_client_mods: false,
    browser_user_agent: DISCORD_USER_AGENT,
    browser_version: DEFAULT_ELECTRON_VERSION,
    os_sdk_version: DEFAULT_OS_SDK_VERSION,
    client_build_number: DEFAULT_CLIENT_BUILD_NUMBER,
    native_build_number: DEFAULT_NATIVE_BUILD_NUMBER,
    client_event_source: null,
    launch_signature: launchSignature,
    client_launch_id: clientLaunchId,
    client_heartbeat_session_id: clientHeartbeatSessionId,
    client_app_state: 'focused',
  }
}

export function superPropertiesBase64(): string {
  return base64Encode(JSON.stringify(superProperties()))
}

function defaultHeaders(): Record<string, string> {
  if (!sessionToken) throw new Error('Not logged in')
  return {
    authorization: sessionToken,
    'content-type': 'application/json',
    'x-debug-options': 'bugReporterEnabled',
    accept: '*/*',
    'x-super-properties': superPropertiesBase64(),
    'x-discord-timezone': browserTimezone(),
    'x-discord-locale': browserLocale(),
    'accept-language': acceptLanguage(),
  }
}

/** Detect Discord's quest-access suspension (HTTP 403 + code 260024). */
function suspensionMessage(status: number, bodyText: string): string | null {
  if (status !== 403) return null
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (
      parsed !== null
      && typeof parsed === 'object'
      && 'code' in parsed
      && (parsed as { code?: unknown }).code === QUEST_ACCESS_SUSPENDED_CODE
    ) {
      return QUEST_ACCESS_SUSPENDED_MESSAGE
    }
  } catch {
    // Not JSON: a different failure, handled by the caller.
  }
  return null
}

function truncateBody(bodyText: string): string {
  const chars = [...bodyText]
  if (chars.length <= 1024) return bodyText || '<empty response body>'
  return `${chars.slice(0, 1024).join('')}… [truncated]`
}

interface RequestOptions {
  method?: 'GET' | 'POST'
  body?: unknown
  /** Skip the `Not logged in` check (used only before a session exists). */
  allowAnonymous?: boolean
  /** Match a Rust-side error prefix verbatim (e.g. balance/billing failures). */
  errorLabel?: string
}

/**
 * Perform a Discord API request and parse the JSON response.
 * Error strings match the Rust client so existing UI messages stay accurate.
 */
export async function discordRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  if (!options.allowAnonymous && !sessionToken) throw new Error('Not logged in')

  const url = path.startsWith('http') ? path : `${DISCORD_API_BASE}${path}`
  const method = options.method ?? 'GET'

  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers: defaultHeaders(),
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: 'omit',
    })
  } catch (cause) {
    throw new Error(`Network request failed for ${path}: ${String(cause)}`)
  }

  const bodyText = await response.text()
  if (!response.ok) {
    const suspended = suspensionMessage(response.status, bodyText)
    if (suspended) throw new Error(suspended)
    if (options.errorLabel) {
      throw new Error(`${options.errorLabel}: ${response.status} - ${truncateBody(bodyText)}`)
    }
    throw new Error(`${method} ${path} failed: ${response.status} - ${truncateBody(bodyText)}`)
  }

  try {
    return JSON.parse(bodyText) as T
  } catch {
    throw new Error(`Failed to parse response for ${path}`)
  }
}

// ── Auth ─────────────────────────────────────────────────────────────────────

export interface DiscordUser {
  id: string
  username: string
  discriminator: string
  avatar: string | null
  global_name: string | null
  premium_type?: number | null
  /** Public account flags bitfield; drives the badge overview fallback. */
  public_flags?: number | null
}

export async function getCurrentUser(): Promise<DiscordUser> {
  return await discordRequest<DiscordUser>('/users/@me')
}

// ── Quests ───────────────────────────────────────────────────────────────────

export async function getQuestsRaw(): Promise<Record<string, unknown>> {
  return await discordRequest<Record<string, unknown>>('/quests/@me')
}

export async function acceptQuest(questId: string): Promise<unknown> {
  const url = `/quests/${questId}/enroll`
  try {
    return await discordRequest<unknown>(url, {
      method: 'POST',
      body: { location: 11, is_targeted: false, metadata_raw: null },
    })
  } catch (firstError) {
    // Compatibility retry with the minimal payload (Rust `accept_quest`).
    try {
      return await discordRequest<unknown>(url, { method: 'POST', body: { location: 11 } })
    } catch (fallbackError) {
      throw new Error(
        `Failed to accept quest. Compatibility payload failed: ${String(firstError)}. ` +
        `Minimal payload failed: ${String(fallbackError)}`,
      )
    }
  }
}

export async function claimQuestReward(questId: string, platform?: string): Promise<unknown> {
  const body = platform && platform.trim() ? { platform: platform.trim() } : {}
  return await discordRequest<unknown>(`/quests/${questId}/claim-reward`, {
    method: 'POST',
    body,
  })
}

/** Returns whether Discord reports the quest as completed (`completed_at`). */
export async function updateVideoProgress(questId: string, timestamp: number): Promise<boolean> {
  const response = await discordRequest<Record<string, unknown>>(`/quests/${questId}/video-progress`, {
    method: 'POST',
    body: { timestamp: Math.max(0, Math.round(timestamp)) },
  })
  return response.completed_at !== null && response.completed_at !== undefined
}

export async function sendStreamHeartbeat(questId: string, streamKey: string): Promise<void> {
  await discordRequest<unknown>(`/quests/${questId}/heartbeat`, {
    method: 'POST',
    body: { stream_key: streamKey },
  })
}

/** Legacy game heartbeat (`PLAY_ON_DESKTOP`). Returns completion state. */
export async function sendGameHeartbeat(
  questId: string,
  applicationId: string,
  terminal: boolean,
): Promise<boolean> {
  const response = await discordRequest<Record<string, unknown>>(`/quests/${questId}/heartbeat`, {
    method: 'POST',
    body: { application_id: applicationId, terminal },
  })
  return response.completed_at !== null && response.completed_at !== undefined
}

export interface PlayActivityHeartbeatStatus {
  progressSeconds: number
  completed: boolean
}

/** PLAY_ACTIVITY heartbeat; parses `progress.PLAY_ACTIVITY.value` like Rust. */
export async function sendPlayActivityHeartbeat(
  questId: string,
  applicationId: string | null,
  terminal: boolean,
): Promise<PlayActivityHeartbeatStatus> {
  const body: Record<string, unknown> = { terminal }
  if (applicationId) body.application_id = applicationId

  const response = await discordRequest<Record<string, unknown>>(`/quests/${questId}/heartbeat`, {
    method: 'POST',
    body,
  })

  const progress = response.progress as Record<string, unknown> | undefined
  const activity = progress?.PLAY_ACTIVITY as Record<string, unknown> | undefined
  const value = activity?.value
  if (typeof value !== 'number') {
    throw new Error('Heartbeat response missing progress.PLAY_ACTIVITY.value')
  }

  const completed =
    (response.completed_at !== null && response.completed_at !== undefined)
    || (activity?.completed_at !== null && activity?.completed_at !== undefined)

  return { progressSeconds: value, completed }
}

/**
 * Read progress for a quest from the quest list, mirroring Rust
 * `get_quest_progress`: first task value, falling back to stream seconds.
 */
export async function getQuestProgress(questId: string): Promise<[number, boolean]> {
  const data = await getQuestsRaw()
  const quests = Array.isArray(data.quests) ? data.quests : []
  const quest = quests.find(entry =>
    entry !== null
    && typeof entry === 'object'
    && (entry as { id?: unknown }).id === questId,
  ) as Record<string, unknown> | undefined
  if (!quest) throw new Error(`Quest ${questId} not found in quest list`)

  const userStatus = quest.user_status as Record<string, unknown> | undefined
  const completed = userStatus?.completed_at !== null && userStatus?.completed_at !== undefined

  let progressSeconds = 0
  const progress = userStatus?.progress
  if (progress !== null && typeof progress === 'object' && !Array.isArray(progress)) {
    const first = Object.values(progress as Record<string, unknown>)[0]
    const value = first !== null && typeof first === 'object'
      ? (first as { value?: unknown }).value
      : undefined
    if (typeof value === 'number') progressSeconds = value
  } else if (typeof userStatus?.stream_progress_seconds === 'number') {
    progressSeconds = userStatus.stream_progress_seconds
  }

  return [progressSeconds, completed]
}

// ── Account extras ───────────────────────────────────────────────────────────

export async function getVirtualCurrencyBalance(): Promise<Record<string, unknown>> {
  return await discordRequest<Record<string, unknown>>(
    '/users/@me/virtual-currency/balance',
    { errorLabel: 'Failed to get virtual currency balance' },
  )
}

export async function getBillingSubscriptions(): Promise<unknown> {
  return await discordRequest<unknown>(
    '/users/@me/billing/subscriptions?sync_level=2',
    { errorLabel: 'Failed to get billing subscriptions' },
  )
}

export async function getProgramRewards(): Promise<unknown> {
  return await discordRequest<unknown>(
    '/users/@me/program-rewards',
    { errorLabel: 'Failed to get program rewards' },
  )
}

export async function getProfileBadges(userId: string): Promise<Record<string, unknown>> {
  return await discordRequest<Record<string, unknown>>(
    `/users/${userId}/profile?with_mutual_guilds=false&with_mutual_friends=false`,
  )
}

/** Single placement decision (Rust `get_quest_decision_debug`). */
export async function getQuestDecision(placement: number): Promise<unknown> {
  const query = new URLSearchParams({
    placement: String(placement),
    client_heartbeat_session_id: clientHeartbeatSessionId,
    client_ad_session_id: clientAdSessionId,
  })
  return await discordRequest<unknown>(`/quests/decision?${query.toString()}`)
}

/** Batch placement decisions (Rust `get_quest_decisions_debug`). */
export async function getQuestDecisions(placement: number, num: number): Promise<unknown> {
  const query = new URLSearchParams({
    placement: String(placement),
    num_decisions_requested: String(num),
    client_heartbeat_session_id: clientHeartbeatSessionId,
    client_ad_session_id: clientAdSessionId,
  })
  return await discordRequest<unknown>(`/quests/get-decisions?${query.toString()}`)
}

export async function fetchDetectableGames(): Promise<unknown[]> {
  const fetchList = async (path: string): Promise<unknown[]> => {
    const data = await discordRequest<unknown[]>(path)
    return Array.isArray(data) ? data : []
  }

  // A fully failed fetch must throw: returning [] here would later surface as
  // the misleading "Game not found in Discord's detectable list" for every
  // quest and as an empty Game Simulator list.
  let games: unknown[] | null = null
  let nonGames: unknown[] | null = null
  let lastError: unknown = null
  try {
    games = await fetchList('/applications/detectable')
  } catch (cause) {
    lastError = cause
    console.warn('Failed to fetch detectable games list:', cause)
  }
  try {
    nonGames = await fetchList('/applications/non-games/detectable')
  } catch (cause) {
    lastError = cause
    console.warn('Failed to fetch detectable non-games list:', cause)
  }
  if (games === null && nonGames === null) {
    throw lastError instanceof Error
      ? lastError
      : new Error('Failed to fetch detectable games list')
  }
  return [...(games ?? []), ...(nonGames ?? [])]
}
