/**
 * qqbotContext — QQ 通道身份服务（契约 `qqbotContext@v1`）
 *
 * 供 dsh-longterm-memory 的 Owner 门禁消费：
 * - getContext / isKnownQqSession：判断某个 DSH 会话是不是 QQ 来的、是不是主人私聊；
 * - createPairCode / getStatus / unbind：页面生成配对码 → 用户在 QQ 私聊发送
 *   `/pair 配对码` → 绑定系统生成的 Owner UUID（不以 openid 作为 ownerId）。
 *
 * 设计约束：
 * - 服务必须随插件 fiber 一起注册（已绑定 / 未绑定分支都 provide），未绑定状态下
 *   也应能显示「未绑定」而不是「服务不可用」；
 * - 配对码只在内存里保存 SHA-256 摘要，不保存明文；10 分钟过期、单次使用、错 5 次作废；
 * - Owner 绑定写进本插件自己的 cordis row config（`ownerBinding`），写入失败不改变内存状态；
 * - 解绑后 live `ownerId` 立即为 null，门禁随之 fail-closed；
 * - 纯进程内状态：重启后依赖已持久化的 ownerBinding 恢复，未收到新消息前
 *   `getContext` 返回 null（fail-closed，不猜来源）。
 *
 * @module dsh-qqbot-merge/identity/service
 */
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import type { ChatScope, Logger } from '../types.ts'

/** 服务契约标识（与 dsh-longterm-memory 的消费面一致） */
export const QQBOT_CONTEXT_CONTRACT = { name: 'qqbotContext', version: 1 } as const

/** 主人在本插件 row config 中的持久化形状 */
export interface OwnerBindingConfig {
  ownerId: string
  openid: string
  boundAt: string
  appIdMasked: string
}

/** getContext 的返回形状（与 Memory Vault 的 OwnerSourceView 对齐） */
export interface QqbotContextSource {
  platform: 'qq'
  conversationType: ChatScope
  isPrivate: boolean
  ownerId: string | null
  identified: boolean
}

export interface QqbotContextStatus {
  bound: boolean
  ownerId: string | null
  qq: {
    platform: 'qq'
    appIdMasked: string
    openidMasked: string
    boundAt: string
  } | null
}

export interface QqbotIdentityOptions {
  appId: string
  logger: Logger
  /** 插件 row config 中已有的 ownerBinding（校验后采用） */
  ownerBinding?: unknown
  /** 写回本插件 row config；返回是否写入成功 */
  persist: (patch: Record<string, unknown>) => boolean
  now?: () => Date
}

/** 配对码有效期：10 分钟 */
export const PAIR_CODE_TTL_MS = 10 * 60 * 1000
const PAIR_CODE_LENGTH = 6
/** 去掉 0/O/1/I 等易混字符 */
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_PAIR_ATTEMPTS = 5
const MAX_TRACKED_SESSIONS = 512

/** 掩码：只露出少量字符，足够用户确认「是哪个账号」 */
export function maskIdentifier(value: string): string {
  const v = value.trim()
  if (v === '') return ''
  if (v.length <= 8) return `${v.slice(0, 2)}***`
  return `${v.slice(0, 4)}***${v.slice(-4)}`
}

function digestPairCode(code: string): Buffer {
  return createHash('sha256').update(code.trim().toUpperCase()).digest()
}

function normalizeBinding(raw: unknown, appId: string): OwnerBindingConfig | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.ownerId !== 'string' || r.ownerId === '') return null
  if (typeof r.openid !== 'string' || r.openid === '') return null
  if (typeof r.boundAt !== 'string' || r.boundAt === '') return null
  const appIdMasked = typeof r.appIdMasked === 'string' && r.appIdMasked !== ''
    ? r.appIdMasked
    : maskIdentifier(appId)
  return { ownerId: r.ownerId, openid: r.openid, boundAt: r.boundAt, appIdMasked }
}

export interface PairCommandResult {
  /** false = 不是 /pair 命令，调用方继续正常消息链路 */
  handled: boolean
  message?: string
}

export class QqbotIdentityService {
  readonly contract = QQBOT_CONTEXT_CONTRACT

  private binding: OwnerBindingConfig | null
  private pair: { digest: Buffer; expiresAt: number; attempts: number } | null = null
  private readonly sources = new Map<string, { scope: ChatScope; senderId: string }>()
  private readonly appId: string
  private readonly logger: Logger
  private readonly persist: (patch: Record<string, unknown>) => boolean
  private readonly now: () => Date

  constructor(options: QqbotIdentityOptions) {
    this.appId = options.appId
    this.logger = options.logger
    this.persist = options.persist
    this.now = options.now ?? (() => new Date())
    this.binding = normalizeBinding(options.ownerBinding, options.appId)
  }

  // ── 会话来源登记 ──

  /** 入站消息在会话建立后调用，登记 sessionId → QQ 来源（有界 LRU） */
  noteSession(sessionId: string, scope: ChatScope, senderId: string): void {
    if (sessionId === '') return
    this.sources.delete(sessionId)
    this.sources.set(sessionId, { scope, senderId })
    while (this.sources.size > MAX_TRACKED_SESSIONS) {
      const oldest = this.sources.keys().next().value
      if (oldest === undefined) break
      this.sources.delete(oldest)
    }
  }

  /** 某个会话的实时 QQ 来源；未知会话返回 null（门禁 fail-closed） */
  getContext(sessionId: string): QqbotContextSource | null {
    const source = this.sources.get(sessionId)
    if (source === undefined) return null
    const isPrivate = source.scope === 'c2c'
    const ownerId = this.binding?.ownerId ?? null
    const identified = isPrivate && this.binding !== null && source.senderId === this.binding.openid
    return {
      platform: 'qq',
      conversationType: source.scope,
      isPrivate,
      ownerId,
      identified,
    }
  }

  isKnownQqSession(sessionId: string): boolean {
    return this.sources.has(sessionId)
  }

  /** 通道中立别名 */
  isKnownSession(sessionId: string): boolean {
    return this.isKnownQqSession(sessionId)
  }

  isRegistryHealthy(): boolean {
    return true
  }

  // ── 绑定状态 ──

  getStatus(): QqbotContextStatus {
    const b = this.binding
    return {
      bound: b !== null,
      ownerId: b?.ownerId ?? null,
      qq: b === null
        ? null
        : {
            platform: 'qq',
            appIdMasked: b.appIdMasked !== '' ? b.appIdMasked : maskIdentifier(this.appId),
            openidMasked: maskIdentifier(b.openid),
            boundAt: b.boundAt,
          },
    }
  }

  /** 生成一次性配对码；明文只返回这一次，进程内只保存摘要 */
  createPairCode(now?: Date): { code: string; expiresAt: string; ttlMs: number } {
    const at = (now ?? this.now()).getTime()
    let code = ''
    for (let i = 0; i < PAIR_CODE_LENGTH; i++) {
      code += PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)]
    }
    const expiresAt = at + PAIR_CODE_TTL_MS
    this.pair = { digest: digestPairCode(code), expiresAt, attempts: 0 }
    return { code, expiresAt: new Date(expiresAt).toISOString(), ttlMs: PAIR_CODE_TTL_MS }
  }

  /**
   * 处理 QQ 私聊里的 `/pair <配对码>`。
   *
   * 返回 `handled: false` 表示不是配对命令，消息照常进入 Agent。
   */
  handlePairCommand(text: string, senderId: string, scope: ChatScope, now?: Date): PairCommandResult {
    const trimmed = (text ?? '').trim()
    if (!/^\/pair(?:\s|$)/i.test(trimmed)) return { handled: false }

    if (scope !== 'c2c') {
      return { handled: true, message: '配对只能在 QQ 私聊中完成，群聊消息不会绑定主人。' }
    }

    const code = trimmed.replace(/^\/pair/i, '').trim()
    if (code === '') return { handled: true, message: '用法：/pair 配对码' }

    const at = (now ?? this.now()).getTime()
    const pair = this.pair
    if (pair === null || at > pair.expiresAt) {
      this.pair = null
      return { handled: true, message: '配对码已过期或尚未生成，请在记忆页面重新生成。' }
    }

    const candidate = digestPairCode(code)
    const matches = candidate.length === pair.digest.length && timingSafeEqual(candidate, pair.digest)
    if (!matches) {
      pair.attempts += 1
      if (pair.attempts >= MAX_PAIR_ATTEMPTS) this.pair = null
      return { handled: true, message: '配对码不正确，请重试。' }
    }

    // 单次使用：无论后续是否成功绑定都不再接受同一码
    this.pair = null

    if (this.binding !== null) {
      return {
        handled: true,
        message: `已绑定主人（${this.binding.ownerId.slice(0, 8)}…），如需更换请先在记忆页面解绑。`,
      }
    }

    const binding: OwnerBindingConfig = {
      ownerId: randomUUID(),
      openid: senderId,
      boundAt: new Date(at).toISOString(),
      appIdMasked: maskIdentifier(this.appId),
    }
    if (!this.writeBinding(binding)) {
      return { handled: true, message: '绑定未能写入 profile 配置，配对失败，请稍后重试。' }
    }
    this.binding = binding
    this.logger.info(`qqbotContext: owner bound (${binding.ownerId.slice(0, 8)}…)`)
    return { handled: true, message: '配对成功，已绑定当前 QQ 账号为记忆主人。' }
  }

  /** 解绑主人；写盘失败时保持原绑定（页面看到的是真实状态） */
  unbind(): QqbotContextStatus & { persisted: boolean } {
    if (this.binding === null) {
      return { ...this.getStatus(), persisted: true }
    }
    const previous = this.binding
    if (this.writeBinding(null)) {
      this.binding = null
      this.pair = null
      this.logger.info('qqbotContext: owner unbound')
      return { ...this.getStatus(), persisted: true }
    }
    this.binding = previous
    return { ...this.getStatus(), persisted: false }
  }

  /** 写 `ownerBinding` 到本插件 row config；失败不抛出、不改变调用方状态 */
  private writeBinding(binding: OwnerBindingConfig | null): boolean {
    try {
      return this.persist({ ownerBinding: binding }) === true
    } catch (error) {
      this.logger.error(`qqbotContext: persist failed: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }
}
