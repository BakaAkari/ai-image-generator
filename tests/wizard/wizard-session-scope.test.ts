/**
 * 向导会话作用域与超时回归。
 *
 * - 会话键为 platform:channelId:userId —— 向导按频道隔离（2026-10-27 串线事故修复）：
 *   同一账户在其他频道的消息对本频道向导完全透明（放行、不回复、不 touch、不改步骤、不取消）；
 *   向导回复、确认与生成结果只投递到启动向导的频道。
 *   防并发不再靠向导键，而是由 UserManager 用户级任务锁在编排器层保证。
 * - 缺少 channelId 时安全失败：命令拒绝启动，中间件放行；不得回退为用户级共享键。
 * - Bug 3.3：每步超时由配置驱动（apiTimeout）；超时回收后用户下一次发消息时
 *   收到一次「已超时退出」提醒，且该消息正常放行。
 */
import { describe, expect, test, vi } from 'vitest'

vi.mock('koishi', () => {
  const parse = (raw: string) => {
    const s = typeof raw === 'string' ? raw : ''
    return s ? [{ type: 'text', attrs: { content: s }, children: [] }] : []
  }
  const select = (elements: any[], selector: string) =>
    Array.isArray(elements) ? elements.filter((el) => el?.type === selector) : []
  return { Argv: class {}, h: { parse, select }, Schema: class {} }
})

import { createWizardHandler } from '../../src/wizard/wizard-handler.js'
import { WizardSessionManager } from '../../src/services/wizard-session.js'

/** 私聊频道（OneBot 私聊 channelId 形如 private:<userId>） */
const PRIVATE = { channelId: 'private:u1', isDirect: true, guildId: undefined }
/** 事故群 */
const GROUP_A = { channelId: '628731557', guildId: '628731557', isDirect: false }
const GROUP_B = { channelId: '100200300', guildId: '100200300', isDirect: false }

function makeSession(content: string, overrides: Record<string, any> = {}) {
  return {
    userId: 'u1',
    username: 'user',
    platform: 'onebot',
    ...PRIVATE,
    content,
    quote: undefined,
    send: vi.fn(),
    ...overrides,
  } as any
}

/** 该会话 send mock 收到的全部文本 */
function sentTo(session: any): string[] {
  return (session.send.mock.calls as any[][]).map(c => String(c[0]))
}

function makeArgv(session: any) {
  // 模拟真实命令 action：argv 存在但无行内 prompt/图片
  return { session, args: [], options: {}, rest: '' } as any
}

function setup(timeoutMs = 120_000, extraConfig: Record<string, unknown> = {}, logger?: any) {
  const sessions = new WizardSessionManager(() => timeoutMs)
  const config = {
    modelMappings: [{ suffix: 'gpt', modelId: 'gpt-image-1' }],
    defaultNumImages: 1,
    ...extraConfig,
  } as any
  const calls: { type: string; args: any[] }[] = []
  const handlers = {
    executeTextToImage: (...args: any[]) => { calls.push({ type: 't2i', args }); return Promise.resolve('t2i') },
    executeImageToImage: (...args: any[]) => { calls.push({ type: 'i2i', args }); return Promise.resolve('i2i') },
    executeComposeImage: (...args: any[]) => { calls.push({ type: 'compose', args }); return Promise.resolve('compose') },
  }
  const service = {
    checkModelAccess: () => ({ allowed: true }),
    checkFreeTrialForModel: () => ({ allowed: true }),
    isFreePlatform: () => true,
    getStylePreset: () => undefined,
    listStylePresets: () => [],
    resolveContractForMapping: () => undefined,
    formatCredits: (n: number) => `${n}`,
  } as any
  const handler = createWizardHandler({
    ctx: { logger: () => logger ?? { info() {}, warn() {}, error() {}, debug() {} } } as any,
    catalog: { current: null },
    service,
    handlers: handlers as any,
    getConfig: () => config,
    wizardSessions: sessions,
  })
  return { handler, sessions, calls }
}

/** 在某频道启动文生图向导（命令入口） */
async function startIn(handler: any, channel: Record<string, any>) {
  const s = makeSession('文生图', channel)
  return handler.handleCommand(s, '文生图', makeArgv(s), undefined, undefined)
}

/** 在某频道把文生图向导从 await-prompt 走到 confirm：描述 → 选模型 1 → 参数跳过 */
async function walkToConfirm(mw: any, channel: Record<string, any>, prompt: string) {
  const next = vi.fn()
  const sPrompt = makeSession(prompt, channel)
  await mw(sPrompt, next)
  expect(sentTo(sPrompt).some(s => s.includes('1 ·'))).toBe(true)
  const sModel = makeSession('1', channel)
  await mw(sModel, next)
  expect(sentTo(sModel).some(s => s.includes('参数设置'))).toBe(true)
  const sSkip = makeSession('跳过', channel)
  await mw(sSkip, next)
  expect(sentTo(sSkip).some(s => s.includes('确认生成'))).toBe(true)
  expect(next).not.toHaveBeenCalled()
}

const KEY_PRIVATE = 'onebot:private:u1:u1'
const KEY_GROUP_A = 'onebot:628731557:u1'
const KEY_GROUP_B = 'onebot:100200300:u1'

describe('向导会话键按频道隔离（platform:channelId:userId）', () => {
  test('私聊启动后，同账户在群里的普通聊天被放行：群无回复，私聊向导步骤与活动时间不变', async () => {
    const { handler, sessions } = setup()
    const next = vi.fn()
    const mw = handler.getMiddleware()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    const w = sessions.get(KEY_PRIVATE)!
    expect(w).toBeDefined()
    const before = w.lastActivityAt
    await new Promise(r => setTimeout(r, 5))

    const sGroup = makeSession('米塔回复意愿我调的很低, 一天也就几块钱', GROUP_A)
    const r = await mw(sGroup, next)

    expect(next).toHaveBeenCalledTimes(1)
    expect(r).toBeUndefined()
    expect(sGroup.send).not.toHaveBeenCalled()
    expect(w.step).toBe('await-prompt')
    expect(w.prompt).toBeUndefined()
    expect(w.lastActivityAt).toBe(before)
  })

  test('反向：群里启动后，私聊消息不能驱动群向导', async () => {
    const { handler, sessions } = setup()
    const next = vi.fn()
    const mw = handler.getMiddleware()

    expect(await startIn(handler, GROUP_A)).toBe('请发送画面描述')
    const w = sessions.get(KEY_GROUP_A)!

    const sPrivate = makeSession('一只猫', PRIVATE)
    await mw(sPrivate, next)

    expect(next).toHaveBeenCalledTimes(1)
    expect(sPrivate.send).not.toHaveBeenCalled()
    expect(w.step).toBe('await-prompt')
    expect(sessions.get(KEY_PRIVATE)).toBeUndefined()
  })

  test('同一用户两个群各自独立：B 的「确认」不启动 A 的任务，B 的「取消」不取消 A', async () => {
    const { handler, sessions, calls } = setup()
    const next = vi.fn()
    const mw = handler.getMiddleware()

    expect(await startIn(handler, GROUP_A)).toBe('请发送画面描述')
    await walkToConfirm(mw, GROUP_A, '一只戴帽子的猫')
    expect(sessions.get(KEY_GROUP_A)!.step).toBe('confirm')

    // B 群尚无向导：确认/取消均被放行、无回复、不触发 A
    const sConfirmB = makeSession('确认', GROUP_B)
    await mw(sConfirmB, next)
    const sCancelB = makeSession('取消', GROUP_B)
    await mw(sCancelB, next)

    expect(next).toHaveBeenCalledTimes(2)
    expect(sConfirmB.send).not.toHaveBeenCalled()
    expect(sCancelB.send).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
    expect(sessions.get(KEY_GROUP_A)!.step).toBe('confirm')

    // B 群自己启动一条向导后再取消：只影响 B
    expect(await startIn(handler, GROUP_B)).toBe('请发送画面描述')
    const sCancelB2 = makeSession('取消', GROUP_B)
    await mw(sCancelB2, next)
    expect(sentTo(sCancelB2).some(s => s.includes('已退出生成向导'))).toBe(true)
    expect(sessions.get(KEY_GROUP_B)).toBeUndefined()
    expect(sessions.get(KEY_GROUP_A)!.step).toBe('confirm')
  })

  test('完整复刻事故序列：私聊启动 → 群文本/?/1/1/1,1/确认 → 全部放行、不进私聊向导、不启动生成', async () => {
    const { handler, sessions, calls } = setup()
    const next = vi.fn()
    const mw = handler.getMiddleware()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    const w = sessions.get(KEY_PRIVATE)!

    const groupMessages = ['米塔回复意愿我调的很低, 一天也就几块钱', '?', '什么玩意', '1', '1', '1,1', '我草, 生成图像插件会串台', '确认']
    const groupSessions = groupMessages.map(m => makeSession(m, GROUP_A))
    for (const s of groupSessions) {
      expect(await mw(s, next)).toBeUndefined()
    }

    expect(next).toHaveBeenCalledTimes(groupMessages.length)
    for (const s of groupSessions) expect(s.send).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
    expect(w.step).toBe('await-prompt')
    expect(w.prompt).toBeUndefined()
    expect(w.modelId).toBeUndefined()

    // 回私聊继续：原向导仍可正常推进
    const sPrompt = makeSession('生成一张AI八角笼的群聊头像, 头像需要扁平化设计', PRIVATE)
    await mw(sPrompt, next)
    expect(w.step).toBe('model-select')
    expect(w.prompt).toBe('生成一张AI八角笼的群聊头像, 头像需要扁平化设计')
    expect(sentTo(sPrompt).some(s => s.includes('1 ·'))).toBe(true)
  })

  test('同频道重复发起仍冲突；同频道「上一步」「取消」仍正常', async () => {
    const { handler, sessions } = setup()
    const next = vi.fn()
    const mw = handler.getMiddleware()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    expect(String(await startIn(handler, PRIVATE))).toContain('已有进行中的生成向导')

    const sPrompt = makeSession('一只猫', PRIVATE)
    await mw(sPrompt, next)
    expect(sessions.get(KEY_PRIVATE)!.step).toBe('model-select')

    const sBack = makeSession('上一步', PRIVATE)
    await mw(sBack, next)
    expect(sessions.get(KEY_PRIVATE)!.step).toBe('await-prompt')
    expect(sentTo(sBack).some(s => s.includes('请重新发送画面描述'))).toBe(true)

    const sCancel = makeSession('取消', PRIVATE)
    await mw(sCancel, next)
    expect(sentTo(sCancel).some(s => s.includes('已退出生成向导'))).toBe(true)
    expect(sessions.get(KEY_PRIVATE)).toBeUndefined()
    expect(next).not.toHaveBeenCalled()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
  })

  test('不同频道可同时准备向导，各自确认各自执行一次', async () => {
    const { handler, calls } = setup()
    const mw = handler.getMiddleware()
    const next = vi.fn()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    expect(await startIn(handler, GROUP_A)).toBe('请发送画面描述')
    await walkToConfirm(mw, PRIVATE, '私聊的猫')
    await walkToConfirm(mw, GROUP_A, '群里的狗')

    await mw(makeSession('确认', PRIVATE), next)
    await mw(makeSession('确认', GROUP_A), next)

    expect(calls).toHaveLength(2)
    expect(calls[0].args[1]).toBe('私聊的猫')
    expect(calls[1].args[1]).toBe('群里的狗')
  })

  test('结果投递：A 频道确认后编排器拿到的是 A 的 session，B 频道零 send', async () => {
    const { handler, calls } = setup()
    const mw = handler.getMiddleware()
    const next = vi.fn()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    await walkToConfirm(mw, PRIVATE, '一只猫')

    // B 频道在 A 确认前后各发一条消息，均应透明
    const sB1 = makeSession('确认', GROUP_A)
    await mw(sB1, next)
    const sConfirmA = makeSession('确认', PRIVATE)
    await mw(sConfirmA, next)
    const sB2 = makeSession('随便聊聊', GROUP_A)
    await mw(sB2, next)

    expect(calls).toHaveLength(1)
    expect(calls[0].args[0]).toBe(sConfirmA)
    expect(sB1.send).not.toHaveBeenCalled()
    expect(sB2.send).not.toHaveBeenCalled()
    expect(sentTo(sConfirmA)).toContain('t2i')
  })

  test('缺少 channelId 时安全失败：命令拒绝启动、中间件放行，不回退为用户级共享键', async () => {
    const { handler, sessions, calls } = setup()
    const mw = handler.getMiddleware()
    const next = vi.fn()

    const noChannel = { channelId: undefined, guildId: undefined, isDirect: undefined }
    const r = await startIn(handler, noChannel)
    expect(String(r)).toContain('无法识别会话频道')
    expect(sessions.getActiveCount()).toBe(0)

    // 已有私聊向导时，无频道消息也不能命中它
    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    const w = sessions.get(KEY_PRIVATE)!
    const sNo = makeSession('一只猫', noChannel)
    await mw(sNo, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(sNo.send).not.toHaveBeenCalled()
    expect(w.step).toBe('await-prompt')
    expect(calls).toHaveLength(0)
  })

  test('中间件二次防御：会话记录的 channelId 与消息不一致时放行', async () => {
    const { handler, sessions } = setup()
    const mw = handler.getMiddleware()
    const next = vi.fn()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    const w = sessions.get(KEY_PRIVATE)!
    expect(w.channelId).toBe('private:u1')
    // 人为制造键与记录不一致（模拟将来键规则被改坏的情形）
    w.channelId = 'somewhere-else'

    const s = makeSession('一只猫', PRIVATE)
    await mw(s, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(s.send).not.toHaveBeenCalled()
    expect(w.step).toBe('await-prompt')
  })

  test('detail 日志携带频道证据：channelId / guildId / isDirect', async () => {
    const info = vi.fn()
    const logger = { info, warn() {}, error() {}, debug() {} }
    const { handler } = setup(120_000, { logLevel: 'detail' }, logger)
    const mw = handler.getMiddleware()
    const next = vi.fn()

    expect(await startIn(handler, GROUP_A)).toBe('请发送画面描述')
    await mw(makeSession('一只猫', GROUP_A), next)

    const fieldsList = info.mock.calls.map(c => c[1]).filter(f => f && typeof f === 'object')
    expect(fieldsList.length).toBeGreaterThan(0)
    for (const fields of fieldsList) {
      expect(fields.channelId).toBe('628731557')
      expect(fields.guildId).toBe('628731557')
      expect(fields.isDirect).toBe(false)
    }
  })
})

describe('WizardSessionManager 按键隔离', () => {
  test('相同 platform:userId、不同 channelId 的两次 start 都成功且互不可见', () => {
    const sessions = new WizardSessionManager(() => 1000)
    const a = sessions.start(KEY_PRIVATE, 'u1', 'user', 'text-to-image', { channelId: 'private:u1', isDirect: true })
    const b = sessions.start(KEY_GROUP_A, 'u1', 'user', 'text-to-image', { channelId: '628731557', guildId: '628731557', isDirect: false })
    expect('conflict' in a).toBe(false)
    expect('conflict' in b).toBe(false)
    expect((a as any).channelId).toBe('private:u1')
    expect((b as any).guildId).toBe('628731557')
    expect(sessions.get(KEY_PRIVATE)).toBe(a)
    expect(sessions.get(KEY_GROUP_A)).toBe(b)
    expect(sessions.cancel(KEY_GROUP_A)).toBe(true)
    expect(sessions.get(KEY_PRIVATE)).toBe(a)
  })
})

describe('向导超时（Bug 3.3）', () => {
  test('每步超时由配置驱动：超时后 get 回收，未超时可获取', async () => {
    const sessions = new WizardSessionManager(() => 1000)
    const started = sessions.start(KEY_PRIVATE, 'u1', 'user', 'text-to-image')
    expect('conflict' in started).toBe(false)
    const w = started as any

    w.lastActivityAt = Date.now() - 500
    expect(sessions.get(KEY_PRIVATE)).toBeDefined()

    w.lastActivityAt = Date.now() - 1500
    expect(sessions.get(KEY_PRIVATE)).toBeUndefined()
  })

  test('超时后第一次发消息：只在原频道收到一次提醒且消息放行，之后不再提醒', async () => {
    const { handler, sessions } = setup(1000)
    const next = vi.fn()
    const mw = handler.getMiddleware()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    const w = sessions.get(KEY_PRIVATE)!
    w.lastActivityAt = Date.now() - 1500 // 强制过期

    // 其他频道先发消息：不触发原频道向导的超时提醒
    const other = makeSession('hello', GROUP_A)
    await mw(other, next)
    expect(other.send).not.toHaveBeenCalled()

    const msg = makeSession('文生图 一只猫', PRIVATE)
    const r = await mw(msg, next)
    expect(next).toHaveBeenCalledTimes(2) // 两条消息均放行
    expect(r).toBeUndefined()
    expect(msg.send).toHaveBeenCalledWith('之前的生成向导已超时退出，请重新发起指令')

    // 第二次发消息：会话已回收，不再提醒
    const msg2 = makeSession('hello', PRIVATE)
    await mw(msg2, next)
    expect(msg2.send).not.toHaveBeenCalled()
  })

  test('未超时时不触发提醒', async () => {
    const { handler } = setup(1000)
    const next = vi.fn()
    const mw = handler.getMiddleware()

    expect(await startIn(handler, PRIVATE)).toBe('请发送画面描述')
    const msg = makeSession('一只猫', PRIVATE)
    const r = await mw(msg, next)
    expect(r).toBeUndefined()
    // 未超时：无超时提醒，向导正常回复模型列表（经 session.send）
    expect(sentTo(msg).some(s => s.includes('1 ·'))).toBe(true)
    expect(sentTo(msg).some(s => s.includes('超时退出'))).toBe(false)
  })
})
