/**
 * 生成计价共享实现：预授权估价 + 后生成结算。
 *
 * 命令 / 向导（编排器）与 ChatLuna / YesImBot 桥接必须走同一套口径：
 *   - 预扣：simple 模式按映射固定积分；auto 模式按目录上界（enable_groups 最高倍率 × 单价）。
 *   - 结算：simple 固定积分 → 日志真源（/api/log/self quota）→ 公式链（实际路由倍率）。
 *
 * 本模块只做纯计算（日志真源查询除外），不接触 UserManager。
 */

import type { Config } from '../shared/config.js'
import type { CatalogModelForPricing, GenerationCost } from '../shared/billing.js'
import {
  computeActualSupplierCredits,
  computePostGenerationCost,
  computeUpperBoundSupplierCredits,
  GenerationPricingUnavailableError,
  resolveMappingFixedCost,
  roundCredits,
} from '../shared/billing.js'
import type { ModelMappingConfig } from '../shared/types.js'
import { queryLogQuotaByRequestId } from '../services/log-quota.js'
import type { LogAccessCredentials, LogQuotaResult } from '../services/log-quota.js'

/** 计价所需的目录快照宽度（不依赖完整 ImageCatalogService）。 */
export interface PricingCatalogSnapshot {
  models: CatalogModelForPricing[]
  groupRatio?: Record<string, number>
}

/**
 * 解析模型有效的 ratioOverride：mapping.ratioOverride > undefined。
 * undefined 表示无覆盖，交由 resolveActualRoutingRatio / computeUpperBoundSupplierCredits 按表兜底。
 */
export function resolveEffectiveRatioOverride(mapping: ModelMappingConfig | undefined): number | undefined {
  const override = mapping?.ratioOverride
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override
  return undefined
}

/**
 * 解析实际路由分组倍率（结算路径）：
 *   1. x-routing-group 响应头命中 groupRatioMap → 表值
 *   2. ratioOverride → 覆盖值
 *   3. groupRatioMap.default
 *   4. 1
 */
export function resolveActualRoutingRatio(
  routingGroup: string | null | undefined,
  groupRatioMap: Record<string, number> | undefined,
  ratioOverride: number | undefined,
): number {
  if (routingGroup && groupRatioMap) {
    const direct = groupRatioMap[routingGroup]
    if (typeof direct === 'number' && Number.isFinite(direct) && direct >= 0) return direct
  }
  if (typeof ratioOverride === 'number' && Number.isFinite(ratioOverride) && ratioOverride > 0) {
    return ratioOverride
  }
  if (groupRatioMap) {
    const def = groupRatioMap['default']
    if (typeof def === 'number' && Number.isFinite(def) && def >= 0) return def
  }
  return 1
}

/** 动态倍率预估价（单张）：ratioOverride 优先，否则 enable_groups 表上界。 */
export function estimatePreGenerationCostWithDynamicUpper(
  modelId: string,
  config: Config,
  catalogModels: CatalogModelForPricing[],
  groupRatioMap: Record<string, number> | undefined,
  ratioOverride: number | undefined,
): GenerationCost {
  const supplierCredits = computeUpperBoundSupplierCredits(
    modelId,
    catalogModels,
    groupRatioMap,
    1,
    ratioOverride,
    { quotaPerUnit: config.quotaPerUnit, perTokenEstimate: config.perTokenEstimateTokens },
  )
  const totalCredits = computePostGenerationCost(supplierCredits, config)
  return {
    totalCredits,
    creditCostPerImage: totalCredits,
    numImages: 1,
    modelId,
    costSource: 'post-generation',
  }
}

export interface EstimateReservationCostParams {
  config: Config
  catalog: PricingCatalogSnapshot | null | undefined
  modelId: string
  mapping: ModelMappingConfig | undefined
  numImages: number
  /** modelId 为空时的兜底（历史 bridge 口径）；不提供则抛 GenerationPricingUnavailableError。 */
  fallback?: GenerationCost
  /** auto 模式且目录为空时是否拒绝（桥接 fail-closed）；编排器自行在外层检查目录。 */
  requireCatalogForAuto?: boolean
}

/**
 * 预授权估价（按张数缩放）。与编排器「积分预授权」块口径一致：
 *   simple 固定积分 → auto 目录上界 → fallback。
 */
export function estimateReservationCost(params: EstimateReservationCostParams): GenerationCost {
  const { config, catalog, modelId, mapping, fallback, requireCatalogForAuto } = params
  const numImages = Math.max(1, Math.floor(params.numImages || 1))
  const catalogModels = catalog?.models ?? []
  const mappingFixedCost = resolveMappingFixedCost(mapping, config.configMode)

  let base: GenerationCost
  if (mappingFixedCost != null) {
    base = { totalCredits: mappingFixedCost, creditCostPerImage: mappingFixedCost, numImages: 1, modelId, costSource: 'model-fixed' }
  } else if (modelId) {
    if (requireCatalogForAuto && catalogModels.length === 0) {
      throw new GenerationPricingUnavailableError('模型目录尚未就绪，请稍后重试')
    }
    base = estimatePreGenerationCostWithDynamicUpper(
      modelId,
      config,
      catalogModels,
      catalog?.groupRatio,
      resolveEffectiveRatioOverride(mapping),
    )
  } else if (fallback) {
    return fallback
  } else {
    throw new GenerationPricingUnavailableError('无法确定计价模型（缺少模型映射）')
  }

  return {
    ...base,
    totalCredits: roundCredits(base.totalCredits * numImages),
    creditCostPerImage: roundCredits(base.totalCredits),
    numImages,
    ...(mapping?.suffix ? { modelSuffix: mapping.suffix } : {}),
  }
}

export interface SettlementUsage {
  totalTokens: number | null
  inputTokens?: number | null
  outputTokens?: number | null
}

export interface ComputeSettlementCostParams {
  config: Config
  catalog: PricingCatalogSnapshot | null | undefined
  modelId: string
  mapping: ModelMappingConfig | undefined
  usage: SettlementUsage
  routingGroup: string | null | undefined
  requestId: string | null | undefined
  logCredentials?: LogAccessCredentials | null
  onLogLookupError?: (error: unknown) => void
  /** 测试注入：默认 queryLogQuotaByRequestId。 */
  logQuotaLookup?: (creds: LogAccessCredentials, requestId: string) => Promise<LogQuotaResult | null>
}

export interface SettlementComputation {
  /** 单张实际成本（积分，4dp）；传给 settleReservation.evidence.actualCost。 */
  actualCost: number
  supplierCredits: number
  settleKind: 'fixed' | 'log' | 'formula'
  actualRatio: number
  settleOverride: number | undefined
  logSourceQuota: number | null
  quotaPerUnit: number
  pricingType: string
}

/**
 * 后生成结算成本：simple 固定积分 → 日志真源 → 公式链（实际路由倍率）。
 * 与编排器「settlement-audit」块口径一致。
 */
export async function computeSettlementCost(params: ComputeSettlementCostParams): Promise<SettlementComputation> {
  const { config, catalog, modelId, mapping, usage, routingGroup, requestId, logCredentials } = params
  const catalogModels = catalog?.models ?? []
  const groupRatioMap = catalog?.groupRatio
  const settleOverride = resolveEffectiveRatioOverride(mapping)
  const actualRatio = resolveActualRoutingRatio(routingGroup, groupRatioMap, settleOverride)
  const quotaPerUnit = typeof config.quotaPerUnit === 'number' && Number.isFinite(config.quotaPerUnit) && config.quotaPerUnit > 0
    ? config.quotaPerUnit
    : 500000
  const pricingType = catalogModels.find(m => m.id === modelId)?.pricing?.type ?? 'unknown'

  const settleFixedCost = resolveMappingFixedCost(mapping, config.configMode)
  if (settleFixedCost != null) {
    return {
      actualCost: settleFixedCost,
      supplierCredits: settleFixedCost,
      settleKind: 'fixed',
      actualRatio,
      settleOverride,
      logSourceQuota: null,
      quotaPerUnit,
      pricingType,
    }
  }

  let logSourceQuota: number | null = null
  if (logCredentials && requestId) {
    try {
      const looked = await (params.logQuotaLookup ?? queryLogQuotaByRequestId)(logCredentials, requestId)
      if (looked && Number.isFinite(looked.quota) && looked.quota >= 0) {
        logSourceQuota = looked.quota
      }
    } catch (error) {
      params.onLogLookupError?.(error)
    }
  }

  const supplierCredits = logSourceQuota != null
    ? logSourceQuota / quotaPerUnit
    : computeActualSupplierCredits(
      modelId,
      usage.totalTokens,
      catalogModels,
      actualRatio,
      usage.inputTokens ?? null,
      usage.outputTokens ?? null,
      config.quotaPerUnit,
    )
  const actualCost = computePostGenerationCost(supplierCredits, config, { round: false })

  return {
    actualCost,
    supplierCredits,
    settleKind: logSourceQuota != null ? 'log' : 'formula',
    actualRatio,
    settleOverride,
    logSourceQuota,
    quotaPerUnit,
    pricingType,
  }
}
