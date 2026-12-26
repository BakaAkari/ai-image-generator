import { describe, expect, test, vi } from 'vitest'

import { OpenAIProvider } from '../../src/providers/openai.js'
import { GeminiProvider } from '../../src/providers/gemini.js'
import { getContractById } from '../../src/contracts/registry.js'

const GEN = getContractById('newapi.openai.gpt-image-2.generate')!

function makeCtx(impl: (url: string, config: any) => Promise<unknown>) {
  const http = Object.assign(vi.fn(impl), { post: vi.fn(impl), get: vi.fn() })
  const warn = vi.fn()
  const ctx = {
    http,
    logger: () => ({ info: () => {}, warn, error: () => {}, debug: () => {} }),
  } as any
  return { ctx, http, warn }
}

describe('non-idempotent provider calls are not re-submitted', () => {
  test('truncated responses retain only their own upstream ID and are never resubmitted', async () => {
    const run = async (id: string) => {
      const { ctx, http, warn } = makeCtx(async (_, config) => {
        const headers = new Headers({ 'x-api-request-id': id })
        await config.responseType(new Response('{"private-payload":', { headers }))
      })
      const provider = new OpenAIProvider({ ctx, apiKey: 'k', modelId: 'gpt-image-2', apiBase: 'https://api.test/v1', apiTimeout: 1, loggerName: 't' })
      await expect(provider.generateImages('cat', '', 1, { contract: GEN, operation: 'text-to-image', contractFields: {}, numImages: 1 } as any))
        .rejects.toMatchObject({ code: 'PARSE_ERROR' })
      expect(http).toHaveBeenCalledTimes(1)
      expect(provider.lastRequestId).toBe(id)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private-payload')
    }
    await Promise.all([run('req-a'), run('req-b')])
  })

  test('OpenAI generate: timeout is thrown after a single POST (no duplicate upstream billing)', async () => {
    const { ctx, http } = makeCtx(async () => {
      const err: any = new Error('request timeout')
      err.code = 'ETIMEDOUT'
      throw err
    })
    const provider = new OpenAIProvider({ ctx, apiKey: 'k', modelId: 'gpt-image-2', apiBase: 'https://api.test/v1', apiTimeout: 1, loggerName: 't' })
    await expect(provider.generateImages('cat', '', 1, { contract: GEN, operation: 'text-to-image', contractFields: {}, numImages: 1 } as any))
      .rejects.toBeTruthy()
    expect(http).toHaveBeenCalledTimes(1)
  })

  test('OpenAI generate: 5xx is thrown after a single POST', async () => {
    const { ctx, http } = makeCtx(async () => {
      const err: any = new Error('bad gateway')
      err.response = { status: 502, data: { error: { message: 'upstream' } } }
      throw err
    })
    const provider = new OpenAIProvider({ ctx, apiKey: 'k', modelId: 'gpt-image-2', apiBase: 'https://api.test/v1', apiTimeout: 1, loggerName: 't' })
    await expect(provider.generateImages('cat', '', 1, { contract: GEN, operation: 'text-to-image', contractFields: {}, numImages: 1 } as any))
      .rejects.toBeTruthy()
    expect(http).toHaveBeenCalledTimes(1)
  })

  test('OpenAI generate: 429 (rejected before processing) is still retried', async () => {
    let calls = 0
    const { ctx, http } = makeCtx(async () => {
      calls += 1
      if (calls === 1) {
        const err: any = new Error('rate limited')
        err.response = { status: 429, headers: { 'retry-after': '0' }, data: { error: { message: 'slow down' } } }
        throw err
      }
      return { data: { data: [{ url: 'https://cdn/x.png' }] }, headers: { get: () => null } }
    })
    const provider = new OpenAIProvider({ ctx, apiKey: 'k', modelId: 'gpt-image-2', apiBase: 'https://api.test/v1', apiTimeout: 1, loggerName: 't' })
    const result = await provider.generateImages('cat', '', 1, { contract: GEN, operation: 'text-to-image', contractFields: {}, numImages: 1 } as any)
    expect(result.length).toBe(1)
    expect(http).toHaveBeenCalledTimes(2)
  })

  test('Gemini: API key is sent in x-goog-api-key header, never in the query string; retry log is sanitized', async () => {
    let captured: any
    const { ctx, warn } = makeCtx(async (_url: string, config: any) => {
      captured = config
      const err: any = new Error(`fetch https://g.test/v1beta/models/x:generateContent?key=SECRET-KEY-123 failed`)
      throw err
    })
    const provider = new GeminiProvider({ ctx, apiKey: 'SECRET-KEY-123', modelId: 'gemini-img', apiBase: 'https://g.test', apiTimeout: 1, loggerName: 't' })
    const contract = getContractById('newapi.gemini.2-5.generate') ?? ({ id: 'x', protocol: 'gemini', operation: 'text-to-image', modelIds: '*', fields: [] } as any)
    await expect(provider.generateImages('cat', '', 1, { contract, operation: 'text-to-image', contractFields: {}, numImages: 1 } as any))
      .rejects.toBeTruthy()
    expect(captured.headers['x-goog-api-key']).toBe('SECRET-KEY-123')
    expect(captured.params).toBeUndefined()
    for (const call of warn.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('SECRET-KEY-123')
    }
  })
})
