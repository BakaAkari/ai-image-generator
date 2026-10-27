import { describe, expect, test } from 'vitest'

import {
  computeSettlementCost,
  estimateReservationCost,
  resolveActualRoutingRatio,
} from '../../src/service/generation-pricing.js'
import { GenerationPricingUnavailableError } from '../../src/shared/billing.js'
import type { Config } from '../../src/shared/config.js'
import type { ModelMappingConfig } from '../../src/shared/types.js'

// 6.76 × 10 × 1.0 = 67.6 积分 / USD
const baseConfig = {
  configMode: 'auto',
  usdToRmb: 6.76,
  creditsPerCny: 10,
  pricingMarkupPercent: 0,
  quotaPerUnit: 500000,
  perTokenEstimateTokens: 2000,
  modelMappings: [],
} as unknown as Config

const catalog = {
  models: [
    { id: 'grok-imagine-image', pricing: { type: 'per-call', pricePerCall: 0.2, enableGroups: ['default', 'vip'] } },
    { id: 'gemini-img', pricing: { type: 'per-token', tokenRatio: 1, completionRatio: 1 } },
  ],
  groupRatio: { default: 1, vip: 0.5, 'Cheap-Route': 0.07 },
}

const mapping: ModelMappingConfig = { suffix: 'grok', modelId: 'grok-imagine-image', creditCostPerImage: 3 } as ModelMappingConfig

describe('estimateReservationCost (bridge / orchestrator shared pre-auth)', () => {
  test('auto mode: per-call upper bound = pricePerCall × max enable_groups ratio, scaled by numImages', () => {
    const cost = estimateReservationCost({ config: baseConfig, catalog, modelId: 'grok-imagine-image', mapping, numImages: 2 })
    // 0.2 USD × 1 (max of default=1, vip=0.5) × 67.6 = 13.52 / image
    expect(cost.creditCostPerImage).toBeCloseTo(13.52, 2)
    expect(cost.totalCredits).toBeCloseTo(27.04, 2)
    expect(cost.numImages).toBe(2)
    expect(cost.costSource).toBe('post-generation')
    expect(cost.modelSuffix).toBe('grok')
  })

  test('simple mode: mapping.creditCostPerImage short-circuits the catalog', () => {
    const cost = estimateReservationCost({
      config: { ...baseConfig, configMode: 'simple' } as Config,
      catalog: null,
      modelId: 'grok-imagine-image',
      mapping,
      numImages: 3,
    })
    expect(cost.costSource).toBe('model-fixed')
    expect(cost.creditCostPerImage).toBe(3)
    expect(cost.totalCredits).toBe(9)
  })

  test('auto mode with empty catalog fails closed when requireCatalogForAuto is set', () => {
    expect(() => estimateReservationCost({
      config: baseConfig,
      catalog: { models: [] },
      modelId: 'grok-imagine-image',
      mapping,
      numImages: 1,
      requireCatalogForAuto: true,
    })).toThrow(GenerationPricingUnavailableError)
  })

  test('never returns the legacy flat 200-credit placeholder for a priced model', () => {
    const cost = estimateReservationCost({ config: baseConfig, catalog, modelId: 'grok-imagine-image', mapping, numImages: 1 })
    expect(cost.creditCostPerImage).not.toBe(200)
  })
})

describe('computeSettlementCost (bridge / orchestrator shared settlement)', () => {
  test('simple mode settles at the fixed mapping price regardless of usage / log source', async () => {
    const result = await computeSettlementCost({
      config: { ...baseConfig, configMode: 'simple' } as Config,
      catalog,
      modelId: 'grok-imagine-image',
      mapping,
      usage: { totalTokens: 9999, inputTokens: null, outputTokens: null },
      routingGroup: 'vip',
      requestId: 'req-1',
      logCredentials: { apiBase: 'https://x', apiKey: 'k', userId: 1 },
      logQuotaLookup: async () => ({ quota: 7647 }),
    })
    expect(result.settleKind).toBe('fixed')
    expect(result.actualCost).toBe(3)
  })

  test('auto mode prefers the log source quota: quota / quotaPerUnit → credits', async () => {
    const result = await computeSettlementCost({
      config: baseConfig,
      catalog,
      modelId: 'grok-imagine-image',
      mapping,
      usage: { totalTokens: null },
      routingGroup: 'vip',
      requestId: 'req-1',
      logCredentials: { apiBase: 'https://x', apiKey: 'k', userId: 1 },
      logQuotaLookup: async () => ({ quota: 7647 }),
    })
    expect(result.settleKind).toBe('log')
    // 7647 / 500000 = 0.015294 USD × 67.6 = 1.0339
    expect(result.actualCost).toBeCloseTo(1.0339, 3)
  })

  test('auto mode falls back to the formula chain using the actual routing group ratio', async () => {
    const result = await computeSettlementCost({
      config: baseConfig,
      catalog,
      modelId: 'grok-imagine-image',
      mapping,
      usage: { totalTokens: null },
      routingGroup: 'Cheap-Route',
      requestId: null,
      logCredentials: null,
    })
    expect(result.settleKind).toBe('formula')
    expect(result.actualRatio).toBe(0.07)
    // 0.2 × 0.07 × 67.6 = 0.9464
    expect(result.actualCost).toBeCloseTo(0.9464, 3)
  })

  test('log lookup failure is reported and does not break settlement', async () => {
    let reported: unknown = null
    const result = await computeSettlementCost({
      config: baseConfig,
      catalog,
      modelId: 'grok-imagine-image',
      mapping,
      usage: { totalTokens: null },
      routingGroup: null,
      requestId: 'req-2',
      logCredentials: { apiBase: 'https://x', apiKey: 'k', userId: 1 },
      logQuotaLookup: async () => { throw new Error('boom') },
      onLogLookupError: err => { reported = err },
    })
    expect(reported).toBeInstanceOf(Error)
    expect(result.settleKind).toBe('formula')
  })
})

describe('resolveActualRoutingRatio', () => {
  test('header hit > override > default > 1', () => {
    const map = { default: 2, A: 0.5 }
    expect(resolveActualRoutingRatio('A', map, 9)).toBe(0.5)
    expect(resolveActualRoutingRatio('missing', map, 9)).toBe(9)
    expect(resolveActualRoutingRatio('missing', map, undefined)).toBe(2)
    expect(resolveActualRoutingRatio(null, undefined, undefined)).toBe(1)
  })
})
