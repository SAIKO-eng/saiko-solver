/**
 * Command dispatcher for the browser build.
 *
 * `src/web/shims/api-core.ts` routes every `invoke()` call here instead of
 * the Rust backend. Commands that map onto Discord's HTTP API are implemented
 * with `fetch`; quest runners live in `./quests`; commands that depend on the
 * desktop process (CDP, simulation, filesystem, shortcuts) reject with a
 * clear message so the UI can surface them.
 *
 * This module is only reachable through the Vite web aliases, so the desktop
 * bundle never includes it.
 */
import * as discord from './discord'
import { buildBadgeOverview } from './badges'
import {
  startGameHeartbeatRunner,
  startPlayActivityRunner,
  startStreamRunner,
  startVideoRunner,
  stopActiveQuest,
} from './quests'

type WebArgs = Record<string, unknown>

interface ProgressChannel {
  onmessage?: ((message: unknown) => void) | null
}

function requireString(args: WebArgs, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') throw new Error(`Missing string argument: ${key}`)
  return value
}

function requireNumber(args: WebArgs, key: string): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Missing number argument: ${key}`)
  }
  return value
}

function optionalString(args: WebArgs, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

function unavailable(cmd: string, detail?: string): Error {
  return new Error(detail ?? `${cmd} is not available in the browser build.`)
}

// ── Individual command handlers ──────────────────────────────────────────────

async function setToken(args: WebArgs): Promise<discord.DiscordUser> {
  const token = requireString(args, 'token').trim()
  const channel = args.onProgress as ProgressChannel | undefined

  channel?.onmessage?.({
    phase: 'validating_token',
    current: 1,
    total: 1,
    valid_accounts: null,
  })

  discord.setSessionToken(token)
  try {
    const user = await discord.getCurrentUser()
    channel?.onmessage?.({
      phase: 'complete',
      current: 1,
      total: 1,
      valid_accounts: 1,
    })
    return user
  } catch (cause) {
    discord.setSessionToken(null)
    throw cause
  }
}

function platformCapabilities() {
  return {
    os: 'web',
    arch: 'wasm64',
    cdpLauncher: false,
    launcherEntry: false,
    gameSimulation: false,
    tokenAutoDetection: 'manual_only' as const,
    executableOsPriority: [] as string[],
    defaultGameQuestMode: 'heartbeat' as const,
  }
}

// ── Handler table ────────────────────────────────────────────────────────────

type Handler = (args: WebArgs) => Promise<unknown>

const handlers: Record<string, Handler> = {
  // Authentication ----------------------------------------------------------
  set_token: setToken,
  auto_detect_token: async () => {
    throw unavailable(
      'auto_detect_token',
      'Automatic token detection is not available in the browser build. Enter your token manually.',
    )
  },
  auto_login_via_cdp: async () => {
    throw unavailable(
      'auto_login_via_cdp',
      'CDP login is not available in the browser build. Enter your token manually.',
    )
  },

  // Quest data --------------------------------------------------------------
  get_quests: async () => {
    const data = await discord.getQuestsRaw()
    return Array.isArray(data.quests) ? data.quests : []
  },
  get_quests_full: async () => await discord.getQuestsRaw(),
  get_virtual_currency_balance: async () => await discord.getVirtualCurrencyBalance(),
  get_billing_subscriptions: async () => await discord.getBillingSubscriptions(),
  get_program_rewards: async () => await discord.getProgramRewards(),
  get_quest_decision_debug: async args =>
    await discord.getQuestDecision(requireNumber(args, 'placement')),
  get_quest_decisions_debug: async args =>
    await discord.getQuestDecisions(
      requireNumber(args, 'placement'),
      requireNumber(args, 'num'),
    ),
  accept_quest: async args => {
    await discord.acceptQuest(requireString(args, 'questId'))
    return undefined
  },
  claim_quest_reward: async args =>
    await discord.claimQuestReward(
      requireString(args, 'questId'),
      optionalString(args, 'platform'),
    ),
  fetch_detectable_games: async () => await discord.fetchDetectableGames(),
  get_badge_overview: async () => await buildBadgeOverview(),

  // Quest runners -----------------------------------------------------------
  start_video_quest: async args => {
    await startVideoRunner(
      requireString(args, 'questId'),
      requireNumber(args, 'secondsNeeded'),
      requireNumber(args, 'initialProgress'),
      requireNumber(args, 'speedMultiplier'),
      requireNumber(args, 'heartbeatInterval'),
    )
    return undefined
  },
  start_stream_quest: async args => {
    await startStreamRunner(
      requireString(args, 'questId'),
      requireString(args, 'streamKey'),
      requireNumber(args, 'secondsNeeded'),
      requireNumber(args, 'initialProgress'),
    )
    return undefined
  },
  start_game_heartbeat_quest: async args => {
    await startGameHeartbeatRunner(
      requireString(args, 'questId'),
      requireString(args, 'applicationId'),
      requireNumber(args, 'secondsNeeded'),
      requireNumber(args, 'initialProgress'),
    )
    return undefined
  },
  start_play_activity_quest: async args => {
    // `mode` / `cdpPort` are desktop concerns; the browser always drives the
    // quest over the HTTP heartbeat API.
    await startPlayActivityRunner(
      requireString(args, 'questId'),
      requireString(args, 'applicationId'),
      requireNumber(args, 'secondsNeeded'),
      requireNumber(args, 'initialProgress'),
      requireNumber(args, 'heartbeatInterval'),
      requireNumber(args, 'progressPollingInterval'),
    )
    return undefined
  },
  start_cdp_quest: async () => {
    throw unavailable(
      'start_cdp_quest',
      'CDP quest execution is not available in the browser build.',
    )
  },
  stop_quest: async () => {
    await stopActiveQuest()
    return undefined
  },
  force_video_progress: async args => {
    await discord.updateVideoProgress(
      requireString(args, 'questId'),
      requireNumber(args, 'timestamp'),
    )
    return undefined
  },

  // Platform / runtime ------------------------------------------------------
  get_platform_capabilities: async () => platformCapabilities(),
  check_cdp_status: async () => ({
    available: false,
    connected: false,
    target_title: null,
    error: 'CDP is not available in the browser build.',
  }),
  get_super_properties_mode: async () => ({
    mode: 'default',
    mode_display: 'Default',
    build_number: 627798,
  }),
  auto_fetch_super_properties: async () => ({
    success: true,
    mode: 'default',
    build_number: 627798,
  }),
  retry_super_properties: async () => ({
    success: true,
    mode: 'default',
    build_number: 627798,
  }),
  get_debug_info: async () => ({
    x_super_properties_base64: discord.superPropertiesBase64(),
    super_properties: discord.superProperties(),
    client_launch_id: discord.sessionIds.clientLaunchId,
    client_heartbeat_session_id: discord.sessionIds.clientHeartbeatSessionId,
    launch_signature: discord.sessionIds.launchSignature,
    source: 'Auto-Generated',
  }),
  get_runner_info: async () => ({
    embedded: false,
    commit_hash: 'web',
    build_time: new Date().toISOString(),
    size_bytes: 0,
  }),
  get_runtime_identity_status: async () => ({
    platform: 'web',
    level: 'notApplicable',
    mainExecutableOk: true,
    helperIdentityOk: null,
    packageSignatureOk: null,
    desktopIntegrationOk: null,
    reasons: ['Browser build'],
  }),

  // Playtime bookkeeping (no local processes exist, so sessions are inert) ---
  start_game_simulation_usage: async () => true,
  stop_game_simulation_usage: async () => undefined,
  get_game_simulation_usage_status: async () => ({
    active: false,
    pendingFinish: false,
    appId: null,
    appName: null,
  }),
  stop_all_game_simulations: async () => undefined,
  get_game_simulation_history: async () => [],
  get_running_simulated_games: async () => [],
  stop_simulated_game: async () => undefined,
  stop_manual_cdp_game_simulation: async () => undefined,
  stop_manual_cdp_stream_simulation: async () => undefined,

  // Game idle (desktop-only feature; status reads stay benign) ---------------
  get_game_idle_status: async () => null,
  stop_game_idle: async () => null,

  // RPC (simulate mode only; inert no-op keeps cleanup paths quiet) ---------
  connect_to_discord_rpc: async () => undefined,
  disconnect_from_discord_rpc: async () => undefined,

  // Window lifecycle (no native window to drive) ---------------------------
  prepare_app_exit: async () => undefined,
  exit_app_now: async () => undefined,

  // Discord connection queries ---------------------------------------------
  is_discord_running: async () => false,
  list_running_discord_cdp_sessions: async () => [],
  list_running_desktop_cdp_sessions: async () => [],

  // ── Explicitly unavailable in the browser ────────────────────────────────
  create_simulated_game: async () => {
    throw unavailable(
      'create_simulated_game',
      'Game simulation is not available in the browser build.',
    )
  },
  run_simulated_game: async () => {
    throw unavailable(
      'run_simulated_game',
      'Game simulation is not available in the browser build.',
    )
  },
  start_manual_cdp_game_simulation: async () => {
    throw unavailable('start_manual_cdp_game_simulation')
  },
  get_manual_cdp_game_simulation: async () => null,
  start_manual_cdp_stream_simulation: async () => {
    throw unavailable('start_manual_cdp_stream_simulation')
  },
  get_manual_cdp_stream_simulation: async () => null,
  start_game_idle: async () => {
    throw unavailable(
      'start_game_idle',
      'Game idle is not available in the browser build.',
    )
  },
  remove_game_idle_queue_item: async () => {
    throw unavailable('remove_game_idle_queue_item')
  },

  // Desktop client / CDP management ----------------------------------------
  get_desktop_client_state: async () => {
    throw unavailable(
      'get_desktop_client_state',
      'Desktop Discord integration is not available in the browser build.',
    )
  },
  set_desktop_client_selection: async () => {
    throw unavailable('set_desktop_client_selection')
  },
  add_desktop_client_installation: async () => {
    throw unavailable('add_desktop_client_installation')
  },
  remove_desktop_client_installation: async () => {
    throw unavailable('remove_desktop_client_installation')
  },
  launch_desktop_client_cdp: async () => {
    throw unavailable('launch_desktop_client_cdp')
  },
  launch_discord_cdp: async () => {
    throw unavailable('launch_discord_cdp')
  },
  restart_discord_cdp: async () => {
    throw unavailable('restart_discord_cdp')
  },
  restore_desktop_client_session: async () => {
    throw unavailable('restore_desktop_client_session')
  },
  list_desktop_clients: async () => {
    throw unavailable('list_desktop_clients')
  },
  get_cdp_diagnostic_snapshot: async () => {
    throw unavailable('get_cdp_diagnostic_snapshot')
  },
  fetch_super_properties_cdp: async () => {
    throw unavailable('fetch_super_properties_cdp')
  },
  fetch_running_games_cdp: async () => {
    throw unavailable('fetch_running_games_cdp')
  },
  capture_discord_headers_cdp: async () => {
    throw unavailable('capture_discord_headers_cdp')
  },
  navigate_discord_spa: async () => {
    throw unavailable('navigate_discord_spa')
  },
  create_discord_cdp_launcher_shortcut: async () => {
    throw unavailable('create_discord_cdp_launcher_shortcut')
  },
  create_discord_debug_shortcut: async () => {
    throw unavailable('create_discord_debug_shortcut')
  },
  start_discord_normal_restore_helper: async () => {
    throw unavailable('start_discord_normal_restore_helper')
  },

  // Filesystem / diagnostics ------------------------------------------------
  open_in_explorer: async () => {
    throw unavailable(
      'open_in_explorer',
      'Opening local folders is not available in the browser build.',
    )
  },
  export_logs: async () => {
    throw unavailable(
      'export_logs',
      'Log export is not available in the browser build.',
    )
  },
  get_runtime_identity_audit: async () => {
    throw unavailable('get_runtime_identity_audit')
  },

  // Science playtime spoofing (desktop-only feature) ------------------------
  start_science_playtime: async () => {
    throw unavailable('start_science_playtime')
  },
  get_science_playtime_status: async () => {
    throw unavailable('get_science_playtime_status')
  },
  cancel_science_playtime: async () => {
    throw unavailable('cancel_science_playtime')
  },
}

/** Entry point used by the `@tauri-apps/api/core` shim. */
export async function webInvoke<T>(cmd: string, args: WebArgs): Promise<T> {
  const handler = handlers[cmd]
  if (!handler) throw unavailable(cmd)
  return (await handler(args)) as T
}
