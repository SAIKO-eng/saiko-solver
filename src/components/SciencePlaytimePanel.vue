<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import {
  ChevronDown,
  ChevronUp,
  Fingerprint,
  FolderOpen,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Timer,
} from 'lucide-vue-next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import SettingsSectionCard from '@/components/settings/SettingsSectionCard.vue'
import SettingsSwitch from '@/components/settings/SettingsSwitch.vue'
import { useQuestsStore } from '@/stores/quests'
import { commandErrorMessage } from '@/utils/commandError'

interface SciencePlaytimeStatus {
  running: boolean
  total: number
  processed: number
  failed: number
  hours: number
  started_at_ms: number | null
  finished_at_ms: number | null
  last_server_code: number | null
  last_error: string | null
}

interface SciencePlaytimeConfig {
  usedGamesCount: number
  totalGamesClaimed: number
  totalHoursClaimed: number
  fingerprintSet: boolean
  fingerprintPreview: string | null
  hasCookie: boolean
  hasAnalyticsToken: boolean
}

const emptyStatus: SciencePlaytimeStatus = {
  running: false,
  total: 0,
  processed: 0,
  failed: 0,
  hours: 0,
  started_at_ms: null,
  finished_at_ms: null,
  last_server_code: null,
  last_error: null,
}

const emptyConfig: SciencePlaytimeConfig = {
  usedGamesCount: 0,
  totalGamesClaimed: 0,
  totalHoursClaimed: 0,
  fingerprintSet: false,
  fingerprintPreview: null,
  hasCookie: false,
  hasAnalyticsToken: false,
}

const hours = ref<number>(1)
const gamesLimit = ref<number | null>(null)
const rotateGames = ref(true)
const status = ref<SciencePlaytimeStatus>({ ...emptyStatus })
const config = ref<SciencePlaytimeConfig>({ ...emptyConfig })
const showAdvanced = ref(false)
const exePathOrPid = ref('')
const manualFingerprint = ref('')
const cookieInput = ref('')
const busy = ref(false)
const configBusy = ref(false)
const notice = ref<string | null>(null)
const error = ref<string | null>(null)
const questsStore = useQuestsStore()

let timer: ReturnType<typeof setInterval> | null = null

const isWindows = computed(() => /win/i.test(navigator.userAgent))

const percent = computed(() => {
  if (!status.value.total) {
    return 0
  }
  return Math.min(100, Math.round((status.value.processed / status.value.total) * 100))
})

const summary = computed(() => {
  const current = status.value
  if (current.running) {
    const label = current.hours < 0.05
      ? `${Math.round(current.hours * 60)}m`
      : `${current.hours}h`
    return `${current.processed}/${current.total} games · ${label} each`
  }
  if (current.total === 0) {
    return 'Idle'
  }
  return `${current.processed}/${current.total} games sent · ${current.failed} failed`
})

const formattedClaimedHours = computed(() => {
  const total = config.value.totalHoursClaimed
  if (total <= 0) return '0'
  if (total < 1) return total.toFixed(2)
  return Number.isInteger(total) ? String(total) : total.toFixed(1)
})

function startPolling() {
  if (timer) {
    return
  }
  timer = setInterval(refresh, 1000)
}

function stopPolling() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

async function loadConfig() {
  try {
    config.value = await invoke<SciencePlaytimeConfig>('get_science_playtime_config')
  } catch {
    // User may not be authenticated yet.
  }
}

async function refresh() {
  try {
    const next = await invoke<SciencePlaytimeStatus>('get_science_playtime_status')
    const wasRunning = status.value.running
    status.value = next
    if (wasRunning && !next.running) {
      stopPolling()
      await loadConfig()
    }
  } catch (cause) {
    error.value = commandErrorMessage(cause)
    stopPolling()
  }
}

function setPresetHours(value: number) {
  hours.value = value
}

async function start() {
  if (questsStore.safeMode) {
    error.value = 'Safe Mode is enabled. Disable it in Settings → Quest Behavior before starting.'
    return
  }
  busy.value = true
  error.value = null
  notice.value = null
  try {
    const parsedLimit = Number(gamesLimit.value)
    await invoke('start_science_playtime', {
      hours: Number(hours.value) || 0,
      gamesLimit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : null,
      rotateGames: rotateGames.value,
    })
    await refresh()
    startPolling()
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function cancel() {
  busy.value = true
  try {
    await invoke('cancel_science_playtime')
    await refresh()
    await loadConfig()
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  } finally {
    busy.value = false
  }
}

async function browseExecutable() {
  try {
    const selected = await open({
      multiple: false,
      directory: false,
      title: 'Select a Windows game executable (.exe)',
      filters: [{ name: 'Executable', extensions: ['exe'] }],
    })
    if (typeof selected === 'string') {
      exePathOrPid.value = selected
    }
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  }
}

async function generateFingerprint() {
  if (!exePathOrPid.value.trim()) {
    error.value = 'Enter an .exe path or running PID first.'
    return
  }
  configBusy.value = true
  error.value = null
  notice.value = null
  try {
    config.value = await invoke<SciencePlaytimeConfig>('generate_science_fingerprint', {
      pathOrPid: exePathOrPid.value.trim(),
    })
    notice.value = 'Executable fingerprint generated and saved for this account.'
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  } finally {
    configBusy.value = false
  }
}

async function saveManualFingerprint() {
  configBusy.value = true
  error.value = null
  notice.value = null
  try {
    config.value = await invoke<SciencePlaytimeConfig>('set_science_fingerprint', {
      fingerprint: manualFingerprint.value.trim(),
    })
    notice.value = manualFingerprint.value.trim()
      ? 'Fingerprint saved.'
      : 'Fingerprint cleared.'
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  } finally {
    configBusy.value = false
  }
}

async function clearFingerprint() {
  manualFingerprint.value = ''
  await saveManualFingerprint()
}

async function applyCookie() {
  configBusy.value = true
  error.value = null
  notice.value = null
  try {
    config.value = await invoke<SciencePlaytimeConfig>('set_science_cookie', {
      cookie: cookieInput.value.trim(),
    })
    notice.value = cookieInput.value.trim()
      ? 'Cookie updated in memory for this session.'
      : 'Cookie cleared.'
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  } finally {
    configBusy.value = false
  }
}

async function clearCookie() {
  cookieInput.value = ''
  await applyCookie()
}

async function refreshAuth() {
  configBusy.value = true
  error.value = null
  notice.value = null
  try {
    config.value = await invoke<SciencePlaytimeConfig>('refresh_science_auth')
    notice.value = 'Analytics token refreshed.'
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  } finally {
    configBusy.value = false
  }
}

async function resetUsedGames() {
  configBusy.value = true
  error.value = null
  notice.value = null
  try {
    config.value = await invoke<SciencePlaytimeConfig>('reset_science_used_games')
    notice.value = 'Used games history cleared.'
  } catch (cause) {
    error.value = commandErrorMessage(cause)
  } finally {
    configBusy.value = false
  }
}

onMounted(async () => {
  await Promise.all([refresh(), loadConfig()])
  if (status.value.running) {
    if (questsStore.safeMode) {
      await cancel()
    } else {
      startPolling()
    }
  }
})

// Enabling Safe Mode while an injection is running must stop it, not just
// disable the button for the next run.
watch(() => questsStore.safeMode, (enabled) => {
  if (enabled && status.value.running) {
    void cancel()
  }
})

onBeforeUnmount(stopPolling)
</script>

<template>
  <SettingsSectionCard
    title="Badge & Science Playtime Spoofer"
    description="Sends launch_game and running_game_heartbeat analytics events to /api/v9/science to credit Game Time and Games Played badges. Runs independently from quest tasks; Discord updates badges on its 1–2 day analytics cycle."
    :icon="Timer"
  >
    <div class="space-y-4">
      <div
        v-if="questsStore.safeMode"
        class="flex items-start gap-2.5 rounded-lg border border-amber-500/25 bg-amber-500/5 px-4 py-3 text-sm"
      >
        <ShieldCheck class="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div class="min-w-0">
          <p class="font-medium">Disabled by Safe Mode</p>
          <p class="mt-1 text-muted-foreground">
            Science playtime injection is turned off because it fabricates activity Discord can detect.
            Turn off Safe Mode in Settings → Quest Behavior only if you accept the account risk.
          </p>
        </div>
      </div>

      <!-- Session & persisted totals -->
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <Badge variant="outline">
          {{ config.totalGamesClaimed }} games claimed
        </Badge>
        <Badge variant="outline">
          {{ formattedClaimedHours }}h total claimed
        </Badge>
        <Badge variant="outline">
          {{ config.usedGamesCount }} rotated
        </Badge>
        <Badge :variant="config.fingerprintSet ? 'secondary' : 'outline'">
          Fingerprint: {{ config.fingerprintSet ? 'Set' : 'Not set' }}
        </Badge>
        <Badge v-if="config.hasCookie" variant="secondary">
          Cookie: Active in memory
        </Badge>
      </div>

      <!-- Quick presets -->
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-xs font-medium text-muted-foreground">Presets:</span>
        <Button
          variant="outline"
          size="sm"
          :disabled="status.running || questsStore.safeMode"
          @click="setPresetHours(0.0167)"
        >
          1m (Games Played)
        </Button>
        <Button
          variant="outline"
          size="sm"
          :disabled="status.running || questsStore.safeMode"
          @click="setPresetHours(1)"
        >
          1h
        </Button>
        <Button
          variant="outline"
          size="sm"
          :disabled="status.running || questsStore.safeMode"
          @click="setPresetHours(5)"
        >
          5h
        </Button>
        <Button
          variant="outline"
          size="sm"
          :disabled="status.running || questsStore.safeMode"
          @click="setPresetHours(24)"
        >
          24h
        </Button>
      </div>

      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label class="space-y-1.5 text-sm">
          <span class="font-medium">Hours per game</span>
          <input
            v-model.number="hours"
            type="number"
            min="0"
            step="any"
            :disabled="status.running || questsStore.safeMode"
            class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm disabled:opacity-50"
          />
        </label>

        <label class="space-y-1.5 text-sm">
          <span class="font-medium">Game limit</span>
          <input
            v-model.number="gamesLimit"
            type="number"
            min="1"
            placeholder="all detectable games"
            :disabled="status.running || questsStore.safeMode"
            class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm disabled:opacity-50"
          />
        </label>
      </div>

      <div class="flex items-center justify-between gap-4 rounded-lg border border-border/60 px-3.5 py-2.5">
        <div class="min-w-0">
          <p class="text-sm font-medium">Skip previously claimed games</p>
          <p class="text-xs text-muted-foreground">
            Prefers unused games first and rotates through previously claimed ones only when needed.
          </p>
        </div>
        <SettingsSwitch
          v-model="rotateGames"
          :disabled="status.running || questsStore.safeMode"
        />
      </div>

      <div class="space-y-2">
        <div class="flex items-center justify-between text-sm">
          <span>{{ summary }}</span>
          <span v-if="status.total > 0" class="text-muted-foreground">{{ percent }}%</span>
        </div>
        <Progress :model-value="percent" />
      </div>

      <p
        v-if="status.last_error"
        class="text-sm text-destructive"
      >
        {{ status.last_error }}
      </p>
      <p
        v-else-if="error"
        class="text-sm text-destructive"
      >
        {{ error }}
      </p>
      <p
        v-else-if="notice"
        class="text-sm text-muted-foreground"
      >
        {{ notice }}
      </p>
      <p
        v-else-if="status.last_server_code"
        class="text-sm text-muted-foreground"
      >
        Last server response: HTTP {{ status.last_server_code }}
      </p>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex gap-2">
          <Button
            v-if="!status.running"
            :disabled="busy || questsStore.safeMode"
            @click="start"
          >
            Start
          </Button>
          <Button
            v-else
            variant="destructive"
            :disabled="busy"
            @click="cancel"
          >
            Stop
          </Button>
        </div>

        <Button
          variant="outline"
          size="sm"
          @click="showAdvanced = !showAdvanced"
        >
          <Fingerprint class="mr-2 h-4 w-4" />
          Fingerprint & Auth
          <ChevronUp v-if="showAdvanced" class="ml-1.5 h-4 w-4" />
          <ChevronDown v-else class="ml-1.5 h-4 w-4" />
        </Button>
      </div>

      <!-- Optional Fingerprint, Cookie & Rotation controls -->
      <div
        v-if="showAdvanced"
        class="space-y-4 rounded-lg border border-border/60 bg-secondary/20 p-4"
      >
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="flex items-center gap-1.5 text-sm font-medium">
              <Fingerprint class="h-4 w-4" />
              Executable Fingerprint (optional)
            </span>
            <span v-if="config.fingerprintPreview" class="font-mono text-xs text-muted-foreground">
              {{ config.fingerprintPreview }}
            </span>
          </div>
          <p class="text-xs text-muted-foreground">
            Tied to your account and Windows machine. Helps credit Games Played badges; generates natively without spawning external scripts.
          </p>

          <div v-if="isWindows" class="flex flex-wrap gap-2">
            <input
              v-model="exePathOrPid"
              type="text"
              placeholder="C:\Path\To\Game.exe or running PID"
              :disabled="configBusy || status.running"
              class="h-9 min-w-[200px] flex-1 rounded-md border border-input bg-background px-3 text-xs"
            />
            <Button
              variant="outline"
              size="sm"
              :disabled="configBusy || status.running"
              @click="browseExecutable"
            >
              <FolderOpen class="mr-1.5 h-3.5 w-3.5" />
              Browse
            </Button>
            <Button
              variant="secondary"
              size="sm"
              :disabled="configBusy || status.running"
              @click="generateFingerprint"
            >
              Generate
            </Button>
          </div>

          <div class="flex flex-wrap gap-2">
            <input
              v-model="manualFingerprint"
              type="text"
              placeholder="Or paste executable_fingerprint manually"
              :disabled="configBusy || status.running"
              class="h-9 min-w-[200px] flex-1 rounded-md border border-input bg-background px-3 font-mono text-xs"
            />
            <Button
              variant="outline"
              size="sm"
              :disabled="configBusy || status.running"
              @click="saveManualFingerprint"
            >
              Save
            </Button>
            <Button
              v-if="config.fingerprintSet"
              variant="outline"
              size="sm"
              :disabled="configBusy || status.running"
              @click="clearFingerprint"
            >
              Clear
            </Button>
          </div>
        </div>

        <div class="space-y-2 border-t border-border/60 pt-3">
          <span class="flex items-center gap-1.5 text-sm font-medium">
            <KeyRound class="h-4 w-4" />
            cf_clearance Cookie (optional, memory only)
          </span>
          <p class="text-xs text-muted-foreground">
            Only needed if Discord/Cloudflare returns HTTP 403. Paste the Cookie header from a /science request; it is never saved to disk.
          </p>
          <div class="flex flex-wrap gap-2">
            <input
              v-model="cookieInput"
              type="password"
              placeholder="cf_clearance=..."
              :disabled="configBusy || status.running"
              class="h-9 min-w-[200px] flex-1 rounded-md border border-input bg-background px-3 font-mono text-xs"
            />
            <Button
              variant="outline"
              size="sm"
              :disabled="configBusy || status.running"
              @click="applyCookie"
            >
              Apply
            </Button>
            <Button
              v-if="config.hasCookie"
              variant="outline"
              size="sm"
              :disabled="configBusy || status.running"
              @click="clearCookie"
            >
              Clear
            </Button>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <Button
            variant="outline"
            size="sm"
            :disabled="configBusy || status.running"
            @click="refreshAuth"
          >
            <RefreshCw class="mr-1.5 h-3.5 w-3.5" />
            Refresh Analytics Token
          </Button>
          <Button
            variant="outline"
            size="sm"
            :disabled="configBusy || status.running || config.usedGamesCount === 0"
            @click="resetUsedGames"
          >
            <RotateCcw class="mr-1.5 h-3.5 w-3.5" />
            Reset Rotated Games ({{ config.usedGamesCount }})
          </Button>
        </div>
      </div>
    </div>
  </SettingsSectionCard>
</template>
