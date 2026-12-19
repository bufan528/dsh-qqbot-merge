import { describe, it, expect, vi } from 'vitest'
import { handleInbound } from './inbound.ts'
import { QqbotIdentityService } from '../identity/service.ts'
import type { SessionManager } from '../session/index.ts'
import type { ImQQBotConfig } from '../config.ts'
import type { Logger } from '../types.ts'

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

function createConfig(): ImQQBotConfig {
  return {
    appId: 'app-1',
    appSecret: 'secret',
    requireMention: true,
    historyLimit: 10,
    textChunkLimit: 4500,
  } as unknown as ImQQBotConfig
}

function createIdentity() {
  const logger = createLogger()
  const persist = vi.fn(() => true)
  const identity = new QqbotIdentityService({
    appId: 'app-1',
    logger,
    persist,
    now: () => new Date('2026-12-19T08:00:00.000Z'),
  })
  return { identity, persist }
}

function createContext(content: string) {
  const bot = { sendMarkdown: vi.fn(async () => undefined), openStream: vi.fn() }
  const ctx = {
    message: {
      rawEventType: 'C2C_MESSAGE_CREATE',
      kind: 'c2c',
      senderId: 'u1',
      content,
      messageId: 'm1',
      timestamp: '2026-12-19T08:00:00.000Z',
    },
    state: {},
    bot,
  } as never
  return { ctx, bot }
}

describe('handleInbound：/pair 配对命令', () => {
  it('命中配对命令时不创建会话、不触发 Agent，只回复确认', async () => {
    const { identity } = createIdentity()
    const issued = identity.createPairCode()
    const manager = { getOrCreate: vi.fn() } as unknown as SessionManager
    const { ctx, bot } = createContext(`/pair ${issued.code}`)

    await handleInbound(ctx, manager, createConfig(), createLogger(), undefined, identity)

    expect(manager.getOrCreate).not.toHaveBeenCalled()
    expect(bot.sendMarkdown).toHaveBeenCalledTimes(1)
    expect(identity.getStatus().bound).toBe(true)
  })

  it('普通消息照常进入 Agent，并登记会话来源', async () => {
    const { identity } = createIdentity()
    const issued = identity.createPairCode()
    identity.handlePairCommand(`/pair ${issued.code}`, 'u1', 'c2c')
    const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => undefined) }
    const record = {
      sessionId: 'sess-1',
      scope: 'c2c',
      peerId: 'u1',
      senderId: 'u1',
      agent,
    }
    const manager = { getOrCreate: vi.fn(async () => record) } as unknown as SessionManager
    const { ctx } = createContext('帮我看看这份文档')

    await handleInbound(ctx, manager, createConfig(), createLogger(), undefined, identity)

    expect(agent.followup).toHaveBeenCalledTimes(1)
    expect(identity.isKnownQqSession('sess-1')).toBe(true)
    expect(identity.getContext('sess-1')?.identified).toBe(true)
  })

  it('没有身份服务时行为不变', async () => {
    const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => undefined) }
    const record = { sessionId: 'sess-2', scope: 'c2c', peerId: 'u1', senderId: 'u1', agent }
    const manager = { getOrCreate: vi.fn(async () => record) } as unknown as SessionManager
    const { ctx } = createContext('/pair ABC123')

    await handleInbound(ctx, manager, createConfig(), createLogger())

    expect(agent.followup).toHaveBeenCalledTimes(1)
  })
})
