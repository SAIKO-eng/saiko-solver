/**
 * Copy keys for the manual token form.
 *
 * The same disclosure renders three different situations, and each needs its
 * own wording:
 *
 * - **Local desktop client** — automatic extraction and CDP both exist, so
 *   manual entry is the advanced fallback.
 * - **Browser** — no client at all, so manual entry leads; the token is also
 *   described as staying in the browser.
 * - **Native without a client (Android)** — manual entry leads, but the token
 *   is held by the app rather than a browser, so the browser wording would be
 *   wrong.
 *
 * Returns i18n keys rather than translated text so the caller keeps using its
 * own `t()` and stays reactive to locale switches.
 */
import { hasLocalDiscordClient, isWebPlatform } from './platform'

export interface ManualLoginCopy {
  titleKey: string
  descKey: string
}

export function manualLoginCopy(): ManualLoginCopy {
  if (hasLocalDiscordClient()) {
    return {
      titleKey: 'settings.advanced_login_method',
      descKey: 'settings.advanced_login_desc',
    }
  }
  return {
    titleKey: 'auth.manual_login_title',
    descKey: isWebPlatform() ? 'auth.manual_login_desc' : 'auth.manual_login_desc_native',
  }
}
