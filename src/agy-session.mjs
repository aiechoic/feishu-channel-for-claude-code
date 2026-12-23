import { EventEmitter } from 'node:events'
import { agyChannelInput } from './agy-rpc.mjs'
import { deliveryKey, matchesDelivery, scopedId, canDedupeById, extractDeliveredMessageIds, filterBatchRemaining, messageIdsOf } from './delivery-key.mjs'
export { deliveryKey, filterBatchRemaining, extractDeliveredMessageIds }

const NON_TOOL_STEPS = new Set([
  'CORTEX_STEP_TYPE_UNSPECIFIED',
  'CORTEX_STEP_TYPE_USER_INPUT',
  'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  'CORTEX_STEP_TYPE_GENERIC',
  'CORTEX_STEP_TYPE_FINISH',
  'CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE',
  'CORTEX_STEP_TYPE_ERROR_MESSAGE',
])

const ACTIVE_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_RUNNING',
  'CORTEX_STEP_STATUS_GENERATING',
  'CORTEX_STEP_STATUS_WAITING',
  'CORTEX_STEP_STATUS_PENDING',
  'CORTEX_STEP_STATUS_QUEUED',
])

const DONE_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_INTERRUPTED',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_HALTED',
  'CORTEX_STEP_STATUS_INVALID',
])

export function stepToolName(type = '') {
  if (!type || NON_TOOL_STEPS.has(type)) return ''
  return type.replace(/^CORTEX_STEP_TYPE_/, '').toLowerCase()
}

export function isCascadeRunning(status = '') {
  return status === 'CASCADE_RUN_STATUS_RUNNING'
    || status === 'CASCADE_RUN_STATUS_BUSY'
    || status === 'RUN_STATE_RUNNING'
}

export function stepTextOf(step) {
  if (!step || step.type !== 'CORTEX_STEP_TYPE_USER_INPUT') return ''
  const parts = []
  if (typeof step.userInput?.userResponse === 'string' && step.userInput.userResponse) parts.push(step.userInput.userResponse)
  if (Array.isArray(step.userInput?.items)) {
    for (const item of step.userInput.items) {
      if (typeof item?.text === 'string') parts.push(item.text)
    }
  }
  return parts.join('\n')
}

/**
 * Antigravity 会话状态机：串行确认投递、按批次+单条 message_id 双重去重、忙时补充（NEXT_INVOCATION）、
 * 基于 stopSeq 世代号的并发停止屏障，以及生命周期事件映射。
 */
export class AgySession extends EventEmitter {
  constructor(rpc, conversationId, accepted = [], acceptedIds = [], { mcpServerName = '' } = {}) {
    super()
    this.rpc = rpc
    this.conversationId = conversationId
    this.mcpServerName = mcpServerName
    this.accepted = new Set(accepted)
    this.acceptedIds = new Set(acceptedIds)
    this.running = false
    this.stopped = false
    this.stopSeq = 0
    this.pendingDeliveries = 0
    this.waitingApproval = false
    this.activeTools = new Map() // stepIndex -> toolName
    this.waitingSteps = new Set() // stepIndex awaiting user interaction / permission
    this.serial = Promise.resolve()
    this.unsubscribe = null
  }

  hook(event, extra = {}) {
    this.emit('hook', { t: 'hook', event, ...extra })
  }

  heartbeat() {
    this.hook('PostToolUse', { toolUseId: 'agy-heartbeat' })
  }

  /** 同轮 busy 补充不伪造新的 UserPromptSubmit，保留 daemon 内尚未配对的工具状态。 */
  deliveryHook(wasRunning, outcome) {
    if (outcome?.deduplicated) {
      // 未启动新轮次。只有空闲时才用 Stop 释放 ACK 的唤醒等待。
      if (wasRunning || this.running || this.waitingApproval || this.activeTools.size) return null
      return { t: 'hook', event: 'Stop' }
    }
    return wasRunning && this.running ? null : { t: 'hook', event: 'UserPromptSubmit' }
  }

  attach(conversationId = this.conversationId) {
    this.detach()
    this.conversationId = conversationId
    this.activeTools.clear()
    this.waitingSteps.clear()
    this.stopped = false
    this.unsubscribe = this.rpc.subscribeConversation(conversationId, u => this.onUpdate(u))
  }

  detach() {
    this.unsubscribe?.()
    this.unsubscribe = null
  }

  syncApproval() {
    const waiting = this.waitingSteps.size > 0
    if (waiting === this.waitingApproval) return
    this.waitingApproval = waiting
    this.emit('approval', waiting)
    this.hook('Approval', { waiting })
  }

  onUpdate(u) {
    if (!u || (u.conversationId && u.conversationId !== this.conversationId)) return

    const su = u.mainTrajectoryUpdate?.stepsUpdate
    if (su && Array.isArray(su.steps)) {
      const indices = Array.isArray(su.indices) && su.indices.length === su.steps.length
        ? su.indices
        : su.steps.map((_, i) => (su.pageBounds?.startIndex ?? 0) + i)
      for (let i = 0; i < su.steps.length; i++) {
        const idx = indices[i]
        const step = su.steps[i]
        const status = step?.status ?? ''
        const hasInteraction = Boolean(step?.requestedInteraction) || status === 'CORTEX_STEP_STATUS_WAITING'
        if (hasInteraction && !DONE_STEP_STATUSES.has(status)) this.waitingSteps.add(idx)
        else this.waitingSteps.delete(idx)

        const tool = stepToolName(step?.type)
        if (!tool) continue
        const id = `step-${idx}`
        if (ACTIVE_STEP_STATUSES.has(status)) {
          if (this.stopped) {
            this.interrupt({ bump: false }).catch(e => this.emit('failure', e))
            continue
          }
          if (!this.activeTools.has(idx)) {
            this.activeTools.set(idx, tool)
            this.hook('PreToolUse', { tool, toolUseId: id })
          }
        } else if (DONE_STEP_STATUSES.has(status) && this.activeTools.has(idx)) {
          this.activeTools.delete(idx)
          this.hook('PostToolUse', { tool, toolUseId: id })
        }
      }
      this.syncApproval()
    }

    if (u.status) {
      const nowRunning = isCascadeRunning(u.status)
      if (nowRunning && !this.running) {
        this.running = true
        if (this.stopped) {
          this.interrupt({ bump: false }).catch(e => this.emit('failure', e))
          return
        }
        this.hook('UserPromptSubmit')
      } else if (!nowRunning && u.status === 'CASCADE_RUN_STATUS_IDLE' && this.running) {
        for (const [idx, tool] of this.activeTools) {
          this.hook('PostToolUse', { tool, toolUseId: `step-${idx}` })
        }
        this.activeTools.clear()
        this.waitingSteps.clear()
        this.syncApproval()
        if (this.invalidated?.()) this.stopSeq++
        this.running = false
        this.stopped = false
        this.emit('turn-finished')
        this.hook('Stop')
      }
    }
  }

  /** 扫描历史轨迹：返回 { hasKey, seenIds } */
  async inspectHistory(keys, targetIds, m) {
    let offset = 0
    const seenIds = new Set(targetIds.filter(id => this.acceptedIds.has(scopedId(m,id))))
    const needIds = targetIds.filter(id => !seenIds.has(id))
    let hasKey = false
    for (;;) {
      if (this.stopped || this.invalidated?.()) return { hasKey: false, seenIds }
      const res = await this.rpc.getTrajectorySteps(this.conversationId, offset)
      const steps = res?.steps ?? []
      for (const s of steps) {
        const text = stepTextOf(s)
        if (!text) continue
        if (matchesDelivery(text, keys)) hasKey = true
        if (needIds.length) {
          for (const id of extractDeliveredMessageIds(text,m)) seenIds.add(id)
        }
      }
      if (hasKey || (needIds.length && needIds.every(id => seenIds.has(id))) || steps.length < 50) {
        return { hasKey, seenIds }
      }
      offset += steps.length
    }
  }

  recordAccepted(key, ids) {
    const added = !this.accepted.has(key)
    this.accepted.add(key)
    for (const id of ids) this.acceptedIds.add(id)
    if (added) this.emit('accepted', key)
  }

  /**
   * 投递消息。返回 { key, aborted, deduplicated? }：
   * - aborted=true 表示投递在发起前或发起瞬间被并发「停」作废（不抛错退出进程，由调用方 ack 并保持空闲）
   */
  accept(m) {
    const startSeq = this.stopSeq
    this.pendingDeliveries++
    const task = this.serial.then(async () => {
      try {
        if (this.stopped || this.stopSeq !== startSeq) {
          return { key: deliveryKey(m), aborted: true }
        }
        const rawKey = deliveryKey(m)
        const ids = messageIdsOf(m)
        const byId = canDedupeById(m)
        const keys = [rawKey, ...(m.retryKeys ?? [])]
        const scoped = byId ? ids.map(id => scopedId(m,id)) : []
        if (keys.some(k => this.accepted.has(k)) || (!m.noticeIds?.length && scoped.length && scoped.every(id => this.acceptedIds.has(id)))) {
          this.recordAccepted(rawKey, scoped)
          return { key: rawKey, aborted: false, deduplicated: true }
        }
        const { hasKey, seenIds } = await this.inspectHistory(keys, byId ? ids : [], m)
        if (hasKey) {
          this.recordAccepted(rawKey, scoped)
          return { key: rawKey, aborted: false, deduplicated: true }
        }
        const effective = byId ? filterBatchRemaining(m, seenIds) : m
        if (!effective) {
          this.recordAccepted(rawKey, scoped)
          return { key: rawKey, aborted: false, deduplicated: true }
        }
        if (this.stopped || this.stopSeq !== startSeq) {
          return { key: rawKey, aborted: true }
        }
        const conv = await this.rpc.getConversation(this.conversationId)
        this.verifyConversation?.(conv)
        if (this.invalidated?.() || this.stopped || this.stopSeq !== startSeq) {
          return { key: rawKey, aborted: true }
        }
        const busy = isCascadeRunning(conv?.state?.runState)
        const key = deliveryKey(effective)
        this.running = true
        this.emit('submitting')
        this.sending = this.rpc.sendUserMessage({
          cascadeId: this.conversationId,
          text: agyChannelInput(effective, key, this.mcpServerName),
          clientMessageId: key.slice(0, 36),
          busy,
        })
        try { await this.sending } finally { this.sending = null }
        this.recordAccepted(rawKey, scoped)
        if (key !== rawKey) this.recordAccepted(key, scoped)
        // 已提交的 RPC 由 interrupt 等其返回后统一取消，不能在提交前空取消。
        if (this.stopped || this.stopSeq !== startSeq || this.invalidated?.()) {
          if (this.stopSeq === startSeq && !this.stopped) await this.interrupt()
          return { key, aborted: true }
        }
        return { key, aborted: false }
      } finally {
        this.pendingDeliveries--
        if (this.pendingDeliveries === 0 && !this.running) this.stopped = false
      }
    })
    this.serial = task.catch(() => {})
    return task
  }

  interrupt({ bump = true } = {}) {
    if (bump) this.stopSeq++
    this.stopped = true
    this.cancelling ??= this.cancelCurrent().finally(() => { this.cancelling = null })
    return this.cancelling
  }

  async cancelCurrent() {
    const sending = this.sending
    if (sending) await sending
    const current = await this.rpc.getConversation(this.conversationId)
    this.verifyConversation?.(current)
    if (sending || isCascadeRunning(current?.state?.runState)) {
      await this.rpc.cancelInvocation(this.conversationId, { killBackgroundTasks: true })
      const after = await this.rpc.getConversation(this.conversationId)
      this.verifyConversation?.(after)
      if (after?.state?.runState !== 'RUN_STATE_IDLE') return false
    } else if (current?.state?.runState !== 'RUN_STATE_IDLE') return false
    if (this.running) this.onUpdate({ status: 'CASCADE_RUN_STATUS_IDLE' })
    else if (!this.pendingDeliveries && this.stopped) {
      this.stopped = false
      this.hook('Stop')
    }
    return true
  }
}
