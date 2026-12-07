import { onMounted, onUnmounted, ref, watch } from 'vue'
import { isWebPlatform } from '@/utils/platform'

const SETTINGS_SECTION_STORAGE_KEY = 'questHelper_lastSettingsSection'
const settingsSections = [
  'account',
  'quest_behavior',
  'discord_integration',
  'appearance',
  'diagnostics',
  'advanced',
  'about',
] as const

export type SettingsSection = (typeof settingsSections)[number]

/**
 * Sections that need a local Discord client or the Tauri filesystem. They are
 * hidden in the browser build, where every command behind them rejects.
 */
const desktopOnlySections: readonly SettingsSection[] = [
  'discord_integration',
  'diagnostics',
  'advanced',
]

/** Sections rendered on the current platform. */
export function availableSettingsSections(): readonly SettingsSection[] {
  if (!isWebPlatform()) return settingsSections
  return settingsSections.filter(section => !desktopOnlySections.includes(section))
}

export function isSettingsSection(value: unknown): value is SettingsSection {
  return typeof value === 'string' && (settingsSections as readonly string[]).includes(value)
}

function isAvailableSection(value: unknown): value is SettingsSection {
  return typeof value === 'string'
    && (availableSettingsSections() as readonly string[]).includes(value)
}

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function readInitialSection(): SettingsSection {
  const saved = getStorage()?.getItem(SETTINGS_SECTION_STORAGE_KEY)
  // A section saved on desktop can point at a section this build hides.
  return isAvailableSection(saved) ? saved : 'account'
}

export function persistSettingsSection(section: SettingsSection) {
  getStorage()?.setItem(SETTINGS_SECTION_STORAGE_KEY, section)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('app:open-settings-section', { detail: section }))
  }
}

export function useSettingsNavigation() {
  const selectedSection = ref<SettingsSection>(readInitialSection())

  function setSection(section: SettingsSection) {
    // Ignore deep links that target a section this build does not render.
    if (!isAvailableSection(section)) return
    selectedSection.value = section
  }

  function handleDeepLink(event: Event) {
    const section = (event as CustomEvent<unknown>).detail
    if (isAvailableSection(section)) {
      selectedSection.value = section
    }
  }

  watch(selectedSection, (section) => {
    getStorage()?.setItem(SETTINGS_SECTION_STORAGE_KEY, section)
  })

  onMounted(() => {
    window.addEventListener('app:open-settings-section', handleDeepLink)
  })

  onUnmounted(() => {
    window.removeEventListener('app:open-settings-section', handleDeepLink)
  })

  return {
    selectedSection,
    setSection,
  }
}
