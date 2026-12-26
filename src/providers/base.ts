import type { Context, Logger } from 'koishi'

import {
  AuthenticationError,
  BadRequestError,
  ContentFilterError,
  ParseError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  normalizeProviderError,
} from './errors.js'
import { sanitizeError, sanitizeString } from './utils.js'
import type {
  BaseProviderOptions,
  ImageGeneratedCallback,
  ImageGenerationOptions,
  ImageProvider,
} from './types.js'
import { withRetry, type RetryOptions } from './policies/retry.js'
import { withTimeout } from './policies/timeout.js'
import { isDetailLogLevel, normalizeLogLevel } from '../shared/logging.js'

/**
 * BaseImageProvider（7.2 节）
 *
 * 所有图像 Provider 子类的基类，统一负责：
 * - 构造参数管理
 * - 请求头构造
 * - 超时 / 重试 / 错误归一化
 * - 流式回调安全调用
 *
 * 子类只需要实现 generateImages() 即可。
 */
export abstract class BaseImageProvider implements ImageProvider {
  /** Provider 标识，由子类设定 */
  abstract readonly name: string

  /** 最近一次生成调用返回的 usage.total_tokens（后生成定价用）。null 表示未获取到或调用尚未完成。 */
  lastTotalTokens: number | null = null

  /** 最近一次生成调用返回的 usage.input_tokens（per-token 精确结算用）。 */
  lastInputTokens: number | null = null

  /** 最近一次生成调用返回的 usage.output_tokens（per-token 精确结算用）。 */
  lastOutputTokens: number | null = null

  /** 最近一次生成调用响应头里的 x-routing-group（new-api 路由分组，后生成结算用）。 */
  lastRoutingGroup: string | null = null

  /**
   * 最近一次生成调用响应头里的 request-id（x-api-request-id / x-oneapi-request-id / x-request-id）。
   * 用于结算路径按 `/api/log/self?request_id=…` 查权威 quota → 真实美元 = quota / quotaPerUnit。
   */
  lastRequestId: string | null = null

  protected readonly ctx: Context
  protected readonly logger: Logger
  protected readonly apiKey: string
  protected readonly modelId: string
  protected readonly apiBase: string | undefined
  protected readonly apiTimeoutSeconds: number
  protected readonly logLevel: BaseProviderOptions['logLevel']
  protected readonly extraHeaders: Record<string, string>

  constructor(options: BaseProviderOptions) {
    this.ctx = options.ctx
    this.apiKey = options.apiKey
    this.modelId = options.modelId
    this.apiBase = options.apiBase?.replace(/\/$/, '') || undefined
    this.apiTimeoutSeconds = options.apiTimeout
    this.logLevel = normalizeLogLevel(options.logLevel)
    this.extraHeaders = options.extraHeaders ?? {}
    this.logger = options.ctx.logger(options.loggerName ?? 'aka-ai-image-generator:provider')
  }

  abstract generateImages(
    prompt: string,
    imageUrls: string | string[],
    numImages: number,
    options?: ImageGenerationOptions,
    onImageGenerated?: ImageGeneratedCallback
  ): Promise<string[]>

  // -------- 通用工具 --------

  protected shouldLogDetail(): boolean {
    return isDetailLogLevel(this.logLevel)
  }

  /** 构造常规 Bearer 鉴权头 */
  protected buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      ...this.extraHeaders,
      ...extra,
    }
  }

  /** 获取以毫秒为单位的超时阈值 */
  protected getTimeoutMs(): number {
    return Math.max(0, this.apiTimeoutSeconds * 1000)
  }

  /**
   * 用 timeout 包装 promise；超时抛 TimeoutError。
   *
   * 子类一般不必直接调用，可通过 callApi 的封装。
   */
  protected withTimeout<T>(promise: Promise<T>, message?: string): Promise<T> {
    return withTimeout(promise, {
      timeoutMs: this.getTimeoutMs(),
      message,
      providerName: this.name,
    })
  }

  /**
   * 在 retry + timeout 包装下执行一次 API 调用。
   *
   * @param fn 实际的 HTTP 请求执行体
   * @param retryOptions 自定义重试配置（可省略）
   */
  protected async callApi<T>(
    fn: () => Promise<T>,
    retryOptions?: Omit<RetryOptions, 'providerName' | 'onRetry'>
  ): Promise<T> {
    return withRetry(
      () =>
        this.withTimeout(fn()).catch((err: unknown) => {
          throw this.handleProviderError(err)
        }),
      {
        providerName: this.name,
        onRetry: (err, attempt, delayMs) => {
          this.logger.warn(
            'provider=%s event=retry attempt=%d delay_ms=%d code=%s status=%s retryable=%s message=%s context=%s',
            this.name,
            attempt,
            delayMs,
            err.code,
            err.statusCode ?? '-',
            err.retryable,
            sanitizeString(err.message),
            safeStringify(err.context),
          )
        },
        ...retryOptions,
      }
    )
  }

  /** Koishi 在响应头可用后调用 decoder，读体中断时仍能查单。 */
  protected async postImage<T>(endpoint: string, data: unknown, headers: Record<string, string>): Promise<T> {
    return this.callApiOnce(async () => {
      const started = Date.now()
      let phase = 'await_headers'
      let requestId: string | null = null
      const capture = (h?: Headers) => {
        requestId = h?.get?.('x-api-request-id')?.trim()
          || h?.get?.('x-oneapi-request-id')?.trim()
          || h?.get?.('x-request-id')?.trim() || null
        this.lastRequestId = requestId
        this.lastRoutingGroup = h?.get?.('x-routing-group')?.trim() || null
      }
      const trace = (failed = false) => {
        if (!failed && !this.shouldLogDetail()) return
        const id = requestId && /^[a-zA-Z0-9_.:-]{1,160}$/.test(requestId) ? sanitizeString(requestId) : '-'
        const message = 'provider=%s event=image_http phase=%s elapsed_ms=%d request_id=%s failed=%s'
        const args = [this.name, phase, Date.now() - started, id, failed]
        if (failed) this.logger.warn(message, ...args)
        else this.logger.info(message, ...args)
      }
      trace()
      try {
        const response = await this.ctx.http(endpoint, {
          method: 'POST', data, headers, timeout: this.getTimeoutMs(),
          responseType: async (raw: Response) => {
            capture(raw.headers)
            phase = 'read_body'
            trace()
            const text = await raw.text()
            phase = 'parse_json'
            trace()
            try {
              return JSON.parse(text) as T
            } catch {
              throw new ParseError('图像响应不是完整的 JSON', { providerName: this.name })
            }
          },
        })
        if (phase === 'await_headers') capture(response.headers)
        phase = 'decoded'
        trace()
        return response.data as T
      } catch (error) {
        // 非 2xx 响应由 Koishi 直接抛出，不经过自定义 decoder。
        const response = (error as { response?: { headers?: Headers } } | null)?.response
        if (response) {
          phase = 'http_error'
          capture(response.headers)
        }
        trace(true)
        throw error
      }
    })
  }

  /**
   * 非幂等调用（生成 / 编辑 / MJ submit）：上游已受理的请求在超时或 5xx 后重发会造成
   * 供应商重复计费，因此只对 429（上游明确拒绝、未计费）重试，其余错误直接抛出。
   */
  protected async callApiOnce<T>(fn: () => Promise<T>): Promise<T> {
    return this.callApi(fn, {
      shouldRetry: (err: ProviderError) => err instanceof RateLimitError,
    })
  }

  /**
   * 把异常归一化为 ProviderError 子类，并把内容审核类的关键字识别成 ContentFilterError。
   * 子类如果需要识别更具体的错误码，可重写本方法。
   */
  protected handleProviderError(error: unknown): ProviderError {
    const normalized = normalizeProviderError(error, this.name)

    // 已经是具体子类则直接返回
    if (
      normalized instanceof AuthenticationError ||
      normalized instanceof RateLimitError ||
      normalized instanceof BadRequestError ||
      normalized instanceof TimeoutError ||
      normalized instanceof ContentFilterError
    ) {
      return normalized
    }

    // 内容审核兜底（不同 Provider 关键词不同；子类可覆盖）
    if (isContentFilterMessage(normalized.message)) {
      return new ContentFilterError(normalized.message, {
        providerName: this.name,
        statusCode: normalized.statusCode,
        cause: normalized.cause,
      })
    }

    return normalized
  }

  /**
   * 流式回调安全包装：把回调失败转换为 Promise.reject，但不影响 Provider 内部状态。
   */
  protected async fireImageCallback(
    onImageGenerated: ImageGeneratedCallback | undefined,
    imageUrl: string,
    index: number,
    total: number
  ): Promise<void> {
    if (!onImageGenerated) return
    try {
      await onImageGenerated(imageUrl, index, total)
    } catch (err) {
      this.logger.error('provider=%s event=callback_failed index=%d total=%d error=%s', this.name, index, total, describeError(sanitizeError(err)))
      throw err
    }
  }
}

// -------- internal helpers --------

const CONTENT_FILTER_KEYWORDS = [
  'safety system',
  'content_policy_violation',
  'content policy',
  'safety_violation',
  'image_generation_user_error',
  'inappropriate',
  '违规',
  '违反',
  '内容审核',
]

function isContentFilterMessage(message: string): boolean {
  const lower = message.toLowerCase()
  return CONTENT_FILTER_KEYWORDS.some((kw) => lower.includes(kw.toLowerCase()))
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return String(value)
  }
}
