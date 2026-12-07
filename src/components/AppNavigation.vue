<script setup lang="ts">
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useI18n } from 'vue-i18n'
import { isWebPlatform } from '@/utils/platform'

export type AppTab = 'home' | 'game' | 'badges' | 'settings' | 'debug'

const props = defineProps<{
  current: AppTab
  debugEnabled: boolean
  authenticated: boolean
}>()

const emit = defineEmits<{
  navigate: [tab: AppTab]
}>()

const { t } = useI18n()

// The browser build cannot spawn local processes, so the simulator tab is desktop-only.
const isWeb = isWebPlatform()

const items: Array<{
  key: AppTab
  label: string
  authOnly?: boolean
  debugOnly?: boolean
  desktopOnly?: boolean
}> = [
  { key: 'home', label: 'nav.home' },
  { key: 'game', label: 'nav.game_simulator', desktopOnly: true },
  { key: 'badges', label: 'nav.badges', authOnly: true },
  { key: 'settings', label: 'nav.settings' },
  { key: 'debug', label: 'nav.debug', debugOnly: true },
]
</script>

<template>
  <nav class="flex min-w-0 items-center gap-1 overflow-x-auto" :aria-label="t('general.title')">
    <Button
      v-for="item in items"
      v-show="
        (!item.authOnly || props.authenticated)
        && (!item.debugOnly || props.debugEnabled)
        && (!item.desktopOnly || !isWeb)
      "
      :key="item.key"
      size="sm"
      variant="ghost"
      :aria-current="props.current === item.key ? 'page' : undefined"
      :class="cn(
        'relative shrink-0 rounded-md px-3 text-muted-foreground transition-colors',
        'hover:bg-primary/[0.055] hover:text-foreground',
        props.current === item.key && [
          'bg-primary/[0.075] text-primary hover:bg-primary/[0.1] hover:text-primary',
          'shadow-[inset_0_-2px_0_hsl(var(--primary))]',
        ],
      )"
      @click="emit('navigate', item.key)"
    >
      {{ t(item.label) }}
    </Button>
  </nav>
</template>
