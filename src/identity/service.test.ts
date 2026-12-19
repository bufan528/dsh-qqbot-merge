import { describe, it, expect, vi } from 'vitest'
import {
  QqbotIdentityService,
  maskIdentifier,
  PAIR_CODE_TTL_MS,
  QQBOT_CONTEXT_CONTRACT,
} from './service.ts'
import type { Logger } from '../types.ts'

function createLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

const T0 = new Date('2026-12-19T08:00:00.000Z')

function setup(initial?: { ownerBinding?: unknown; persistOk?: boolean }) {
  const logger = createLogger()
  const persist = vi.fn(() => initial?.persistOk ?? true)
  let now = T0
  const svc = new QqbotIdentityService({
    appId: 'app-1234567890',
    logger,
    ownerBinding: initial?.ownerBinding,
    persist,
    now: () => now,
  })
  return { svc, persist, logger, setNow: (d: Date) => { now = d } }
}

describe('QqbotIdentityService：契约与初始状态', () => {
  it('契约固定 qqbotContext@v1，未绑定状态如实返回', () => {
    const { svc } = setup()
    expect(svc.contract).toEqual(QQBOT_CONTEXT_CONTRACT)
    expect(svc.getStatus()).toEqual({ bound: false, ownerId: null, qq: null })
    expect(svc.getContext('unknown-session')).toBeNull()
    expect(svc.isKnownQqSession('unknown-session')).toBe(false)
    expect(svc.isRegistryHealthy()).toBe(true)
  })

  it('从持久化 ownerBinding 恢复绑定，掩码不泄露完整 openid', () => {
    const { svc } = setup({
      ownerBinding: {
        ownerId: 'owner-uuid-1',
        openid: 'OPENID1234567890',
        boundAt: T0.toISOString(),
        appIdMasked: 'app-***890',
      },
    })
    const status = svc.getStatus()
    expect(status.bound).toBe(true)
    expect(status.ownerId).toBe('owner-uuid-1')
    expect(status.qq).toMatchObject({ platform: 'qq', appIdMasked: 'app-***890', boundAt: T0.toISOString() })
    expect(status.qq?.openidMasked).toBe(maskIdentifier('OPENID1234567890'))
    expect(status.qq?.openidMasked).not.toContain('OPENID1234567890')
  })
})

describe('QqbotIdentityService：配对码流程', () => {
  it('非 /pair 文本原样放行', () => {
    const { svc } = setup()
    expect(svc.handlePairCommand('/other x', 'u1', 'c2c')).toEqual({ handled: false })
    expect(svc.handlePairCommand('hello', 'u1', 'c2c')).toEqual({ handled: false })
  })

  it('私聊发送正确配对码后绑定 Owner UUID（不是 openid），且配对码单次有效', () => {
    const { svc, persist } = setup()
    const issued = svc.createPairCode()
    const result = svc.handlePairCommand(`/pair ${issued.code}`, 'user-openid-1', 'c2c')
    expect(result.handled).toBe(true)
    expect(result.message).toContain('配对成功')

    const written = persist.mock.calls[0]?.[0] as { ownerBinding: Record<string, unknown> }
    expect(written.ownerBinding.openid).toBe('user-openid-1')
    expect(written.ownerBinding.ownerId).not.toBe('user-openid-1')
    expect(typeof written.ownerBinding.ownerId).toBe('string')

    const status = svc.getStatus()
    expect(status.bound).toBe(true)
    expect(status.ownerId).toBe(written.ownerBinding.ownerId)

    // 同一配对码不能再用
    const again = svc.handlePairCommand(`/pair ${issued.code}`, 'user-openid-1', 'c2c')
    expect(again.handled).toBe(true)
    expect(again.message).toContain('过期或尚未生成')
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('不区分大小写，多余空白可接受', () => {
    const { svc } = setup()
    const issued = svc.createPairCode()
    const result = svc.handlePairCommand(`  /PAIR   ${issued.code.toLowerCase()}  `, 'u1', 'c2c')
    expect(result.message).toContain('配对成功')
  })

  it('群聊里的 /pair 不绑定', () => {
    const { svc, persist } = setup()
    const issued = svc.createPairCode()
    const result = svc.handlePairCommand(`/pair ${issued.code}`, 'u1', 'group')
    expect(result.handled).toBe(true)
    expect(result.message).toContain('私聊')
    expect(persist).not.toHaveBeenCalled()
    expect(svc.getStatus().bound).toBe(false)
  })

  it('过期配对码被拒绝', () => {
    const { svc, setNow } = setup()
    const issued = svc.createPairCode()
    setNow(new Date(T0.getTime() + PAIR_CODE_TTL_MS + 1))
    const result = svc.handlePairCommand(`/pair ${issued.code}`, 'u1', 'c2c')
    expect(result.message).toContain('过期')
    expect(svc.getStatus().bound).toBe(false)
  })

  it('连续错 5 次后配对码作废', () => {
    const { svc } = setup()
    const issued = svc.createPairCode()
    for (let i = 0; i < 5; i++) {
      expect(svc.handlePairCommand('/pair WRONG1', 'u1', 'c2c').message).toContain('不正确')
    }
    const result = svc.handlePairCommand(`/pair ${issued.code}`, 'u1', 'c2c')
    expect(result.message).toContain('过期')
  })

  it('写盘失败时不绑定', () => {
    const { svc, persist } = setup({ persistOk: false })
    const issued = svc.createPairCode()
    const result = svc.handlePairCommand(`/pair ${issued.code}`, 'u1', 'c2c')
    expect(result.message).toContain('失败')
    expect(svc.getStatus().bound).toBe(false)
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('已绑定状态下不再生成第二个 Owner', () => {
    const { svc, persist } = setup()
    const first = svc.createPairCode()
    svc.handlePairCommand(`/pair ${first.code}`, 'u1', 'c2c')
    persist.mockClear()
    const second = svc.createPairCode()
    const result = svc.handlePairCommand(`/pair ${second.code}`, 'u2', 'c2c')
    expect(result.message).toContain('已绑定主人')
    expect(persist).not.toHaveBeenCalled()
  })
})

describe('QqbotIdentityService：会话来源与识别', () => {
  it('已绑定主人的私聊 sender identified=true，其他人 false，群聊 false', () => {
    const { svc } = setup()
    const issued = svc.createPairCode()
    svc.handlePairCommand(`/pair ${issued.code}`, 'owner-openid', 'c2c')
    svc.noteSession('sess-owner', 'c2c', 'owner-openid')
    svc.noteSession('sess-other', 'c2c', 'other-openid')
    svc.noteSession('sess-group', 'group', 'owner-openid')

    expect(svc.getContext('sess-owner')).toEqual({
      platform: 'qq',
      conversationType: 'c2c',
      isPrivate: true,
      ownerId: svc.getStatus().ownerId,
      identified: true,
    })
    expect(svc.getContext('sess-other')).toMatchObject({ isPrivate: true, identified: false })
    expect(svc.getContext('sess-group')).toMatchObject({ conversationType: 'group', isPrivate: false, identified: false })
    expect(svc.isKnownQqSession('sess-owner')).toBe(true)
    expect(svc.isKnownSession('sess-group')).toBe(true)
  })

  it('解绑后 live ownerId 立即为 null，门禁随之拒绝', () => {
    const { svc, persist } = setup()
    const issued = svc.createPairCode()
    svc.handlePairCommand(`/pair ${issued.code}`, 'owner-openid', 'c2c')
    svc.noteSession('sess-owner', 'c2c', 'owner-openid')
    const before = svc.getContext('sess-owner')
    expect(before?.ownerId).toBeTruthy()

    persist.mockClear()
    const after = svc.unbind()
    expect(after.bound).toBe(false)
    expect(after.persisted).toBe(true)
    expect(persist).toHaveBeenCalledWith({ ownerBinding: null })
    expect(svc.getContext('sess-owner')).toMatchObject({ ownerId: null, identified: false })
  })

  it('解绑写盘失败时保持原绑定', () => {
    const { svc, persist } = setup({
      ownerBinding: { ownerId: 'owner-1', openid: 'u1', boundAt: T0.toISOString(), appIdMasked: '' },
    })
    persist.mockReturnValue(false)
    const after = svc.unbind()
    expect(after.bound).toBe(true)
    expect(after.persisted).toBe(false)
    expect(after.ownerId).toBe('owner-1')
  })

  it('未绑定时解绑幂等成功且不写盘', () => {
    const { svc, persist } = setup()
    expect(svc.unbind()).toMatchObject({ bound: false, persisted: true })
    expect(persist).not.toHaveBeenCalled()
  })

  it('会话登记表有界（最多 512 条）', () => {
    const { svc } = setup()
    for (let i = 0; i < 600; i++) svc.noteSession(`s-${i}`, 'c2c', 'u1')
    expect(svc.isKnownQqSession('s-0')).toBe(false)
    expect(svc.isKnownQqSession('s-599')).toBe(true)
  })
})
