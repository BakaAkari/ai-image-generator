import { describe, expect, it, vi } from 'vitest'

import { registerConsoleService } from '../../src/console/service.js'

describe('aka-tools console listeners', () => {
  it('every listener requires authority 4 (plugin-auth treats a missing authority as public)', async () => {
    const registered = new Map<string, { listener: Function; options?: { authority?: number } }>()
    const ctx = {
      console: {
        addListener: (name: string, listener: Function, options?: { authority?: number }) => registered.set(name, { listener, options }),
      },
    } as any

    registerConsoleService({
      ctx,
      logger: { warn: vi.fn(), info: vi.fn() } as any,
      catalog: { current: null, billingInfo: null } as any,
      getConfig: () => ({ modelMappings: [], styles: [], providerSettings: { openaiCompatibleApiKey: 'sk-live-0123456789abcd' } } as any),
      refreshCatalog: async () => {},
      writeConfig: async () => {},
      applyConfig: async () => {},
      mergeConfig: (current: any) => current,
      service: { getModelUsageStats: async () => ({}), getOverviewStats: async () => ({}) } as any,
    })

    expect(registered.size).toBeGreaterThanOrEqual(5)
    for (const [name, entry] of registered) {
      expect(entry.options?.authority, `${name} must require authority 4`).toBe(4)
    }
  })

  it('get-state never returns raw API keys', async () => {
    const registered = new Map<string, Function>()
    const ctx = { console: { addListener: (name: string, listener: Function) => registered.set(name, listener) } } as any
    registerConsoleService({
      ctx,
      logger: { warn: vi.fn(), info: vi.fn() } as any,
      catalog: { current: null, billingInfo: null } as any,
      getConfig: () => ({
        modelMappings: [],
        styles: [],
        logAccessApiKey: 'sk-log-ABCDEFGH1234',
        providerSettings: { openaiCompatibleApiKey: 'sk-live-0123456789abcd', openaiCompatibleExtraHeaders: { 'X-Auth': 'header-secret-7777' } },
      } as any),
      refreshCatalog: async () => {},
      writeConfig: async () => {},
      applyConfig: async () => {},
      mergeConfig: (current: any) => current,
    })
    const state = await registered.get('image-generator/get-state')!()
    const json = JSON.stringify(state)
    expect(json).not.toContain('sk-live-0123456789abcd')
    expect(json).not.toContain('sk-log-ABCDEFGH1234')
    expect(json).not.toContain('header-secret-7777')
    expect(state.config.providerSettings.openaiCompatibleApiKey).toBe('****...abcd')
  })
})
