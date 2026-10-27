/**
 * wizard-handler.ts —— 多步骤图像生成向导编排层。
 *
 * 向导驱动方式：命令触发 handleCommand 启动会话，中间件拦截后续消息，
 * 按 WizardSession.step 分派到对应处理器。全部文本/参数由 PROTOCOL_PARAMS
 * 和 catalog 驱动，无硬编码。
 *
 * 变更要点：
 * - param-select 改为一次性列出所有参数，逗号分隔输入
 * - 图生图支持分步输入（先图片后文字）
 * - session 清理延后到 handleConfirm 开始时释放（不阻塞新命令）
 * - 中间件只拦截有活跃会话的消息，无会话时完全放行
 * - 所有模型均显示，无额外过滤
 * - getProtocol → resolveProtocol 消除命名歧义
 */
import { h } from 'koishi'
import type { Argv, Context, Fragment, Session } from 'koishi'

import type { Config } from '../shared/config.js'
import { PROTOCOL_PARAMS } from '../shared/protocol-params.js'
import type { ProtocolParams, ParamDef } from '../shared/protocol-params.js'
import { estimatePreGenerationCost } from '../shared/billing.js'
import type { CatalogSnapshot, ImageModelInfo } from '../catalog/types.js'
import type { ImageGenerationHandlers } from '../orchestrators/ImageGenerationOrchestrator.js'
import type { AiImageGeneratorService } from '../service/AiImageGeneratorService.js'
import type { WizardSession, WizardSessionManager } from '../services/wizard-session.js'
import type { ImageGenerationModifiers, ModelMappingConfig } from '../shared/types.js'
import { applyPromptAppends, buildProtocolRequestContext, ContractRejectedParamsError } from '../shared/generation-setup.js'
import { isSupportedImageUrl, parseMessageImagesAndText } from '../utils/input.js'
import { buildModelMappingIndex, parseStyleCommandModifiers, stripImageCommandControls } from '../utils/parser.js'
import { isDetailLogLevel } from '../shared/logging.js'
import { filterParamsForContract } from '../contracts/wizard-params.js'
import { availableAspectRatios, availableResolutionLevels, resolveOpenAiSize } from '../contracts/openai-size.js'
import type { ContractOperation, ImageContract } from '../contracts/types.js'

export interface CreateWizardHandlerParams {
  ctx: Context
  catalog: { current: CatalogSnapshot | null }
  service: AiImageGeneratorService
  handlers: ImageGenerationHandlers
  getConfig: () => Config
  wizardSessions: WizardSessionManager
}

export interface WizardHandler {
  /**
   * 从命令 action 调用，启动向导并返回首条提示。
   * argv/imgParam/prompt 若提供，会用于正确切分 flags 与 prompt 文本，
   * 避免向导把命令词或 `-16:9` 等参数 flag 塞进最终 prompt。
   */
  handleCommand(
    session: Session,
    commandName: string,
    argv?: Argv,
    imgParam?: unknown,
    prompt?: string,
  ): Promise<string | void>
  /** Koishi 中间件：处理活跃向导的后续消息 */
  getMiddleware(): (session: Session, next: () => Promise<void | Fragment>) => Promise<void | Fragment | string>
}

export function createWizardHandler(params: CreateWizardHandlerParams): WizardHandler {
  const { ctx, catalog, service, handlers, getConfig, wizardSessions } = params
  const logger = ctx.logger('wizard-handler')

  /** detail 日志级别下的引导流程日志；simple 级别完全静默 */
  function detailLog(event: string, fields: Record<string, unknown>): void {
    if (!isDetailLogLevel(getConfig().logLevel)) return
    logger.info(`向导 ${event}`, fields)
  }

  /** 回复内容摘要：取首行截断，避免把模型列表/参数页刷屏 */
  function summarizeReply(reply: unknown): string {
    if (typeof reply !== 'string' || !reply) return ''
    return reply.split('\n')[0].slice(0, 60)
  }

  /** 步骤上下文前缀：让用户始终知道自己走到哪一步、bot 的回复属于哪一步。
   *  解决「提示文本与向导状态错位」——用户在 model-select 步重发描述时不再以为 bot 没反应。 */
  const STEP_LABELS: Record<string, string> = {
    'await-prompt': '第1步 · 画面描述',
    'model-select': '第2步 · 选择模型',
    'param-resolution': '第3步 · 选择分辨率',
    'param-select': '第3步 · 设置参数',
    'confirm': '确认生成',
  }
  function stepPrefix(w: WizardSession): string {
    const label = STEP_LABELS[w.step] ?? w.step
    const recorded = w.prompt && w.step !== 'await-prompt'
      ? ` · 已记录描述「${w.prompt.slice(0, 20)}」`
      : ''
    return `〔${label}〕${recorded}`
  }

  // ─── 工具函数 ──────────────────────────────────────────────────────────────

  function getModels(): ImageModelInfo[] {
    return catalog.current?.models ?? []
  }

  function getModel(id: string): ImageModelInfo | undefined {
    return getModels().find(m => m.id === id)
  }

  /** 从 route 解析协议，不再从名称猜测 */
  function resolveProtocol(modelId: string): string {
    return getModel(modelId)?.routes[0]?.protocol ?? 'openai'
  }

  function getModelLabel(id: string): string {
    return getModel(id)?.description ?? id
  }

  function estimateCost(modelId: string): number {
    try {
      return estimatePreGenerationCost(modelId, getConfig(), getModels()).totalCredits
    } catch {
      return 0
    }
  }

  /** 协议名 → 显示标签 */
  const PROTOCOL_LABELS: Record<string, string> = {
    openai: 'OPENAI',
    gemini: 'GEMINI',
    mj: 'MJ',
  }

  /** 通过 catalog modelId 反查用户配置的 ModelMappingConfig（restricted flag 只存在于映射上） */
  function findMappingByModelId(modelId: string): ModelMappingConfig | undefined {
    return (getConfig().modelMappings ?? []).find(m => m.modelId === modelId)
  }

  /** 向导模式 → 契约操作（与 handleConfirm 的 wizardOperation 保持一致） */
  function wizardOperationOf(mode: WizardSession['mode']): ContractOperation {
    return mode === 'text-to-image' ? 'text-to-image' : mode === 'compose-image' ? 'compose-image' : 'image-edit'
  }

  /** 定位当前会话所选模型的契约（mapping 缺失或无契约时返回 undefined，走保守分支） */
  function resolveWizardContract(w: WizardSession): ImageContract | undefined {
    const mapping = w.modelId ? findMappingByModelId(w.modelId) : undefined
    if (!mapping) return undefined
    return service.resolveContractForMapping(mapping, wizardOperationOf(w.mode))
  }

  /** 当前会话生效的参数定义：优先契约过滤结果，回退协议级 PROTOCOL_PARAMS */
  function paramDefsOf(w: WizardSession): ParamDef[] {
    if (w.paramDefs) return w.paramDefs
    return (w.protocol ? PROTOCOL_PARAMS[w.protocol]?.params : undefined) ?? []
  }

  /**
   * 是否启用「先选分辨率 → 再收窄比例」依赖式参数流。
   * 仅 OpenAI 契约且固定表等级数 >1 时启用（组合级约束只存在于这种契约）；
   * gpt-image-1（单等级）、Gemini / MJ（参数独立）、无契约保守分支均保持单页行为。
   */
  function usesDependentResolutionFlow(w: WizardSession): boolean {
    const contract = resolveWizardContract(w)
    if (contract?.protocol !== 'openai' || !contract.openai?.size) return false
    return availableResolutionLevels(contract.openai.size).length > 1
  }

  /** 依赖式分辨率页可选等级（启用依赖流时必非空） */
  function resolutionLevelsOf(w: WizardSession): string[] {
    const contract = resolveWizardContract(w)
    if (contract?.protocol !== 'openai' || !contract.openai?.size) return []
    return availableResolutionLevels(contract.openai.size)
  }

  /** 校验用户是否可访问该模型（受限模型仅管理员/白名单）——wizard/style 都必须走这里 */
  function checkModelAccessByModelId(userId: string, modelId: string) {
    const mapping = findMappingByModelId(modelId)
    return service.checkModelAccess(userId, mapping ? { modelMapping: mapping } : {})
  }

  /** 命令行后缀展示：确保带前导 `-`（与 help.ts normalizeSuffixLabel 语义一致） */
  function normalizeMappingSuffixLabel(value: string): string {
    const trimmed = value.trim()
    if (!trimmed) return '-'
    return trimmed.startsWith('-') ? trimmed : `-${trimmed}`
  }

  /** 模型选择的唯一事实源：配置页 modelMappings，而非供应商刷新出来的全量 catalog 目录 */
  function getConfiguredMappings(): ModelMappingConfig[] {
    return getConfig().modelMappings ?? []
  }

  /** 用户可见的模型映射：受限模型（restricted）对非白名单/非管理员直接过滤掉，不列入选项 */
  function getVisibleMappings(userId: string): ModelMappingConfig[] {
    return getConfiguredMappings().filter(m => service.checkModelAccess(userId, { modelMapping: m }).allowed)
  }

  /** 模型展示名：优先用映射 suffix，映射缺失时回退 catalog 描述/modelId */
  function getModelDisplayLabel(modelId: string): string {
    const mapping = findMappingByModelId(modelId)
    return mapping ? normalizeMappingSuffixLabel(mapping.suffix) : getModelLabel(modelId)
  }

  // ─── 渲染函数（全部从 PROTOCOL_PARAMS 和 catalog 驱动） ───────────────────

  /**
   * 渲染模型列表：数据源是配置页 modelMappings（用户可选模型的唯一事实源），
   * 不是供应商刷新出来的全量目录。受限模型对非白名单/非管理员直接不列入。
   * 无介绍文字，直接是编号列表。免计费平台省略成本/异步标签，只显示协议+后缀。
   */
  function renderModelList(userId: string, platform?: string): string {
    const allMappings = getConfiguredMappings()
    if (!allMappings.length) return '模型映射为空，请管理员在配置页添加模型映射'

    const mappings = getVisibleMappings(userId)
    if (!mappings.length) return '当前无可用模型（受限模型仅管理员/白名单）'

    const freePlatform = service.isFreePlatform(platform)
    const lines: string[] = []
    for (let i = 0; i < mappings.length; i++) {
      const mapping = mappings[i]
      if (freePlatform) {
        lines.push(`${i + 1} · ${mapping.modelId}`)
        continue
      }
      const cost = estimateCost(mapping.modelId)
      const costText = cost > 0 ? `~${service.formatCredits(cost)}` : '免费'
      lines.push(`${i + 1} · ${mapping.modelId}  ${costText}`)
    }
    return lines.join('\n')
  }

  /** 一次性列出所有参数，用户以逗号分隔输入，不再逐项收集；每个参数的可选项各占一行，方便区分。
   *  参数定义优先取契约过滤结果（w.paramDefs），不可用选项不显示。 */
  function renderParamList(w: WizardSession): string {
    const params = paramDefsOf(w)
    if (!params.length) return '该模型无额外参数'

    const providerLabel = PROTOCOL_LABELS[w.protocol ?? ''] ?? (w.protocol ?? '').toUpperCase()
    const lines: string[] = [
      `${providerLabel} 参数设置`,
      `按「${params.map(p => p.label).join(' → ')}」顺序逗号分隔输入，或回复「跳过」使用全部默认值`,
      '',
    ]

    params.forEach((p, idx) => {
      if (idx > 0) lines.push('')
      if (p.type === 'enum') {
        lines.push(`${p.label}：`)
        const options = p.options ?? []
        options.forEach((opt, j) => {
          const display = p.displayValues?.[j] ?? opt
          const def = opt === p.default ? '【默认】' : ''
          lines.push(`${j + 1} · ${display}${def}`)
        })
      } else {
        const range = p.min != null && p.max != null ? `${p.min}-${p.max}` : ''
        lines.push(`${p.label}：输入 ${range}（默认 ${p.default}）`)
      }
    })

    // 生成示例（默认值）
    const exampleParts = params.map((p) => {
      if (p.type === 'enum') {
        const defaultIdx = (p.options ?? []).indexOf(String(p.default))
        return String(defaultIdx >= 0 ? defaultIdx + 1 : 1)
      }
      return String(p.default)
    })

    lines.push('', `示例：${exampleParts.join(',')}（全部默认值）`)
    return lines.join('\n')
  }

  /** 依赖式参数流第 1 步：分辨率选择页（仅展示契约固定表中的可用等级） */
  function renderResolutionList(w: WizardSession): string {
    const levels = resolutionLevelsOf(w)
    const labels: Record<string, string> = { '1k': '标清 1K', '2k': '高清 2K', '4k': '超清 4K' }
    const providerLabel = PROTOCOL_LABELS[w.protocol ?? ''] ?? (w.protocol ?? '').toUpperCase()
    return [
      `${providerLabel} 参数设置 · 第 1 步：选择分辨率`,
      '',
      ...levels.map((lv, i) => `${i + 1} · ${labels[lv] ?? lv.toUpperCase()}${i === 0 ? '【默认】' : ''}`),
      '',
      '输入编号，或回复「跳过」使用默认',
    ].join('\n')
  }

  /**
   * 选定分辨率后收窄参数定义（幂等：始终从契约过滤后的基础列表重算，支持反复进出）：
   * 移除 resolution 参数项；aspectRatio 选项收窄为该等级在契约固定表中的可用集合，
   * 默认值不合法时替换为首个可选项，保证「跳过」一定是合法组合。
   */
  function narrowParamDefsForResolution(w: WizardSession, level: string): void {
    const contract = resolveWizardContract(w)
    const ratios = contract?.openai?.size
      ? availableAspectRatios(contract.openai.size, level as Parameters<typeof availableAspectRatios>[1])
      : []
    const base = filterParamsForContract(contract, (w.protocol ? PROTOCOL_PARAMS[w.protocol]?.params : undefined) ?? [])
    const next: ParamDef[] = []
    for (const p of base) {
      if (p.key === 'resolution') continue
      if (p.key === 'aspectRatio' && ratios.length > 0 && p.options?.length) {
        const keepIdx = p.options
          .map((opt, i) => ({ opt, i }))
          .filter(({ opt }) => (ratios as string[]).includes(opt))
          .map(({ i }) => i)
        if (!keepIdx.length) continue // 该等级无可用比例 → 移除参数（极端情况）
        const options = keepIdx.map((i) => p.options![i])
        const displayValues = p.displayValues ? keepIdx.map((i) => p.displayValues![i]) : undefined
        const defaultValue = options.includes(String(p.default)) ? p.default : options[0]
        next.push({ ...p, options, displayValues, default: defaultValue })
        continue
      }
      next.push(p)
    }
    w.paramDefs = next
  }

  function renderConfirm(w: WizardSession): string {
    const lines: string[] = ['确认生成（回复「确认」或「取消」）：', '']

    lines.push(`模式 · ${w.mode === 'text-to-image' ? '文生图' : w.mode === 'compose-image' ? '合成图' : '图生图'}`)
    lines.push(`描述 · ${(w.prompt ?? '').slice(0, 200)}`)

    if (w.imageUrls?.length) lines.push(`图片 · ${w.imageUrls.length} 张`)

    if (w.modelId) {
      if (service.isFreePlatform(w.platform)) {
        lines.push(`模型 · ${getModelDisplayLabel(w.modelId)}`)
      } else {
        const cost = estimateCost(w.modelId)
        const costText = cost > 0 ? service.formatCredits(cost) : '免费'
        const pp = w.protocol ? PROTOCOL_PARAMS[w.protocol] : undefined
        const asyncTag = pp?.async ? ` [异步 ${pp.async.minSec}-${pp.async.maxSec}s]` : ''
        lines.push(`模型 · ${getModelDisplayLabel(w.modelId)}  ${costText}${asyncTag}`)
      }
    }

    if (w.protocol) {
      const defs = paramDefsOf(w)
      // 依赖式参数流：resolution 已从参数页移除，但确认页仍需展示已选值
      // （定义取自单事实源 PROTOCOL_PARAMS，保证标签/展示文案一致）
      const baseResolutionDef = PROTOCOL_PARAMS[w.protocol]?.params.find((p) => p.key === 'resolution')
      const orderedDefs =
        baseResolutionDef && w.params['resolution'] !== undefined && !defs.some((d) => d.key === 'resolution')
          ? [baseResolutionDef, ...defs]
          : defs
      for (const param of orderedDefs) {
        const val = w.params[param.key]
        if (val !== undefined) {
          const display = param.type === 'enum' && param.displayValues
            ? param.displayValues[param.options!.indexOf(String(val))] ?? val
            : val
          lines.push(`${param.label} · ${display}`)
        }
      }
    }

    lines.push('', '回复「确认」开始生成，回复「取消」放弃')
    return lines.join('\n')
  }

  function renderHelp(): string {
    const mappings = getConfiguredMappings()
    const styles = service.listStylePresets()
    const protocols = new Set(mappings.map(m => resolveProtocol(m.modelId)).filter(Boolean))

    const lines: string[] = [
      '图像生成 · 使用帮助',
      '',
      '文生图                 输入描述 → 选模型 → 选参数 → 生成',
      '图生图                 发图片 → 输入描述 → 选模型 → 选参数 → 生成',
      '',
      `当前可用模型：${mappings.length} 个，${protocols.size} 个协议`,
      '',
    ]

    if (styles.length) {
      lines.push('快捷命令：')
      for (const s of styles) {
        if (s.commandName && s.prompt) {
          lines.push(`${s.commandName}  ${s.description ?? s.prompt.slice(0, 30)}`)
        }
      }
      lines.push('')
    }

    lines.push(
      '向导内命令：',
      '取消         退出当前生成向导',
      '上一步       返回上一级',
      '?帮助        显示此帮助',
    )

    return lines.join('\n')
  }

  // ─── 步骤处理器 ────────────────────────────────────────────────────────────

  /**
   * await-prompt 步骤：保存 prompt，进入模型选择。
   * 图生图模式下分两步收集：先收图片，再收描述。
   * 合成图模式下跨消息累计 2-8 张图片，再收合成描述。
   */
  async function handleAwaitPrompt(
      w: WizardSession,
      _session: Session,
      text: string,
      images: string[],
  ): Promise<string | void> {
    // 图生图：分步收集 — 先图片，后描述
    if (w.mode === 'image-to-image') {
      // 1) 尚未收到图片：优先存图片
      if (!w.imageUrls?.length) {
        if (images.length > 0) {
          w.imageUrls = images.slice(0, 1)
        }
        // 仍无图片
        if (!w.imageUrls?.length) {
          // 用户只发了文字 — 暂存，但仍需要图片
          if (text) w.prompt = text
          return '请先发送 1 张图片'
        }
        // 现在有图片了，继续检查描述
      }

      // 2) 已有图片但尚无描述
      if (!w.prompt) {
        if (text) {
          w.prompt = text
          w.step = 'model-select'
          return renderModelList(w.userId, w.platform)
        }
        return '请输入修改描述'
      }

      // 3) 两者都已就绪
      w.step = 'model-select'
      return renderModelList(w.userId, w.platform)
    }

    // 合成图：跨消息累计 2-8 张图片 + 描述
    if (w.mode === 'compose-image') {
      if (images.length > 0) {
        w.imageUrls = [...(w.imageUrls ?? []), ...images].slice(0, 8)
      }
      const count = w.imageUrls?.length ?? 0
      // 锁定 prompt（style 预设）时不再覆盖
      if (text && !w.lockedPrompt) w.prompt = text

      if (count >= 2 && w.prompt) {
        w.step = 'model-select'
        return renderModelList(w.userId, w.platform)
      }
      // 含已达 8 张上限但未给描述的情况（超出 8 张的图片按上限截断）
      if (count >= 2) return '请输入合成描述'
      const needText = w.prompt ? '' : '；也可发送合成描述'
      return count > 0
        ? `已收到 ${count} 张，合成至少需要 2 张，请继续发图${needText}`
        : `请发送至少 2 张图片（2-8 张）${needText}`
    }

    // 文生图
    if (!text) return '请发送画面描述'
    w.prompt = text
    w.step = 'model-select'
    return renderModelList(w.userId, w.platform)
  }

  /** model-select 步骤：按编号选择模型（数据源为配置页 modelMappings），进入参数选择 */
  async function handleModelSelect(w: WizardSession, text: string): Promise<string | void> {
    const mappings = getVisibleMappings(w.userId)
    if (!mappings.length) return '模型映射为空或当前无可用模型，请管理员在配置页检查。回复「取消」退出向导'

    const num = parseInt(text, 10)
    if (isNaN(num) || num < 1 || num > mappings.length) {
      return `请输入 1-${mappings.length} 之间的数字`
    }

    const mapping = mappings[num - 1]

    // 二次校验：受限模型只对管理员/白名单开放（防止选择态与渲染态之间配置发生变化）
    const access = service.checkModelAccess(w.userId, { modelMapping: mapping })
    if (!access.allowed) {
      return access.message || ['模型受限', '', '- 要求｜管理员或模型白名单'].join('\n')
    }
    if (!service.isFreePlatform(w.platform)) {
      const freeTrialAccess = await service.checkFreeTrialForModel(w.userId, mapping, w.platform)
      if (!freeTrialAccess.allowed) {
        return freeTrialAccess.message || ['模型不在免费列表', '', '- 说明丨此模型不开放每日免费'].join('\n')
      }
    }

    w.modelId = mapping.modelId
    w.protocol = resolveProtocol(mapping.modelId)
    w.params = {}
    // 按所选模型的契约收窄参数定义：不可用选项不显示、不支持的参数移除（无契约走保守分支）
    const contract = resolveWizardContract(w)
    w.paramDefs = filterParamsForContract(contract, PROTOCOL_PARAMS[w.protocol]?.params ?? [])

    if (!w.paramDefs.length) {
      // 无参数，直接跳到确认
      w.step = 'confirm'
      return renderConfirm(w)
    }
    // OpenAI 组合级约束契约：先选分辨率，再在下一步收窄可用比例（非法组合交互层消失）
    if (usesDependentResolutionFlow(w)) {
      w.step = 'param-resolution'
      return renderResolutionList(w)
    }
    w.step = 'param-select'
    return renderParamList(w)
  }

  /** param-resolution 步骤：先选分辨率，按契约收窄比例后进入 param-select */
  async function handleParamResolution(w: WizardSession, text: string): Promise<string | void> {
    const levels = resolutionLevelsOf(w)
    // 兜底：契约/配置在会话期间变化导致无表可查时回到单页参数流
    if (!levels.length) {
      w.step = 'param-select'
      if (!paramDefsOf(w).length) { w.step = 'confirm'; return renderConfirm(w) }
      return renderParamList(w)
    }

    let level: string
    if (text === '跳过' || text === 'skip') {
      level = levels[0]
    } else {
      const num = parseInt(text, 10)
      if (isNaN(num) || num < 1 || num > levels.length) {
        return `请输入 1-${levels.length} 之间的编号，或回复「跳过」使用默认`
      }
      level = levels[num - 1]
    }

    w.params['resolution'] = level
    narrowParamDefsForResolution(w, level)
    // 收窄后若无剩余参数（极端：比例唯一且无其他参数），直接进确认
    if (!paramDefsOf(w).length) {
      w.step = 'confirm'
      return renderConfirm(w)
    }
    w.step = 'param-select'
    return renderParamList(w)
  }

  /** param-select 步骤：一次性列出所有参数，逗号分隔输入 */
  async function handleParamSelect(w: WizardSession, text: string): Promise<string | void> {
    if (!w.protocol) { w.step = 'confirm'; return renderConfirm(w) }
    const params = paramDefsOf(w)
    if (!params.length) { w.step = 'confirm'; return renderConfirm(w) }

    // 「跳过」→ 全部使用默认值（过滤后的默认值必为合法组合）
    if (text === '跳过' || text === 'skip') {
      for (const p of params) {
        w.params[p.key] = p.default
      }
      w.step = 'confirm'
      return renderConfirm(w)
    }

    // 解析逗号分隔输入
    const parts = text.split(',').map(s => s.trim()).filter(Boolean)
    if (parts.length === 0) {
      return '请输入逗号分隔的参数值，或回复「跳过」使用全部默认值'
    }

    // 遍历参数列表，按顺序取对应位置的值；不足部分用默认值
    for (let i = 0; i < params.length; i++) {
      const p = params[i]
      if (i < parts.length && parts[i]) {
        const raw = parts[i]
        if (p.type === 'enum') {
          const optNum = parseInt(raw, 10)
          if (isNaN(optNum) || optNum < 1 || optNum > (p.options?.length ?? 0)) {
            return `"${p.label}" 请输入 1-${p.options?.length} 之间的编号`
          }
          w.params[p.key] = p.options![optNum - 1]
        } else {
          const val = parseFloat(raw)
          if (isNaN(val)) {
            const range = p.min != null && p.max != null ? `（${p.min}-${p.max}）` : ''
            return `"${p.label}" 请输入数字${range}`
          }
          if (p.min != null && val < p.min) return `"${p.label}" 最小值 ${p.min}`
          if (p.max != null && val > p.max) return `"${p.label}" 最大值 ${p.max}`
          w.params[p.key] = val
        }
      } else {
        // 未提供对应位置 → 使用默认值
        w.params[p.key] = p.default
      }
    }

    // OpenAI 契约：「分辨率 × 比例」组合在输入时即时校验（单选项过滤排除不了组合冲突，
    // 如契约表有 1K 和 16:9 但无 1K+16:9 的固定 size）；非法即时报错重选，不再等确认后失败
    const contract = resolveWizardContract(w)
    if (contract?.protocol === 'openai' && contract.openai?.size) {
      const resolution = w.params['resolution']
      const aspectRatio = w.params['aspectRatio']
      if (resolution !== undefined || aspectRatio !== undefined) {
        const sizeResult = resolveOpenAiSize({
          resolution: resolution !== undefined ? String(resolution) : undefined,
          aspectRatio: aspectRatio !== undefined ? String(aspectRatio) : undefined,
          capability: contract.openai.size,
        })
        if (!sizeResult.ok) {
          return `参数组合不被当前模型接受｜${sizeResult.error}，请重新输入`
        }
      }
    }

    w.step = 'confirm'
    return renderConfirm(w)
  }

  /** confirm 步骤：确认 → 清理会话 → 生成；取消 → 退出 */
  async function handleConfirm(session: Session, w: WizardSession, text: string): Promise<string | void> {
    const t = text.trim().toLowerCase()
    if (t === '确认' || t === 'confirm' || t === 'y' || t === 'yes') {
      // 生成前二次校验受限模型（防止绕过 handleModelSelect）
      if (w.modelId) {
        const access = checkModelAccessByModelId(w.userId, w.modelId)
        if (!access.allowed) {
          wizardSessions.cancel(w.sessionKey)
          return access.message || ['模型受限', '', '- 要求｜管理员或模型白名单'].join('\n')
        }
      }

      // 先清理向导会话，释放用户状态（用户可立刻发新命令）
      wizardSessions.cancel(w.sessionKey)

      // -add 追加内容并入 prompt（wizard 内部不再单独产生 MJ flag；下方统一走公共层）
      let finalPrompt = w.prompt ?? ''
      if (w.preCustomAdditions?.length) {
        finalPrompt = [finalPrompt, ...w.preCustomAdditions]
          .map(s => s.trim())
          .filter(Boolean)
          .join(' - ')
      }

      // 使用公共层完成契约参数补全（contract-driven 分支 + 未知回退到 PROTOCOL_PARAMS）。
      // wizard 收集到的 w.params 作为显式值，命令行 flag（w.preResolution / preAspectRatio）
      // 作为兜底，未提供的参数由 param-resolver / PROTOCOL_PARAMS 补齐。
      const wizardMapping = w.modelId ? findMappingByModelId(w.modelId) : undefined
      const wizardOperation = wizardOperationOf(w.mode)
      const wizardContract = wizardMapping
        ? service.resolveContractForMapping(wizardMapping, wizardOperation)
        : undefined
      let requestContext
      try {
        const built = buildProtocolRequestContext({
          protocol: w.protocol,
          modelMapping: wizardMapping,
          operation: wizardOperation,
          ...(wizardContract ? { contractId: wizardContract.id } : {}),
          explicit: {
            resolution: (w.params.resolution as string | undefined) ?? w.preResolution,
            aspectRatio: (w.params.aspectRatio as string | undefined) ?? w.preAspectRatio,
            imageSize: w.params.imageSize as string | undefined,
            ar: w.params.ar as string | undefined,
            stylize: w.params.stylize as number | string | undefined,
            n: typeof w.params.n === 'number' ? w.params.n : undefined,
            numImages: typeof w.params.n === 'number' ? w.params.n : undefined,
          },
          defaultNumImages: getConfig().defaultNumImages || 1,
          existingPrompt: finalPrompt,
        })
        if (built.rejectedParams && built.rejectedParams.length > 0) {
          throw new ContractRejectedParamsError(built.rejectedParams)
        }
        requestContext = built.requestContext
      } catch (error) {
        if (error instanceof ContractRejectedParamsError) return error.message
        throw error
      }

      // 兼容 wizard 旧行为：即使 catalog 中未拿到 modelMapping，也把 modelId 透传下去
      if (w.modelId && !requestContext.modelId) requestContext.modelId = w.modelId

      // MJ 类协议的 --ar / --stylize 由公共层写入 requestContext.promptAppends；
      // 立即拼接到 finalPrompt，与命令入口保持一致
      finalPrompt = applyPromptAppends(finalPrompt, requestContext.promptAppends)
      if (requestContext.promptAppends) delete requestContext.promptAppends

      // 调用编排器（失败时 orchestrator 已有的错误处理会发消息给用户）
      if (w.mode === 'text-to-image') {
        return handlers.executeTextToImage(
          session,
          finalPrompt,
          requestContext,
          undefined,
          w.commandName ?? '文生图',
          w.commandName,
        )
      }
      if (w.mode === 'compose-image') {
        return handlers.executeComposeImage(
          session,
          finalPrompt,
          requestContext,
          undefined,
          w.commandName ?? '合成图',
          w.commandName,
          // 图片已由向导显式收集，忽略「确认」消息可能引用的无关图片
          { includeQuote: false, initialImages: w.imageUrls ?? [] },
        )
      }
      return handlers.executeImageToImage(
        session,
        w.imageUrls?.[0],
        finalPrompt,
        requestContext,
        undefined,
        w.commandName ?? '图生图',
        w.commandName,
        // 图片已由向导显式收集，忽略「确认」消息可能引用的无关图片
        { includeQuote: false },
      )
    }

    if (t === '取消' || t === 'cancel') {
      wizardSessions.cancel(w.sessionKey)
      return '已取消生成'
    }

    return '回复「确认」开始生成，或回复「取消」放弃'
  }

  // ─── 对外接口 ──────────────────────────────────────────────────────────────

  /**
   * 向导会话键：platform:channelId:userId —— 向导按频道隔离。
   * 同一账户在私聊与各个群里各自独立准备向导，其他频道的消息对本频道向导完全透明；
   * 向导回复、确认与生成结果只投递到启动向导的频道。
   * 「同一账户同一时刻只跑一个任务」由编排器层的 UserManager 任务锁保证，与向导键无关。
   * 缺少 channelId 时返回 undefined（安全失败）：命令拒绝启动，中间件放行，
   * 绝不回退为用户级共享键（2026-10-27 串线事故根因）。
   */
  function wizardScopeKey(session: Session): string | undefined {
    const channelId = typeof session.channelId === 'string' && session.channelId ? session.channelId : undefined
    if (!channelId || !session.userId) return undefined
    return `${session.platform}:${channelId}:${session.userId}`
  }

  /** 频道证据字段：统一附加到向导日志，便于事后仅凭插件日志还原消息来源 */
  function channelFields(session: Session): Record<string, unknown> {
    return {
      channelId: session.channelId ?? '',
      guildId: session.guildId ?? '',
      isDirect: session.isDirect ?? null,
    }
  }

  function handleCommand(
    session: Session,
    commandName: string,
    argv?: Argv,
    imgParam?: unknown,
    inlineText?: string,
  ): Promise<string | void> {
    const userId = session.userId
    if (!userId) return Promise.resolve('无法识别用户身份')
    const userName = session.username || session.author?.name || userId
    const scopeKey = wizardScopeKey(session)
    if (!scopeKey) {
      logger.warn('向导拒绝启动：缺少频道标识', { userId, platform: session.platform ?? '', command: commandName, ...channelFields(session) })
      return Promise.resolve('无法识别会话频道，无法启动生成向导')
    }

    // 判断模式（Bug 4：合成图不再错走文生图向导）
    let mode: 'text-to-image' | 'image-to-image' | 'compose-image' = 'text-to-image'
    const style = service.getStylePreset(commandName)
    if (style) {
      mode = style.mode === 'text-to-image'
        ? 'text-to-image'
        : style.mode === 'compose-image'
          ? 'compose-image'
          : 'image-to-image'
    } else if (commandName === '图生图') {
      mode = 'image-to-image'
    } else if (commandName === '合成图') {
      mode = 'compose-image'
    }

    // 使用统一解析器提取 flags（-1k/-16:9/-add ...）与模型后缀，避免把命令词/flags
    // 塞进最终 prompt。argv 缺失时回退到原始 session.content 解析（保底不影响功能）。
    const config = getConfig()
    const modelIndex = buildModelMappingIndex(config.modelMappings)
    let preModifiers: ImageGenerationModifiers = { customAdditions: [] }
    if (argv) {
      preModifiers = parseStyleCommandModifiers(argv, imgParam, modelIndex)
    }

    // 提取图片：优先从 imgParam / quote 收集；仅在无 argv 时才回退到 raw content 解析
    let imageUrls: string[] = []
    if (imgParam && typeof imgParam === 'object' && (imgParam as any).attrs?.src) {
      imageUrls.push((imgParam as any).attrs.src)
    } else if (typeof imgParam === 'string' && isSupportedImageUrl(imgParam)) {
      imageUrls.push(imgParam)
    }
    if (session.quote?.elements) {
      const qImages = h.select(session.quote.elements, 'img')
      for (const img of qImages) {
        if (img.attrs.src) imageUrls.push(img.attrs.src)
      }
    }
    if (!argv) {
      // 回退：从原始 content 解析出图片（老路径）
      const parsedFallback = parseMessageImagesAndText(session.content ?? '')
      for (const img of parsedFallback.images) {
        if (img.attrs?.src) imageUrls.push(img.attrs.src)
      }
    } else {
      // 有 argv 时也再从 content 提图（Koishi argv 不总能拿到 <img>）
      const parsedContent = parseMessageImagesAndText(session.content ?? '')
      for (const img of parsedContent.images) {
        if (img.attrs?.src) imageUrls.push(img.attrs.src)
      }
    }

    // 干净的 prompt 文本：优先 argv 提供的 [prompt:text]（Koishi 已剥离 flags），
    // 无 argv 时回退到 content 中的纯文本
    let cleanInlinePrompt: string | undefined
    if (typeof inlineText === 'string' && inlineText.trim()) {
      cleanInlinePrompt = stripImageCommandControls(inlineText, modelIndex)
    } else if (!argv) {
      const parsedFallback = parseMessageImagesAndText(session.content ?? '')
      cleanInlinePrompt = parsedFallback.text?.trim() || undefined
    }

    // 启动会话
    const result = wizardSessions.start(scopeKey, userId, userName, mode, {
      prompt: style?.prompt || undefined,
      mode: !!style?.prompt,
      commandName,
      channelId: session.channelId,
      guildId: session.guildId ?? undefined,
      isDirect: typeof session.isDirect === 'boolean' ? session.isDirect : undefined,
    })
    if ('conflict' in result) {
      detailLog('启动冲突', { scope: scopeKey, command: commandName, mode, ...channelFields(session) })
      return Promise.resolve(result.message)
    }
    const w = result
    detailLog('会话启动', { scope: scopeKey, command: commandName, mode, step: w.step, platform: session.platform ?? '', ...channelFields(session) })

    // 记录命令行已解析的 flag 类参数
    if (preModifiers.resolution) w.preResolution = preModifiers.resolution
    if (preModifiers.aspectRatio) w.preAspectRatio = preModifiers.aspectRatio
    if (preModifiers.customAdditions?.length) w.preCustomAdditions = preModifiers.customAdditions

    // 记录会话所在平台，用于后续渲染步骤（免计费平台省略成本文案）
    if (session.platform) w.platform = session.platform

    // 图生图：保存图片（1 张）；合成图：保存图片（2-8 张）
    if (mode === 'image-to-image' && imageUrls.length > 0) {
      w.imageUrls = imageUrls.slice(0, 1)
    }
    if (mode === 'compose-image' && imageUrls.length > 0) {
      w.imageUrls = imageUrls.slice(0, 8)
    }

    // 预设命令（带锁定 prompt）：图生图缺图先收图，合成图不足 2 张时先收图，其余直接进模型选择
    if (style?.prompt) {
      if (mode === 'image-to-image' && !w.imageUrls?.length) {
        return Promise.resolve('请先发送 1 张图片')
      }
      if (mode === 'compose-image' && (w.imageUrls?.length ?? 0) < 2) {
        return Promise.resolve(`请发送至少 2 张图片（2-8 张，已收到 ${w.imageUrls?.length ?? 0} 张）`)
      }
      w.step = 'model-select'
      return Promise.resolve(renderModelList(userId, w.platform))
    }

    // 行内 prompt
    if (cleanInlinePrompt) {
      // 图生图但无图 → 仍需要图片
      if (mode === 'image-to-image' && !w.imageUrls?.length) {
        w.prompt = cleanInlinePrompt
        return Promise.resolve('请先发送 1 张图片')
      }
      // 合成图但不足 2 张 → 仍需要图片
      if (mode === 'compose-image' && (w.imageUrls?.length ?? 0) < 2) {
        w.prompt = cleanInlinePrompt
        return Promise.resolve(`请发送至少 2 张图片（2-8 张，已收到 ${w.imageUrls?.length ?? 0} 张）`)
      }
      w.prompt = cleanInlinePrompt
      w.step = 'model-select'
      return Promise.resolve(renderModelList(userId, w.platform))
    }

    // 图生图无图 → 提示发图
    if (mode === 'image-to-image' && !w.imageUrls?.length) {
      return Promise.resolve('请先发送 1 张图片')
    }

    // 图生图已有图但无描述 → 提示修改描述（此前误用文生图文案）
    if (mode === 'image-to-image') {
      return Promise.resolve('请输入修改描述')
    }

    // 合成图：按已收集图片数提示
    if (mode === 'compose-image') {
      const count = w.imageUrls?.length ?? 0
      if (count >= 2) return Promise.resolve('请输入合成描述')
      return Promise.resolve(`请发送至少 2 张图片（2-8 张${count > 0 ? `，已收到 ${count} 张` : ''}）`)
    }

    return Promise.resolve('请发送画面描述')
  }

  function getMiddleware() {
    return async (session: Session, next: () => Promise<void | Fragment>): Promise<void | Fragment | string> => {
      const userId = session.userId
      if (!userId) return next()
      // 缺少频道标识：安全失败，放行；不得回退为用户级键去命中其他频道的向导
      const scopeKey = wizardScopeKey(session)
      if (!scopeKey) return next()

      // 超时回收提醒（Bug 3.3）：用户超时后第一次在原频道发消息时提醒一次，
      // 随后放行该消息（新指令等仍可正常执行），不再静默落空
      const expired = wizardSessions.takeIfExpired(scopeKey)
      if (expired) {
        detailLog('会话超时回收', { scope: scopeKey, step: expired.step, mode: expired.mode, ...channelFields(session) })
        await session.send('之前的生成向导已超时退出，请重新发起指令')
        return next()
      }

      // 仅处理有活跃向导会话的消息；无会话则完全放行
      const w = wizardSessions.get(scopeKey)
      if (!w) return next()
      if (w.step === 'generating') return next()

      // 二次防御：会话记录的频道必须与当前消息一致，否则视为串线风险，放行且不触碰向导
      if (w.channelId !== undefined && w.channelId !== session.channelId) {
        logger.warn('向导频道不一致，放行消息', { scope: scopeKey, wizardChannelId: w.channelId, ...channelFields(session) })
        return next()
      }

      const parsed = parseMessageImagesAndText(session.content ?? '')
      const text = (parsed.text ?? '').trim()
      const images = parsed.images.map(i => i.attrs?.src).filter(Boolean) as string[]

      const inputSummary = { scope: scopeKey, step: w.step, mode: w.mode, text: text.slice(0, 40), images: images.length, ...channelFields(session) }
      detailLog('收到输入', inputSummary)

      /** 记录步骤处理结果并发送回复（统一出口）。
       *  Koishi v4 中间件返回字符串只拦截消息、不会自动发送——必须显式 session.send。
       *  非终态回复加步骤上下文前缀；发送后返回 void 拦截该消息。 */
      const replyWith = async (event: string, reply: string | void, extra?: Record<string, unknown>): Promise<void> => {
        detailLog(event, { ...inputSummary, nextStep: w.step, reply: summarizeReply(reply), ...extra })
        if (typeof reply === 'string' && reply) {
          const text = extra?.nextStep === '-' ? reply : `${stepPrefix(w)}\n${reply}`
          try {
            await session.send(text)
          } catch (sendError) {
            logger.warn('向导回复发送失败', { ...inputSummary, message: sendError instanceof Error ? sendError.message : String(sendError) })
          }
        }
      }

      // 收到向导相关消息即视为活动，刷新每步超时
      wizardSessions.touch(w)

      // 向导控制命令
      if (text === '取消' || text === 'cancel') {
        wizardSessions.cancel(scopeKey)
        return replyWith('用户取消', '已退出生成向导', { nextStep: '-' })
      }
      if (text === '上一步' || text === 'back') {
        if (w.step === 'await-prompt') {
          if (w.mode === 'image-to-image' && w.imageUrls?.length && !w.prompt) {
            return replyWith('返回上一步', '上一步：请重新发送 1 张图片')
          }
          return replyWith('返回上一步', '已在第一步，无法返回')
        }
        if (w.step === 'model-select') {
          w.prompt = undefined
          w.step = 'await-prompt'
          if (w.mode === 'compose-image') {
            return replyWith('返回上一步', `已收到 ${w.imageUrls?.length ?? 0} 张；继续发图或发送合成描述`)
          }
          return replyWith('返回上一步', w.mode === 'image-to-image'
            ? (w.imageUrls?.length ? '请输入修改描述' : '请先发送 1 张图片')
            : '请重新发送画面描述')
        }
        if (w.step === 'param-resolution') {
          w.params = {}
          w.step = 'model-select'
          return replyWith('返回上一步', renderModelList(userId, w.platform))
        }
        if (w.step === 'param-select') {
          w.params = {}
          // 依赖式参数流：回到分辨率选择页，并恢复未收窄的参数定义
          if (usesDependentResolutionFlow(w)) {
            const contract = resolveWizardContract(w)
            w.paramDefs = filterParamsForContract(contract, (w.protocol ? PROTOCOL_PARAMS[w.protocol]?.params : undefined) ?? [])
            w.step = 'param-resolution'
            return replyWith('返回上一步', renderResolutionList(w))
          }
          w.step = 'model-select'
          return replyWith('返回上一步', renderModelList(userId, w.platform))
        }
        if (w.step === 'confirm') {
          w.params = {}
          // 依赖式参数流：分辨率也需重选，回到分辨率页并恢复参数定义
          if (usesDependentResolutionFlow(w)) {
            const contract = resolveWizardContract(w)
            w.paramDefs = filterParamsForContract(contract, (w.protocol ? PROTOCOL_PARAMS[w.protocol]?.params : undefined) ?? [])
            w.step = 'param-resolution'
            return replyWith('返回上一步', renderResolutionList(w))
          }
          w.step = 'param-select'
          return replyWith('返回上一步', w.protocol ? renderParamList(w) : renderModelList(userId, w.platform))
        }
        return replyWith('返回上一步', '已在第一步，无法返回')
      }
      if (text === '?帮助' || text === '？帮助' || text === 'help') {
        return replyWith('查看帮助', renderHelp())
      }

      // 图生图/合成图：后续步骤（选模型/参数/确认）中补发或更换图片。
      // 此前这些步骤只取文本，图片消息会被静默吞掉。
      // 图生图替换（限 1 张）；合成图追加（上限 8 张）。
      if (images.length > 0 && w.mode !== 'text-to-image' && w.step !== 'await-prompt') {
        if (w.mode === 'image-to-image') {
          w.imageUrls = images.slice(0, 1)
        } else {
          w.imageUrls = [...(w.imageUrls ?? []), ...images].slice(0, 8)
        }
        if (!text) {
          const prefix = w.mode === 'compose-image'
            ? `已更新图片（当前 ${w.imageUrls!.length} 张）`
            : '已更新图片'
          if (w.step === 'model-select') return replyWith('更新图片', `${prefix}\n${renderModelList(userId, w.platform)}`)
          if (w.step === 'param-resolution') return replyWith('更新图片', `${prefix}\n${renderResolutionList(w)}`)
          if (w.step === 'param-select') return replyWith('更新图片', `${prefix}\n${w.protocol ? renderParamList(w) : renderModelList(userId, w.platform)}`)
          if (w.step === 'confirm') return replyWith('更新图片', `${prefix}\n${renderConfirm(w)}`)
        }
        // 图片已更新；若同时带有文本则继续按当前步骤处理
      }

      // 按步骤路由（经 try/catch 兜住 session.send 失败：发送失败不回退到返回值，
      // 防止用户收到重复消息——detail 日志已有记录，用户侧直接无回复并可在日志定位）
      try {
        switch (w.step) {
          case 'await-prompt':
            return await replyWith('输入描述', await handleAwaitPrompt(w, session, text, images))
          case 'model-select':
            return await replyWith('选择模型', await handleModelSelect(w, text), { model: w.modelId ?? '' })
          case 'param-resolution':
            return await replyWith('选择分辨率', await handleParamResolution(w, text), { resolution: String(w.params['resolution'] ?? '') })
          case 'param-select':
            return await replyWith('设置参数', await handleParamSelect(w, text))
          case 'confirm': {
            const reply = await handleConfirm(session, w, text)
            // 会话已在 handleConfirm 入口删除（成功或失败回执路径），同步返回值视为终态不加步骤前缀
            const terminal = !wizardSessions.get(scopeKey) || typeof reply === 'string'
            return await replyWith('确认步骤', reply, { confirmed: terminal, nextStep: terminal ? '-' : w.step })
          }
          default:
            return next()
        }
      } catch (err) {
        logger.warn('向导步骤处理失败', { ...inputSummary, message: err instanceof Error ? err.message : String(err) })
        return
      }
    }
  }

  return { handleCommand, getMiddleware }
}
