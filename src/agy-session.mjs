import { EventEmitter } from 'node:events'
import { deliveryKey } from './codex-session.mjs'
import { agyChannelInput } from './agy-rpc.mjs'

export { deliveryKey }

export const messageIdsOf = m => String(m?.meta?.message_id ?? '').split(',').map(s => s.trim()).filter(Boolean)

/** 合并消息（merged > 1 或含多个 message_id）中每个段落的标题都带自己的 message_id，可按单条 ID 从历史里剥离去重；单条推送的定时/通知或测试合成不同正文但共用同一 message_id 时只按整批 deliveryKey 去重。 */
export function canDedupeById(m) {
  const ids = messageIdsOf(m)
  return ids.length > 1 || Number(m?.meta?.merged ?? 1) > 1
}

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
  if (typeof step.userInput?.userResponse === 'string') parts.push(step.userInput.userResponse)
  if (Array.isArray(step.userInput?.items)) {
    for (const item of step.userInput.items) {
      if (typeof item?.text === 'string') parts.push(item.text)
    }
  }
  return parts.join('\n')
}

export function stepContainsDelivery(step, key) {
  const text = stepTextOf(step)
  return Boolean(text) && text.includes(`[feishu-delivery:${key}]`)
}

/** 从一段历史 userInput 文本中提取已投递过的飞书 message_id 集合 */
export function extractDeliveredMessageIds(text) {
  if (!text || !text.includes('[feishu-delivery:')) return []
  const out = []
  for (const m of text.matchAll(/"message_id"\s*:\s*"([^"]*)"/g)) {
    for (const id of m[1].split(',').map(s => s.trim()).filter(Boolean)) out.push(id)
  }
  return out
}

/** 若整批消息中只有一部分在历史里投递过，从合并正文中剔除已投递段落，只保留尚未投递的消息 */
export function filterBatchRemaining(m, alreadyIds) {
  const ids = messageIdsOf(m)
  if (!ids.length) return m
  const remainingIds = ids.filter(id => !alreadyIds.has(id))
  if (!remainingIds.length) return null
  if (remainingIds.length === ids.length) return m

  // 合并消息正文每段以 `[<message_id> ...]\n...` 分隔（\n\n 连接）
  const blocks = String(m.content ?? '').split('\n\n')
  const keptBlocks = blocks.filter(block => {
    const match = /^\[([^\s\]]+)/.exec(block)
    if (!match) return true
    if (!ids.includes(match[1])) return true
    return remainingIds.includes(match[1])
  })
  return {
    ...m,
    content: keptBlocks.join('\n\n'),
    meta: {
      ...m.meta,
      message_id: remainingIds.join(','),
      merged: String(remainingIds.length),
    },
  }
}

/**
 * Antigravity 会话状态机：串行确认投递、按批次+单条 message_id 双重去重、忙时补充（NEXT_INVOCATION）、
 * 基于 stopSeq 世代号的并发停止屏障，以及生命周期事件映射。
 */
export class AgySession extends EventEmitter {
  constructor(rpc, conversationId, accepted = [], acceptedIds = []) {
    super()
    this.rpc = rpc
    this.conversationId = conversationId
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
  deliveryHook(wasRunning) {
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
        this.running = false
        this.stopped = false
        this.emit('turn-finished')
        this.hook('Stop')
      }
    }
  }

  /** 扫描历史轨迹：返回 { hasKey, seenIds } */
  async inspectHistory(key, targetIds) {
    let offset = 0
    const seenIds = new Set(this.acceptedIds)
    const needIds = targetIds.filter(id => !seenIds.has(id))
    let hasKey = false
    for (;;) {
      const res = await this.rpc.getTrajectorySteps(this.conversationId, offset)
      const steps = res?.steps ?? []
      for (const s of steps) {
        const text = stepTextOf(s)
        if (!text) continue
        if (text.includes(`[feishu-delivery:${key}]`)) hasKey = true
        if (needIds.length) {
          for (const id of extractDeliveredMessageIds(text)) seenIds.add(id)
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
   * 投递消息。返回 { key, aborted }：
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
        if (this.accepted.has(rawKey) || (byId && ids.length && ids.every(id => this.acceptedIds.has(id)))) {
          this.recordAccepted(rawKey, ids)
          return { key: rawKey, aborted: false }
        }
        const { hasKey, seenIds } = await this.inspectHistory(rawKey, byId ? ids : [])
        for (const id of seenIds) this.acceptedIds.add(id)
        if (hasKey) {
          this.recordAccepted(rawKey, ids)
          return { key: rawKey, aborted: false }
        }
        const effective = byId ? filterBatchRemaining(m, seenIds) : m
        if (!effective) {
          this.recordAccepted(rawKey, ids)
          return { key: rawKey, aborted: false }
        }
        if (this.stopped || this.stopSeq !== startSeq) {
          return { key: rawKey, aborted: true }
        }
        const conv = await this.rpc.getConversation(this.conversationId)
        if (this.stopped || this.stopSeq !== startSeq) {
          return { key: rawKey, aborted: true }
        }
        const busy = isCascadeRunning(conv?.state?.runState)
        const key = deliveryKey(effective)
        const effectiveIds = messageIdsOf(effective)
        this.running = true
        this.emit('submitting')
        await this.rpc.sendUserMessage({
          cascadeId: this.conversationId,
          text: agyChannelInput(effective, key),
          clientMessageId: key.slice(0, 36),
          busy,
        })
        this.recordAccepted(rawKey, ids)
        if (key !== rawKey) this.recordAccepted(key, effectiveIds)
        // 若 sendUserMessage 飞行途中恰好收到「停」，立即补发一次 cancelInvocation 把刚送进去的轮次停掉
        if (this.stopped || this.stopSeq !== startSeq) {
          await this.rpc.cancelInvocation(this.conversationId, { killBackgroundTasks: true }).catch(() => {})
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

  async interrupt({ bump = true } = {}) {
    if (bump) this.stopSeq++
    this.stopped = true
    if (!this.running) {
      const conv = await this.rpc.getConversation(this.conversationId).catch(() => null)
      if (!isCascadeRunning(conv?.state?.runState)) {
        // 若此时没有在途 accept（pendingDeliveries===0），说明会话本就空闲，清掉 stopped 并告知 daemon 标闲清掉 stopFlag；
        // 若有在途 accept（例如正卡在 inspectHistory），必须保留 stopped=true + 已自增的 stopSeq，等在途 accept 自己走到检查点作废！
        if (this.pendingDeliveries === 0) {
          this.stopped = false
          this.hook('Stop')
        }
        return
      }
      this.running = true
    }
    let finished
    const ended = new Promise(resolve => {
      finished = () => resolve()
      this.once('turn-finished', finished)
    })
    const timeout = new Promise(resolve => setTimeout(resolve, 5000).unref())
    try {
      await this.rpc.cancelInvocation(this.conversationId, { killBackgroundTasks: true })
      await Promise.race([ended, timeout])
    } finally {
      this.off('turn-finished', finished)
      if (this.running) {
        const after = await this.rpc.getConversation(this.conversationId).catch(() => null)
        if (after?.state?.runState === 'RUN_STATE_IDLE') {
          this.activeTools.clear()
          this.waitingSteps.clear()
          this.syncApproval()
          this.running = false
          this.stopped = false
          this.hook('Stop')
        }
      }
    }
  }
}
