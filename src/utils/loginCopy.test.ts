import { beforeEach, describe, expect, it, vi } from 'vitest'
import { manualLoginCopy } from './loginCopy'

const mocks = vi.hoisted(() => ({
  hasLocalDiscordClient: vi.fn(),
  isWebPlatform: vi.fn(),
}))

vi.mock('./platform', () => ({
  hasLocalDiscordClient: mocks.hasLocalDiscordClient,
  isWebPlatform: mocks.isWebPlatform,
}))

describe('manualLoginCopy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('calls manual entry an advanced fallback when a local client exists', () => {
    mocks.hasLocalDiscordClient.mockReturnValue(true)
    mocks.isWebPlatform.mockReturnValue(false)

    expect(manualLoginCopy()).toEqual({
      titleKey: 'settings.advanced_login_method',
      descKey: 'settings.advanced_login_desc',
    })
  })

  it('leads with token entry in the browser and uses the browser wording', () => {
    mocks.hasLocalDiscordClient.mockReturnValue(false)
    mocks.isWebPlatform.mockReturnValue(true)

    expect(manualLoginCopy()).toEqual({
      titleKey: 'auth.manual_login_title',
      descKey: 'auth.manual_login_desc',
    })
  })

  it('leads with token entry on a native build without a client', () => {
    // Android: no local Discord client, but the token is held by the app rather
    // than by a browser tab, so the browser wording would be wrong.
    mocks.hasLocalDiscordClient.mockReturnValue(false)
    mocks.isWebPlatform.mockReturnValue(false)

    expect(manualLoginCopy()).toEqual({
      titleKey: 'auth.manual_login_title',
      descKey: 'auth.manual_login_desc_native',
    })
  })
})
