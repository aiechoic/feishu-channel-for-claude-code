import { EventEmitter } from 'node:events'
import { deliveryKey } from './codex-session.mjs'
import { agyChannelInput } from './agy-rpc.mjs'

export { deliveryKey }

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

export function stepContainsDelivery(step, key) {
  if (!step || step.type !== 'CORTEX_STEP_TYPE_USER_INPUT') return false
  const marker = `[feishu-delivery:${key}]`
  if (typeof step.userInput?.userResponse === 'string' && step.userInput.userResponse.includes(marker)) return true
  if (Array.isArray(step.userInput?.items) && step.userInput.items.some(i => typeof i?.text === 'string' && i.text.includes(marker))) return true
  return false
}

/**
 * Antigravity 会话状态机：串行确认投递、轨迹历史去重、忙时补充（NEXT_INVOCATION）、停止屏障与生命周期事件映射。
 */
export class AgySession extends EventEmitter {
  constructor(rpc, conversationId, accepted = []) {
    super()
    this.rpc = rpc
    this.conversationId = conversationId
    this.accepted = new Set(accepted)
    this.running = false
    this.stopped = false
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

    // 先处理步骤级工具与审批状态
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
            this.interrupt().catch(e => this.emit('failure', e))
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

    // 再处理轮次级忙闲转换
    if (u.status) {
      const nowRunning = isCascadeRunning(u.status)
      if (nowRunning && !this.running) {
        this.running = true
        if (this.stopped) {
          this.interrupt().catch(e => this.emit('failure', e))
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

  async historyHasDelivery(key) {
    let offset = 0
    for (;;) {
      const res = await this.rpc.getTrajectorySteps(this.conversationId, offset)
      const steps = res?.steps ?? []
      if (steps.some(s => stepContainsDelivery(s, key))) return true
      if (steps.length < 50) return false
      offset += steps.length
    }
  }

  accept(m) {
    const task = this.serial.then(async () => {
      const key = deliveryKey(m)
      if (this.accepted.has(key)) return key
      if (this.stopped) throw new Error('停止中，保留消息等待本轮结束')
      if (await this.historyHasDelivery(key)) {
        this.accepted.add(key)
        this.emit('accepted', key)
        return key
      }
      const conv = await this.rpc.getConversation(this.conversationId)
      const busy = isCascadeRunning(conv?.state?.runState)
      if (this.stopped) throw new Error('停止中，未送出')
      this.running = true
      this.emit('submitting')
      await this.rpc.sendUserMessage({
        cascadeId: this.conversationId,
        text: agyChannelInput(m, key),
        clientMessageId: key.slice(0, 36),
        busy,
      })
      this.accepted.add(key)
      this.emit('accepted', key)
      return key
    })
    this.serial = task.catch(() => {})
    return task
  }

  async interrupt() {
    this.stopped = true
    if (!this.running) {
      const conv = await this.rpc.getConversation(this.conversationId).catch(() => null)
      if (!isCascadeRunning(conv?.state?.runState)) {
        this.stopped = false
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
      // 若流未及时推 IDLE，主动复核一次会话状态兜底复位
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
