<script setup lang="ts">
import { onMounted } from 'vue'
import AccountSettings from '@/components/settings/AccountSettings.vue'
import AdvancedSettings from '@/components/settings/AdvancedSettings.vue'
import AppearanceSettings from '@/components/settings/AppearanceSettings.vue'
import AboutSettings from '@/components/settings/AboutSettings.vue'
import DiagnosticsSettings from '@/components/settings/DiagnosticsSettings.vue'
import DiscordIntegrationSettings from '@/components/settings/DiscordIntegrationSettings.vue'
import QuestBehaviorSettings from '@/components/settings/QuestBehaviorSettings.vue'
import SettingsNav from '@/components/settings/SettingsNav.vue'
import SettingsOverview from '@/components/settings/SettingsOverview.vue'
import { useSettingsNavigation } from '@/composables/useSettingsNavigation'
import { useQuestsStore } from '@/stores/quests'
import { isWebPlatform } from '@/utils/platform'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const questsStore = useQuestsStore()
const { selectedSection, setSection } = useSettingsNavigation()

// The browser build hides the sections that need a local Discord client.
const isWeb = isWebPlatform()

const emit = defineEmits<{
  'navigate-to-home': []
  'debug-unlocked': []
  'debug-disabled': []
}>()

onMounted(() => {
  questsStore.initCdpMode().catch(err => {
    console.warn('CDP init failed:', err)
  })
})
</script>

<template>
  <div class="settings-view fade-in space-y-6 select-none">
    <div class="space-y-2">
      <h2 class="text-2xl font-bold tracking-tight">{{ t('settings.title') }}</h2>
      <p class="text-sm text-muted-foreground">{{ isWeb ? t('settings.control_center_desc_web') : t('settings.control_center_desc') }}</p>
    </div>

    <SettingsOverview @select-section="setSection" />

    <div class="grid gap-6 lg:grid-cols-[220px_1fr] lg:items-start">
      <SettingsNav :selected="selectedSection" @update:selected="setSection" />

      <div class="min-w-0">
        <AccountSettings
          v-if="selectedSection === 'account'"
          @navigate-to-home="emit('navigate-to-home')"
        />
        <QuestBehaviorSettings v-else-if="selectedSection === 'quest_behavior'" />
        <DiscordIntegrationSettings v-else-if="selectedSection === 'discord_integration'" />
        <AppearanceSettings v-else-if="selectedSection === 'appearance'" />
        <DiagnosticsSettings v-else-if="selectedSection === 'diagnostics'" />
        <div v-else-if="selectedSection === 'advanced'" class="space-y-5">
          <AdvancedSettings />
        </div>
        <AboutSettings
          v-else
          @debug-unlocked="emit('debug-unlocked')"
          @debug-disabled="emit('debug-disabled')"
        />
      </div>
    </div>
  </div>
</template>
