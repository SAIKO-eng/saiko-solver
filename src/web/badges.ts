/**
 * Badge overview for the browser build.
 *
 * A faithful port of `src-tauri/src/badges.rs`: same constants, same tier
 * math, same badge-id ordering, camelCase like the serialized Rust struct.
 * The local play-history source is always empty on the web (game simulation
 * does not exist there), so the Game Time / Game Variety tiers read zero.
 */
import type { BadgeOverview, ProfileBadge } from '@/api/badges'
import { getCurrentUser, getProfileBadges } from './discord'

/** Discord epoch (2015-01-01T00:00:00Z) in milliseconds. */
const DISCORD_EPOCH_MS = 1_420_070_400_000
const MS_PER_DAY = 86_400_000
const DAYS_PER_YEAR = 365.2425
const SECONDS_PER_HOUR = 3_600
/** Account age badges stop at ten years. */
const MAX_ACCOUNT_AGE_LEVEL = 10

const GAME_TIME_MIN_HOURS = [1, 5, 20, 75, 150, 300, 500, 1_000, 2_000, 5_000]
const GAME_VARIETY_MIN_GAMES = [2, 5, 10, 15, 20, 30, 40, 60, 80, 100]

const FLAG_STAFF = 1 << 0
const FLAG_PARTNER = 1 << 1
const FLAG_HYPESQUAD_EVENTS = 1 << 2
const FLAG_BUG_HUNTER_LEVEL_1 = 1 << 3
const FLAG_HYPESQUAD_BRAVERY = 1 << 6
const FLAG_HYPESQUAD_BRILLIANCE = 1 << 7
const FLAG_HYPESQUAD_BALANCE = 1 << 8
const FLAG_EARLY_SUPPORTER = 1 << 9
const FLAG_BUG_HUNTER_LEVEL_2 = 1 << 14
const FLAG_VERIFIED_DEVELOPER = 1 << 17
const FLAG_CERTIFIED_MODERATOR = 1 << 18
const FLAG_ACTIVE_DEVELOPER = 1 << 22

/** Decode the account creation timestamp encoded in a Discord snowflake. */
function accountCreatedMs(userId: string): number | null {
  let id: bigint
  try {
    id = BigInt(userId.trim())
  } catch {
    return null
  }
  if (id === 0n) return null
  return Number((id >> 22n) + BigInt(DISCORD_EPOCH_MS))
}

/** Whole days between two Unix millisecond timestamps, never negative. */
function daysBetween(nowMs: number, createdMs: number): number {
  return Math.max(0, nowMs - createdMs) / MS_PER_DAY | 0
}

function accountAgeLevel(days: number): number {
  const years = Math.floor(days / DAYS_PER_YEAR)
  return Math.min(MAX_ACCOUNT_AGE_LEVEL, Math.max(0, years))
}

function accountAgeProgress(days: number): number {
  const years = days / DAYS_PER_YEAR
  if (years >= MAX_ACCOUNT_AGE_LEVEL) return 1
  return Math.min(1, Math.max(0, years - Math.floor(years)))
}

/** Current tier, progress towards the next tier, and the next threshold. */
function leveledProgress(value: number, thresholds: readonly number[]): {
  level: number
  progress: number
  next: number | null
} {
  const clamped = Math.max(0, value)
  let level = 0
  for (const threshold of thresholds) {
    if (clamped >= threshold) level += 1
    else break
  }

  if (level >= thresholds.length) {
    return { level: thresholds.length, progress: 1, next: null }
  }

  const floor = level === 0 ? 0 : thresholds[level - 1]
  const ceiling = thresholds[level]
  const progress = Math.min(1, Math.max(0, (clamped - floor) / (ceiling - floor)))
  return { level, progress, next: thresholds[level] }
}

/** Badge ids earned through `public_flags` and the Nitro subscription. */
function earnedBadgeIds(flags: number, premiumType: number): string[] {
  const ids: string[] = []
  const has = (flag: number) => (flags & flag) !== 0

  if (has(FLAG_STAFF)) ids.push('staff')
  if (has(FLAG_PARTNER)) ids.push('partner')
  if (has(FLAG_HYPESQUAD_EVENTS)) ids.push('hypesquad_events')
  if (has(FLAG_HYPESQUAD_BRAVERY)) ids.push('hypesquad_bravery')
  if (has(FLAG_HYPESQUAD_BRILLIANCE)) ids.push('hypesquad_brilliance')
  if (has(FLAG_HYPESQUAD_BALANCE)) ids.push('hypesquad_balance')
  if (has(FLAG_BUG_HUNTER_LEVEL_1)) ids.push('bug_hunter_1')
  if (has(FLAG_BUG_HUNTER_LEVEL_2)) ids.push('bug_hunter_2')
  if (has(FLAG_EARLY_SUPPORTER)) ids.push('early_supporter')
  if (has(FLAG_VERIFIED_DEVELOPER)) ids.push('verified_developer')
  if (has(FLAG_CERTIFIED_MODERATOR)) ids.push('certified_moderator')
  if (has(FLAG_ACTIVE_DEVELOPER)) ids.push('active_developer')

  if (premiumType === 1) ids.push('nitro_classic')
  else if (premiumType === 2) ids.push('nitro')
  else if (premiumType === 3) ids.push('nitro_basic')

  return ids
}

function normalizeProfileBadges(raw: unknown): ProfileBadge[] {
  if (!Array.isArray(raw)) return []
  const badges: ProfileBadge[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string') continue
    badges.push({
      id: record.id,
      description: typeof record.description === 'string' ? record.description : '',
      icon: typeof record.icon === 'string' ? record.icon : '',
      link: typeof record.link === 'string' ? record.link : null,
    })
  }
  return badges
}

/** Build the badge overview the same way the Rust backend does. */
export async function buildBadgeOverview(): Promise<BadgeOverview> {
  const user = await getCurrentUser()

  // Profile badges are best-effort: a failure falls back to flag-derived ids,
  // exactly like the Rust command tolerating the profile call.
  let profileBadges: ProfileBadge[] = []
  let profileBadgesAvailable = false
  try {
    const profile = await getProfileBadges(user.id)
    profileBadges = normalizeProfileBadges(profile.badges)
    profileBadgesAvailable = true
  } catch (cause) {
    console.warn('Failed to fetch profile badges:', cause)
  }

  const nowMs = Date.now()
  const createdMs = accountCreatedMs(user.id) ?? nowMs
  const ageDays = daysBetween(nowMs, createdMs)
  const ageLevel = accountAgeLevel(ageDays)
  const premiumType = user.premium_type ?? 0
  const flags = user.public_flags ?? 0

  // The browser build never records local game simulations, so both tracked
  // playtime counters stay at zero (app-tracked data, see badges.rs header).
  const trackedGameSeconds = 0
  const trackedGameCount = 0
  const gameTimeHours = trackedGameSeconds / SECONDS_PER_HOUR
  const gameTime = leveledProgress(gameTimeHours, GAME_TIME_MIN_HOURS)
  const gameVariety = leveledProgress(trackedGameCount, GAME_VARIETY_MIN_GAMES)

  return {
    userId: user.id,
    flags,
    premiumType,
    accountCreatedMs: createdMs,
    accountAgeDays: ageDays,
    accountAgeYears: ageDays / DAYS_PER_YEAR,
    accountAgeLevel: ageLevel,
    accountAgeProgress: accountAgeProgress(ageDays),
    accountAgeNextYears: ageLevel >= MAX_ACCOUNT_AGE_LEVEL ? null : ageLevel + 1,
    profileBadges,
    profileBadgesAvailable,
    trackedGameSeconds,
    trackedGameCount,
    gameTimeHours,
    gameTimeLevel: gameTime.level,
    gameTimeProgress: gameTime.progress,
    gameTimeNextHours: gameTime.next,
    gameVarietyLevel: gameVariety.level,
    gameVarietyProgress: gameVariety.progress,
    gameVarietyNextGames: gameVariety.next,
    earnedBadgeIds: earnedBadgeIds(flags, premiumType),
  }
}
