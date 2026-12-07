/**
 * Quest runners for the browser build.
 *
 * Faithful ports of `src-tauri/src/quest_completer.rs`: same intervals,
 * payloads, progress math, cancellation points and `quest-*` event ordering.
 * Runners are spawned fire-and-forget (the Rust commands return as soon as the
 * task is stored) so the store can set its active-quest state immediately.
 */
import { emit } from './shims/api-event'
import {
  getQuestProgress,
  sendGameHeartbeat,
  sendPlayActivityHeartbeat,
  sendStreamHeartbeat,
  updateVideoProgress,
  type PlayActivityHeartbeatStatus,
} from './discord'

const PLAY_ACTIVITY_RETRY_DELAY_MS = 5_000
const PLAY_ACTIVITY_MAX_CONSECUTIVE_ERRORS = 3
const PLAY_ACTIVITY_TIMEOUT_GRACE_MS = 300_000
const STREAM_HEARTBEAT_INTERVAL_SECS = 30
const GAME_HEARTBEAT_INTERVAL_SECS = 60

interface ActiveRun {
  cancelled: boolean
  waiters: Set<() => void>
  done: Promise<void>
}

let activeRun: ActiveRun | null = null
let gate: Promise<unknown> = Promise.resolve()

/** Run `fn` exclusively; mirrors Rust's `activity_gate` mutex. */
function withGate<T>(fn: () => Promise<T>): Promise<T> {
  const next = gate.then(fn, fn)
  gate = next.then(() => undefined, () => undefined)
  return next
}

/** Sleep that wakes early when the run is cancelled (Rust `select!` on cancel). */
function wait(ms: number, run: ActiveRun): Promise<void> {
  if (run.cancelled) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      run.waiters.delete(finish)
      resolve()
    }
    const timer = setTimeout(finish, Math.max(0, ms))
    run.waiters.add(finish)
  })
}

/** Cancel the active runner and wait for it to unwind (Rust `stop_quest`). */
export function stopActiveQuest(): Promise<void> {
  return withGate(async () => {
    const run = activeRun
    if (!run) return
    run.cancelled = true
    for (const waiter of [...run.waiters]) waiter()
    await run.done
    if (activeRun === run) activeRun = null
  })
}

function spawnRun(
  failurePrefix: string,
  runner: (run: ActiveRun) => Promise<void>,
): Promise<void> {
  return withGate(async () => {
    const previous = activeRun
    if (previous) {
      previous.cancelled = true
      for (const waiter of [...previous.waiters]) waiter()
      await previous.done
    }

    const run: ActiveRun = { cancelled: false, waiters: new Set(), done: Promise.resolve() }
    activeRun = run
    // Fire and forget: the command resolves while the runner keeps working,
    // exactly like `tokio::spawn` in the Rust commands.
    run.done = (async () => {
      try {
        await runner(run)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await emit('quest-error', `${failurePrefix}: ${message}`)
      } finally {
        if (activeRun === run) activeRun = null
      }
    })()
  })
}

async function emitStopped(run: ActiveRun): Promise<void> {
  if (run.cancelled) await emit('quest-stopped', undefined)
}

// ── Video ────────────────────────────────────────────────────────────────────

async function runVideo(
  run: ActiveRun,
  questId: string,
  secondsNeeded: number,
  initialProgress: number,
  speedMultiplier: number,
  heartbeatInterval: number,
): Promise<void> {
  if (speedMultiplier <= 0) throw new Error('speed_multiplier must be greater than 0')

  let currentSeconds = (initialProgress / 100) * secondsNeeded

  for (;;) {
    if (run.cancelled) return emitStopped(run)

    const remainingSimSeconds = secondsNeeded - currentSeconds
    const realSecondsToFinish = remainingSimSeconds / speedMultiplier
    const plannedWaitSecs = Math.max(
      1,
      Math.min(Math.ceil(realSecondsToFinish), heartbeatInterval),
    )

    await wait(plannedWaitSecs * 1000, run)
    if (run.cancelled) return emitStopped(run)

    // Advance by the planned amount (Rust behaviour): a throttled background
    // tab then falls *behind* wall-clock time instead of racing ahead of it,
    // which is the pattern Discord flags.
    currentSeconds += speedMultiplier * plannedWaitSecs
    const timestamp = Math.min(currentSeconds, secondsNeeded)

    const completed = await updateVideoProgress(questId, timestamp)
    const progress = Math.min(100, (timestamp / secondsNeeded) * 100)
    await emit('quest-progress', progress)

    if (completed || timestamp >= secondsNeeded) {
      await emit('quest-complete', undefined)
      return
    }
  }
}

// ── Stream ───────────────────────────────────────────────────────────────────

async function runStream(
  run: ActiveRun,
  questId: string,
  streamKey: string,
  secondsNeeded: number,
  initialProgress: number,
): Promise<void> {
  const totalHeartbeats = Math.ceil(secondsNeeded / STREAM_HEARTBEAT_INTERVAL_SECS)
  const startHeartbeat = Math.floor((initialProgress / 100) * totalHeartbeats)

  for (let i = startHeartbeat; i < totalHeartbeats; i++) {
    if (run.cancelled) return

    await sendStreamHeartbeat(questId, streamKey)

    const progress = ((i + 1) / totalHeartbeats) * 100
    await emit('quest-progress', progress)

    if (i === totalHeartbeats - 1) {
      await emit('quest-complete', undefined)
      return
    }

    await wait(STREAM_HEARTBEAT_INTERVAL_SECS * 1000, run)
    if (run.cancelled) return
  }
}

// ── Legacy game heartbeat (PLAY_ON_DESKTOP) ──────────────────────────────────

async function runGameHeartbeat(
  run: ActiveRun,
  questId: string,
  applicationId: string,
  secondsNeeded: number,
  initialProgress: number,
): Promise<void> {
  const totalHeartbeats = Math.ceil(secondsNeeded / GAME_HEARTBEAT_INTERVAL_SECS)
  const startHeartbeat = Math.floor((initialProgress / 100) * totalHeartbeats)

  for (let i = startHeartbeat; i < totalHeartbeats; i++) {
    if (run.cancelled) return emitStopped(run)

    const isLast = i === totalHeartbeats - 1
    const completed = await sendGameHeartbeat(questId, applicationId, isLast)

    const progress = ((i + 1) / totalHeartbeats) * 100
    await emit('quest-progress', progress)

    if (completed || isLast) {
      await emit('quest-complete', undefined)
      return
    }

    await wait(GAME_HEARTBEAT_INTERVAL_SECS * 1000, run)
    if (run.cancelled) return emitStopped(run)
  }
}

// ── PLAY_ACTIVITY cloud game ─────────────────────────────────────────────────

function progressPercentage(status: PlayActivityHeartbeatStatus, targetSeconds: number): number {
  if (status.completed) return 100
  if (targetSeconds === 0) return 0
  return Math.min(99, Math.max(0, (status.progressSeconds / targetSeconds) * 100))
}

function reachedTarget(status: PlayActivityHeartbeatStatus, targetSeconds: number): boolean {
  return status.completed || status.progressSeconds >= targetSeconds
}

async function confirmPlayActivity(
  run: ActiveRun,
  questId: string,
  secondsNeeded: number,
  status: PlayActivityHeartbeatStatus,
): Promise<void> {
  const terminalStatus = await sendPlayActivityHeartbeat(questId, null, true).catch(() => null)
  let confirmed = status.completed || Boolean(terminalStatus?.completed)

  for (let attempt = 1; attempt <= 6; attempt++) {
    if (confirmed) break

    try {
      const [progress, completed] = await getQuestProgress(questId)
      const polled: PlayActivityHeartbeatStatus = { progressSeconds: progress, completed }
      await emit('quest-progress', progressPercentage(polled, secondsNeeded))
      confirmed = completed
    } catch {
      // Rust only updates confirmation on a successful poll.
    }

    if (!confirmed && attempt < 6) {
      await wait(750, run)
      if (run.cancelled) return emitStopped(run)
    }
  }

  if (confirmed) {
    await emit('quest-progress', 100)
    await emit('quest-complete', undefined)
    return
  }

  throw new Error('PLAY_ACTIVITY reached its target, but Discord did not confirm completion')
}

async function runPlayActivity(
  run: ActiveRun,
  questId: string,
  applicationId: string,
  secondsNeeded: number,
  initialProgress: number,
  heartbeatIntervalSecs: number,
  pollingIntervalSecs: number,
): Promise<void> {
  if (secondsNeeded === 0) throw new Error('PLAY_ACTIVITY target must be greater than zero')
  if (heartbeatIntervalSecs === 0 || pollingIntervalSecs === 0) {
    throw new Error('PLAY_ACTIVITY intervals must be greater than zero')
  }

  const remainingSeconds = Math.max(0, Math.ceil(secondsNeeded - Math.max(0, initialProgress)))
  const timeoutAt = Date.now() + (remainingSeconds + PLAY_ACTIVITY_TIMEOUT_GRACE_MS / 1000) * 1000
  let nextHeartbeatAt = Date.now() + heartbeatIntervalSecs * 1000
  let nextPollAt = Date.now() + pollingIntervalSecs * 1000
  let sessionStarted = false
  let consecutiveErrors = 0

  await emit(
    'quest-progress',
    progressPercentage({ progressSeconds: initialProgress, completed: false }, secondsNeeded),
  )

  const endSession = async () => {
    if (sessionStarted) {
      await sendPlayActivityHeartbeat(questId, null, true).catch(() => undefined)
    }
  }

  for (;;) {
    if (run.cancelled) {
      await endSession()
      return emitStopped(run)
    }
    if (Date.now() >= timeoutAt) {
      await endSession()
      throw new Error('PLAY_ACTIVITY timed out before Discord confirmed completion')
    }

    let status: PlayActivityHeartbeatStatus
    try {
      status = await sendPlayActivityHeartbeat(questId, applicationId, false)
      sessionStarted = true
      consecutiveErrors = 0
    } catch (error) {
      consecutiveErrors += 1
      if (consecutiveErrors >= PLAY_ACTIVITY_MAX_CONSECUTIVE_ERRORS) {
        await endSession()
        const cause = error instanceof Error ? error.message : String(error)
        throw new Error(`PLAY_ACTIVITY heartbeat failed three times: ${cause}`)
      }
      await wait(PLAY_ACTIVITY_RETRY_DELAY_MS, run)
      if (run.cancelled) {
        await endSession()
        return emitStopped(run)
      }
      continue
    }

    if (reachedTarget(status, secondsNeeded)) {
      return confirmPlayActivity(run, questId, secondsNeeded, status)
    }

    nextHeartbeatAt = Date.now() + heartbeatIntervalSecs * 1000
    for (;;) {
      const wakeAt = Math.min(nextHeartbeatAt, nextPollAt, timeoutAt)
      await wait(wakeAt - Date.now(), run)

      if (run.cancelled) {
        await endSession()
        return emitStopped(run)
      }

      const now = Date.now()
      if (now >= timeoutAt) {
        await endSession()
        throw new Error('PLAY_ACTIVITY timed out before Discord confirmed completion')
      }

      if (now >= nextPollAt) {
        try {
          const [progress, completed] = await getQuestProgress(questId)
          consecutiveErrors = 0
          const polled: PlayActivityHeartbeatStatus = { progressSeconds: progress, completed }
          await emit('quest-progress', progressPercentage(polled, secondsNeeded))
          if (reachedTarget(polled, secondsNeeded)) {
            return confirmPlayActivity(run, questId, secondsNeeded, polled)
          }
        } catch {
          // Poll failures do not break the loop (Rust `if let Ok(...)`).
        }
        nextPollAt = Date.now() + pollingIntervalSecs * 1000
      }

      if (Date.now() >= nextHeartbeatAt) break
    }
  }
}

// ── Public starters (command entry points) ───────────────────────────────────

export function startVideoRunner(
  questId: string,
  secondsNeeded: number,
  initialProgress: number,
  speedMultiplier: number,
  heartbeatInterval: number,
): Promise<void> {
  return spawnRun('Video quest failed', run =>
    runVideo(run, questId, secondsNeeded, initialProgress, speedMultiplier, heartbeatInterval))
}

export function startStreamRunner(
  questId: string,
  streamKey: string,
  secondsNeeded: number,
  initialProgress: number,
): Promise<void> {
  return spawnRun('Stream quest failed', run =>
    runStream(run, questId, streamKey, secondsNeeded, initialProgress))
}

export function startGameHeartbeatRunner(
  questId: string,
  applicationId: string,
  secondsNeeded: number,
  initialProgress: number,
): Promise<void> {
  return spawnRun('Game heartbeat quest failed', run =>
    runGameHeartbeat(run, questId, applicationId, secondsNeeded, initialProgress))
}

export function startPlayActivityRunner(
  questId: string,
  applicationId: string,
  secondsNeeded: number,
  initialProgress: number,
  heartbeatIntervalSecs: number,
  pollingIntervalSecs: number,
): Promise<void> {
  return spawnRun('PLAY_ACTIVITY quest failed', run =>
    runPlayActivity(
      run,
      questId,
      applicationId,
      secondsNeeded,
      initialProgress,
      heartbeatIntervalSecs,
      pollingIntervalSecs,
    ))
}
