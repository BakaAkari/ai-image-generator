/**
 * 契约注册表 —— 供应商 + 协议 + 操作 + 模型 ID → 具体契约。
 *
 * 匹配规则：
 * 1. supplier + protocol + operation 必须完全一致；
 * 2. contract.modelIds='*' 匹配任何模型；否则要求 modelId ∈ modelIds；
 * 3. 更具体的模型清单优先于 '*'；
 * 4. 找不到匹配时返回 fail-closed reason，调用方必须阻止请求。
 */

import type {
  ContractOperation,
  ContractProtocol,
  ContractResolveInput,
  ContractResolveResult,
  ContractSupplier,
  ImageContract,
} from './types.js'

// ---------------------------------------------------------------------------
// 契约定义
// ---------------------------------------------------------------------------

/**
 * 云雾 GPT Image 2 文生图 —— 官方 Apifox 契约 5427167/447792717。
 *
 * 固定 size 与自定义 size 见 Apifox description，`n` 服务端上限为 10
 * （产品层面在协议层保留至 4）。响应形态 data[].url / data[].b64_json / usage，
 * Apifox 中的 chat completions schema 已确认为文档误填。
 */
const NEWAPI_OPENAI_GPT_IMAGE_2_GENERATE: ImageContract = {
  id: 'newapi.openai.gpt-image-2.generate',
  supplier: 'newapi',
  protocol: 'openai',
  operation: 'text-to-image',
  endpoint: '/v1/images/generations',
  method: 'POST',
  modelIds: ['gpt-image-2'],
  label: 'newapi GPT Image 2 generate',
  openai: {
    contentType: 'application/json',
    size: {
      fixedSizes: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '3840x2160', '2160x3840', 'auto'],
      fixedByResolutionAndAspect: {
        '1k': { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' },
        '2k': { '1:1': '2048x2048', '16:9': '2048x1152' },
        '4k': { '16:9': '3840x2160', '9:16': '2160x3840' },
      },
      supportsAuto: true,
      customSizeLimits: {
        maxSide: 3840,
        step: 16,
        maxRatio: 3,
        minPixels: 655_360,
        maxPixels: 8_294_400,
      },
    },
    supportsN: true,
    maxN: 4,
    qualities: ['low', 'medium', 'high', 'auto'],
    formats: ['png', 'jpeg', 'webp'],
    backgrounds: ['opaque', 'auto', 'transparent'],
    moderations: ['low', 'auto'],
  },
}

/**
 * 云雾 gpt-image-2-c 目录描述“暂不支持 n 参数”，用独立契约表达 n=1 限制。
 */
const NEWAPI_OPENAI_GPT_IMAGE_2_C_GENERATE: ImageContract = {
  ...NEWAPI_OPENAI_GPT_IMAGE_2_GENERATE,
  id: 'newapi.openai.gpt-image-2-c.generate',
  modelIds: ['gpt-image-2-c'],
  openai: {
    ...NEWAPI_OPENAI_GPT_IMAGE_2_GENERATE.openai!,
    supportsN: false,
    maxN: 1,
  },
}

/**
 * 云雾 GPT Image 2.5（flare / sunburst）——同系列继承 gpt-image-2 契约。
 * 2026-09-09 真实探针验证（api.openlux.ai /v1/images/generations）：
 * - 最小请求（仅 model+prompt+n）与 size=1024x1024+quality=high 均 HTTP 200；
 * - 响应 data[0].b64_json，usage 含 input_tokens/output_tokens（per-token 精确结算字段齐全）。
 * size/quality/n/background 等其余参数面继承自 gpt-image-2 契约，未逐项探针；
 * 若后续实测发现差异，应拆出独立契约而不是继续放宽继承。
 */
const NEWAPI_OPENAI_GPT_IMAGE_2_5_GENERATE: ImageContract = {
  ...NEWAPI_OPENAI_GPT_IMAGE_2_GENERATE,
  id: 'newapi.openai.gpt-image-2.5.generate',
  modelIds: ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'],
  label: 'newapi GPT Image 2.5 generate',
}

/**
 * 云雾 GPT Image 2 编辑 —— Apifox 5427167/446294920。
 * 页面 parameters 表明确 multipart，请求内容类型固定为 multipart/form-data。
 * Apifox JSON schema 把大量字段列为 required 属于文档内部矛盾，实施以页面 parameters 为准。
 * 固定 size 与生成一致；n 服务端上限 10，产品层最多 4。
 */
const NEWAPI_OPENAI_GPT_IMAGE_2_EDIT: ImageContract = {
  id: 'newapi.openai.gpt-image-2.edit',
  supplier: 'newapi',
  protocol: 'openai',
  operation: 'image-edit',
  endpoint: '/v1/images/edits',
  method: 'POST',
  modelIds: ['gpt-image-2', 'gpt-image-2-c'],
  label: 'newapi GPT Image 2 edit',
  openai: {
    contentType: 'multipart/form-data',
    size: {
      fixedSizes: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '3840x2160', '2160x3840', 'auto'],
      fixedByResolutionAndAspect: {
        '1k': { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' },
        '2k': { '1:1': '2048x2048', '16:9': '2048x1152' },
        '4k': { '16:9': '3840x2160', '9:16': '2160x3840' },
      },
      supportsAuto: true,
      customSizeLimits: {
        maxSide: 3840,
        step: 16,
        maxRatio: 3,
        minPixels: 655_360,
        maxPixels: 8_294_400,
      },
    },
    supportsN: true,
    maxN: 4,
    qualities: ['low', 'medium', 'high', 'auto'],
    backgrounds: ['opaque', 'auto', 'transparent'],
    moderations: ['low', 'auto'],
    requiresReferenceImage: true,
  },
}

/**
 * 云雾 GPT Image 2.5 编辑 —— 同系列继承 gpt-image-2 edit 契约（multipart/form-data）。
 * 未经独立探针验证；目录 routes 声明支持 image-edit，故按同系列放行。
 */
const NEWAPI_OPENAI_GPT_IMAGE_2_5_EDIT: ImageContract = {
  ...NEWAPI_OPENAI_GPT_IMAGE_2_EDIT,
  id: 'newapi.openai.gpt-image-2.5.edit',
  modelIds: ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'],
  label: 'newapi GPT Image 2.5 edit',
}

/**
 * 云雾 GPT Image 1 —— Apifox 5427167/290549047 页面 schema 仅列 256x256/512x512/1024x1024。
 * 但页面 example 却发送 model 字段与 1024x1536 尺寸，属于文档内部矛盾；保守取页面 schema。
 */
const NEWAPI_OPENAI_GPT_IMAGE_1_GENERATE: ImageContract = {
  id: 'newapi.openai.gpt-image-1.generate',
  supplier: 'newapi',
  protocol: 'openai',
  operation: 'text-to-image',
  endpoint: '/v1/images/generations',
  method: 'POST',
  modelIds: ['gpt-image-1', 'gpt-image-1-all'],
  label: 'newapi GPT Image 1 generate',
  openai: {
    contentType: 'application/json',
    size: {
      fixedSizes: ['256x256', '512x512', '1024x1024'],
      fixedByResolutionAndAspect: {
        '1k': { '1:1': '1024x1024' },
      },
    },
    supportsN: true,
    maxN: 4,
  },
}

/** newapi Qwen Image Max 系列（per-call 定价；实测平台不支持 size=auto，仅接受固定 width*height）。 */
const NEWAPI_QWEN_IMAGE_MAX_GENERATE: ImageContract = {
  id: 'newapi.openai.qwen-image-max.generate',
  supplier: 'newapi',
  protocol: 'openai',
  operation: 'text-to-image',
  endpoint: '/v1/images/generations',
  method: 'POST',
  modelIds: ['qwen-image-max', 'qwen-image-max-2025-12-30'],
  label: 'newapi Qwen Image Max generate',
  openai: {
    contentType: 'application/json',
    size: {
      fixedSizes: ['1024x1024', '1024x1536', '1536x1024'],
      fixedByResolutionAndAspect: {
        '1k': { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' },
      },
    },
    supportsN: false,
    maxN: 1,
  },
}

/** newapi Grok Imagine 系列（per-call 定价；保守声明：仅固定 1k 尺寸，不开放未证实的 auto）。 */
const NEWAPI_GROK_IMAGINE_GENERATE: ImageContract = {
  id: 'newapi.openai.grok-imagine.generate',
  supplier: 'newapi',
  protocol: 'openai',
  operation: 'text-to-image',
  endpoint: '/v1/images/generations',
  method: 'POST',
  modelIds: ['grok-imagine-image', 'grok-imagine-image-pro'],
  label: 'newapi Grok Imagine generate',
  openai: {
    contentType: 'application/json',
    size: {
      fixedSizes: ['1024x1024', '1024x1536', '1536x1024'],
      fixedByResolutionAndAspect: {
        '1k': { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' },
      },
    },
    supportsN: false,
    maxN: 1,
  },
}

/** OpenAI 官方 GPT Image 生成契约（gpt-image-1 官方能力）。 */
const OFFICIAL_OPENAI_GENERATE: ImageContract = {
  id: 'openai.official.images.generate',
  supplier: 'openai-official',
  protocol: 'openai',
  operation: 'text-to-image',
  endpoint: '/v1/images/generations',
  method: 'POST',
  modelIds: '*',
  label: 'OpenAI official images.generate',
  openai: {
    contentType: 'application/json',
    size: {
      fixedSizes: ['1024x1024', '1024x1536', '1536x1024', 'auto'],
      fixedByResolutionAndAspect: {
        '1k': { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' },
      },
      supportsAuto: true,
    },
    supportsN: true,
    maxN: 4,
    qualities: ['low', 'medium', 'high', 'auto'],
    backgrounds: ['opaque', 'auto', 'transparent'],
    moderations: ['low', 'auto'],
  },
}

const OFFICIAL_OPENAI_EDIT: ImageContract = {
  id: 'openai.official.images.edit',
  supplier: 'openai-official',
  protocol: 'openai',
  operation: 'image-edit',
  endpoint: '/v1/images/edits',
  method: 'POST',
  modelIds: '*',
  label: 'OpenAI official images.edit',
  openai: {
    contentType: 'multipart/form-data',
    size: {
      fixedSizes: ['1024x1024', '1024x1536', '1536x1024', 'auto'],
      fixedByResolutionAndAspect: {
        '1k': { '1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536' },
      },
      supportsAuto: true,
    },
    supportsN: true,
    maxN: 4,
    qualities: ['low', 'medium', 'high', 'auto'],
    requiresReferenceImage: true,
  },
}

/**
 * 云雾 Gemini 2.5 Flash Image 生成 —— Apifox 5427167/358030171。
 * 结构化示例中 imageConfig 仅含 aspectRatio；imageSize 属云雾未声明字段。
 */
const NEWAPI_GEMINI_2_5_GENERATE: ImageContract = {
  id: 'newapi.gemini.2-5.generate',
  supplier: 'newapi',
  protocol: 'gemini',
  operation: 'text-to-image',
  endpoint: '/v1beta/models/{modelId}:generateContent',
  method: 'POST',
  modelIds: ['gemini-2.5-flash-image'],
  label: 'newapi Gemini 2.5 generate',
  gemini: {
    imageConfig: {
      enabled: true,
      aspectRatios: ['1:1', '4:3', '3:2', '16:9', '9:16', '2:3'],
      imageSizes: [],
      imageSizeOptional: true,
    },
    supportsYunwuResponseFormatUrl: true,
  },
}

/**
 * 云雾 Gemini 3 Pro Image 生成 —— Apifox 5427167/379838953。
 * 结构化示例 imageConfig 含 aspectRatio + 大写 imageSize (1K/2K/4K)。
 */
const NEWAPI_GEMINI_3_PRO_GENERATE: ImageContract = {
  id: 'newapi.gemini.3-pro.generate',
  supplier: 'newapi',
  protocol: 'gemini',
  operation: 'text-to-image',
  endpoint: '/v1beta/models/{modelId}:generateContent',
  method: 'POST',
  modelIds: ['gemini-3-pro-image', 'gemini-3-pro-image-preview'],
  label: 'newapi Gemini 3 Pro generate',
  gemini: {
    imageConfig: {
      enabled: true,
      aspectRatios: ['1:1', '4:3', '3:2', '16:9', '9:16', '2:3'],
      imageSizes: ['1K', '2K', '4K'],
      imageSizeOptional: false,
    },
    supportsYunwuResponseFormatUrl: true,
  },
}

/**
 * 云雾 Gemini 3 Pro 图片编辑 —— Apifox 5427167/305488471。
 * 编辑示例仅发送 responseModalities，未发送 imageConfig；能力独立于生成契约。
 */
const NEWAPI_GEMINI_3_PRO_EDIT: ImageContract = {
  id: 'newapi.gemini.3-pro.edit',
  supplier: 'newapi',
  protocol: 'gemini',
  operation: 'image-edit',
  endpoint: '/v1beta/models/{modelId}:generateContent',
  method: 'POST',
  modelIds: ['gemini-3-pro-image', 'gemini-3-pro-image-preview'],
  label: 'newapi Gemini 3 Pro edit',
  gemini: {
    imageConfig: { enabled: false },
    supportsYunwuResponseFormatUrl: true,
    requiresReferenceImage: true,
  },
}

/** Gemini 2.5 云雾同样能编辑（沿用编辑契约）。 */
const NEWAPI_GEMINI_2_5_EDIT: ImageContract = {
  ...NEWAPI_GEMINI_3_PRO_EDIT,
  id: 'newapi.gemini.2-5.edit',
  modelIds: ['gemini-2.5-flash-image'],
  label: 'newapi Gemini 2.5 edit',
}

/**
 * Gemini 官方 —— 采用官方 ai.google.dev 图片文档：imageConfig 大写 1K/2K/4K。
 * LOW/MEDIUM 未在当前官方文档确认，本次移除；仅在真实探针补充证据后可放行。
 */
const OFFICIAL_GEMINI_GENERATE: ImageContract = {
  id: 'gemini.official.generate',
  supplier: 'gemini-official',
  protocol: 'gemini',
  operation: 'text-to-image',
  endpoint: '/v1beta/models/{modelId}:generateContent',
  method: 'POST',
  modelIds: '*',
  label: 'Gemini official generate',
  gemini: {
    imageConfig: {
      enabled: true,
      aspectRatios: ['1:1', '4:3', '3:2', '16:9', '9:16', '2:3'],
      imageSizes: ['1K', '2K', '4K'],
      imageSizeOptional: true,
    },
    supportsYunwuResponseFormatUrl: false,
  },
}

const OFFICIAL_GEMINI_EDIT: ImageContract = {
  id: 'gemini.official.edit',
  supplier: 'gemini-official',
  protocol: 'gemini',
  operation: 'image-edit',
  endpoint: '/v1beta/models/{modelId}:generateContent',
  method: 'POST',
  modelIds: '*',
  label: 'Gemini official edit',
  gemini: {
    imageConfig: { enabled: false },
    supportsYunwuResponseFormatUrl: false,
    requiresReferenceImage: true,
  },
}

/**
 * 云雾 Midjourney Imagine —— Apifox 5427167/232421938。
 * 官方 Body：botType + prompt，可选 base64Array / notifyHook / state。
 * 参考图先按 Imagine 内嵌 base64Array 处理，避免额外强制先调 upload。
 */
const NEWAPI_MJ_IMAGINE: ImageContract = {
  id: 'newapi.mj.imagine',
  supplier: 'newapi',
  protocol: 'mj',
  operation: 'text-to-image',
  endpoint: '/mj/submit/imagine',
  method: 'POST',
  modelIds: '*',
  label: 'newapi MJ imagine',
  mj: {
    supportsAspectRatio: true,
    aspectRatios: ['1:1', '4:3', '3:2', '16:9', '9:16', '2:3'],
    supportsStylize: true,
    stylizeMin: 0,
    stylizeMax: 1000,
    botTypes: ['MID_JOURNEY'],
    supportsBase64ReferenceImages: true,
  },
}

/**
 * MJ 图生图（垫图）复用 Imagine + base64Array，实现层视作 text-to-image 分支处理；
 * 单独契约 id 便于 route 选择与日志。
 */
const NEWAPI_MJ_IMAGINE_WITH_REFERENCE: ImageContract = {
  ...NEWAPI_MJ_IMAGINE,
  id: 'newapi.mj.imagine.reference',
  operation: 'image-to-image',
  label: 'newapi MJ imagine (reference)',
  mj: {
    ...NEWAPI_MJ_IMAGINE.mj!,
  },
}

/**
 * MJ 合成图（blend）：POST /mj/submit/blend，body 为 base64Array（2-5 张）+ dimensions。
 * 与 imagine 垫图语义不同：blend 是多图融合成一张，imagine+base64Array 是参考图+prompt 生成。
 * operation 声明 compose-image（合成图），resolveContract 对 compose-image 优先匹配本契约。
 */
const NEWAPI_MJ_BLEND: ImageContract = {
  id: 'newapi.mj.blend',
  supplier: 'newapi',
  protocol: 'mj',
  operation: 'compose-image',
  endpoint: '/mj/submit/blend',
  method: 'POST',
  modelIds: '*',
  label: 'newapi MJ blend',
  mj: {
    supportsAspectRatio: true,
    aspectRatios: ['1:1', '4:3', '3:2', '16:9', '9:16', '2:3'],
    supportsStylize: false,
    botTypes: ['MID_JOURNEY'],
    supportsBase64ReferenceImages: true,
  },
}

const ALL_CONTRACTS: ImageContract[] = [
  NEWAPI_OPENAI_GPT_IMAGE_2_GENERATE,
  NEWAPI_OPENAI_GPT_IMAGE_2_C_GENERATE,
  NEWAPI_OPENAI_GPT_IMAGE_2_5_GENERATE,
  NEWAPI_OPENAI_GPT_IMAGE_2_EDIT,
  NEWAPI_OPENAI_GPT_IMAGE_2_5_EDIT,
  NEWAPI_OPENAI_GPT_IMAGE_1_GENERATE,
  NEWAPI_QWEN_IMAGE_MAX_GENERATE,
  NEWAPI_GROK_IMAGINE_GENERATE,
  OFFICIAL_OPENAI_GENERATE,
  OFFICIAL_OPENAI_EDIT,
  NEWAPI_GEMINI_2_5_GENERATE,
  NEWAPI_GEMINI_2_5_EDIT,
  NEWAPI_GEMINI_3_PRO_GENERATE,
  NEWAPI_GEMINI_3_PRO_EDIT,
  OFFICIAL_GEMINI_GENERATE,
  OFFICIAL_GEMINI_EDIT,
  NEWAPI_MJ_IMAGINE,
  NEWAPI_MJ_IMAGINE_WITH_REFERENCE,
  NEWAPI_MJ_BLEND,
]

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

/** 生成模式（图生/合成）需要视作与图生图同一契约。 */
function normalizeOperation(operation: ContractOperation): ContractOperation {
  if (operation === 'compose-image') return 'image-edit'
  if (operation === 'image-to-image') return 'image-edit'
  return operation
}

export function resolveContract(input: ContractResolveInput): ContractResolveResult {
  // MJ 合成图：compose-image 优先匹配 blend 契约（多图融合），
  // 而不是 imagine 垫图（参考图+prompt 生成）。
  if (input.protocol === 'mj' && input.operation === 'compose-image') {
    const blend = ALL_CONTRACTS.find(
      (c) => c.id === 'newapi.mj.blend'
        && c.supplier === input.supplier,
    )
    if (blend) return { ok: true, contract: blend }
  }

  const target = normalizeOperation(input.operation)
  const candidates = ALL_CONTRACTS.filter(
    (c) => c.supplier === input.supplier
      && c.protocol === input.protocol
      && normalizeOperation(c.operation) === target,
  )
  if (candidates.length === 0) {
    return { ok: false, reason: `no contract registered for supplier=${input.supplier} protocol=${input.protocol} operation=${target}` }
  }
  // MJ Imagine 图生图 = 文生图 + base64Array，避免额外契约选择歧义
  if (input.protocol === 'mj' && target === 'image-edit') {
    const mjReference = candidates.find((c) => c.id === 'newapi.mj.imagine.reference')
    if (mjReference) return { ok: true, contract: mjReference }
  }
  // 精确 modelIds 优先，然后 '*'
  const exact = candidates.find(
    (c) => Array.isArray(c.modelIds) && c.modelIds.includes(input.modelId),
  )
  if (exact) return { ok: true, contract: exact }
  const wildcard = candidates.find((c) => c.modelIds === '*')
  if (wildcard) return { ok: true, contract: wildcard }
  return {
    ok: false,
    reason: `no contract matches modelId=${input.modelId} supplier=${input.supplier} protocol=${input.protocol} operation=${target}`,
  }
}

export function listContracts(): ImageContract[] {
  return ALL_CONTRACTS.slice()
}

export function getContractById(id: string): ImageContract | undefined {
  return ALL_CONTRACTS.find((c) => c.id === id)
}

export type { ContractOperation, ContractProtocol, ContractSupplier, ImageContract }
