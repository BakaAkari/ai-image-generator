import { describe, expect, test } from 'vitest'

import { isMaskedSecret, maskConfigSecrets, maskSecretValue, mergeConfig } from '../../src/console/config-store.js'
import type { Config } from '../../src/shared/config.js'

const live = {
  configMode: 'auto',
  logAccessApiKey: 'sk-log-ABCDEFGH1234',
  logAccessUserId: 7,
  openaiCompatibleApiKey: 'legacy-flat-key-9999',
  providerSettings: {
    openaiCompatibleApiKey: 'sk-live-0123456789abcd',
    gptOfficialApiKey: 'short',
    geminiOfficialApiKey: '',
    openaiCompatibleExtraHeaders: { 'CF-Access-Client-Secret': 'cf-secret-value-XYZ1', 'X-Plain': 'v' },
  },
  modelMappings: [{ suffix: 'a', modelId: 'm' }],
} as unknown as Config

describe('console secret masking', () => {
  test('maskSecretValue keeps a recognizable tail and is detected by isMaskedSecret', () => {
    expect(maskSecretValue('sk-live-0123456789abcd')).toBe('****...abcd')
    expect(maskSecretValue('short')).toBe('***')
    expect(maskSecretValue('')).toBe('')
    expect(isMaskedSecret(maskSecretValue('sk-live-0123456789abcd'))).toBe(true)
    expect(isMaskedSecret(maskSecretValue('short'))).toBe(true)
  })

  test('maskConfigSecrets hides every key and header value without touching the live object', () => {
    const masked = maskConfigSecrets(live)
    expect(masked.providerSettings?.openaiCompatibleApiKey).toBe('****...abcd')
    expect(masked.providerSettings?.gptOfficialApiKey).toBe('***')
    expect(masked.providerSettings?.geminiOfficialApiKey).toBe('')
    expect(masked.providerSettings?.openaiCompatibleExtraHeaders).toEqual({ 'CF-Access-Client-Secret': '****...XYZ1', 'X-Plain': '***' })
    expect((masked as any).logAccessApiKey).toBe('****...1234')
    expect((masked as any).openaiCompatibleApiKey).toBe('****...9999')
    expect((masked as any).logAccessUserId).toBe(7)
    // live config untouched
    expect(live.providerSettings?.openaiCompatibleApiKey).toBe('sk-live-0123456789abcd')
    expect(JSON.stringify(masked)).not.toContain('0123456789abcd')
    expect(JSON.stringify(masked)).not.toContain('cf-secret-value')
  })

  test('round trip: saving the masked payload back restores every real secret', () => {
    const masked = maskConfigSecrets(live)
    const merged = mergeConfig(live, { ...masked, configMode: 'simple' } as Partial<Config>)
    expect(merged.configMode).toBe('simple')
    expect(merged.providerSettings?.openaiCompatibleApiKey).toBe('sk-live-0123456789abcd')
    expect(merged.providerSettings?.gptOfficialApiKey).toBe('short')
    expect(merged.providerSettings?.openaiCompatibleExtraHeaders).toEqual(live.providerSettings?.openaiCompatibleExtraHeaders)
    expect((merged as any).logAccessApiKey).toBe('sk-log-ABCDEFGH1234')
    expect((merged as any).openaiCompatibleApiKey).toBe('legacy-flat-key-9999')
  })

  test('a genuinely new value replaces the secret; a new header key is kept verbatim', () => {
    const masked = maskConfigSecrets(live)
    const merged = mergeConfig(live, {
      ...masked,
      providerSettings: {
        ...masked.providerSettings,
        openaiCompatibleApiKey: 'sk-new-key',
        openaiCompatibleExtraHeaders: { 'CF-Access-Client-Secret': '****...XYZ1', 'X-New': 'fresh' },
      },
    } as Partial<Config>)
    expect(merged.providerSettings?.openaiCompatibleApiKey).toBe('sk-new-key')
    expect(merged.providerSettings?.openaiCompatibleExtraHeaders).toEqual({ 'CF-Access-Client-Secret': 'cf-secret-value-XYZ1', 'X-New': 'fresh' })
  })
})
