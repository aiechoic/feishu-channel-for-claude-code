import { EventEmitter } from 'node:events'
import { channelInput } from './codex-rpc.mjs'
import { deliveryKey, matchesDelivery, scopedId, canDedupeById, extractDeliveredMessageIds, filterBatchRemaining, messageIdsOf } from './delivery-key.mjs'

export { deliveryKey }

/** 串行确认投递、停止屏障和生命周期转换，不依赖传输方式。 */
export class CodexSession extends EventEmitter {
  constructor(rpc, threadId, accepted = [], commands = null, acceptedIds = []) {
    super()
    this.rpc = rpc
    this.threadId = threadId
    this.accepted = new Set(accepted)
    this.acceptedIds = new Set(acceptedIds)
    this.turnId = null
    this.stopped = false
    this.stopSeq = 0
    this.pendingDeliveries = 0
    this.serial = Promise.resolve()
    this.commands = commands
    rpc.on('notification', m => this.onNotification(m))
  }
  hook(event, extra = {}) { this.emit('hook', { t: 'hook', event, ...extra }) }
  heartbeat() { this.hook('PostToolUse', { toolUseId: 'codex-heartbeat' }) }
  /** 优先等目标轮次完成；漏通知时每五秒兜底，等待期间不阻挡 hook。 */
  waitForTurn(target) {
    if (target && this.turnId !== target) return Promise.resolve()
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.off('turn-finished', finished); resolve() }
      const finished = turn => { if (!target || turn.id === target) done() }
      const timer = setTimeout(done, 5000)
      this.on('turn-finished', finished)
    })
  }
  /** 同轮 steer 不伪造新指令，保留 daemon 内尚未配对的工具。 */
  deliveryHook(previousTurn) {
    return previousTurn && previousTurn === this.turnId ? null : { t: 'hook', event: 'UserPromptSubmit' }
  }
  onNotification({ method, params: p }) {
    if (p?.threadId !== this.threadId) return
    this.commands?.observe(method, p)
    if (method === 'turn/started') {
      this.turnId = p.turn.id
      if (this.stopped) { this.interrupt({ bump: false }).catch(e => this.emit('failure', e)); return }
      this.hook('UserPromptSubmit')
    } else if (method === 'turn/completed') {
      if (this.waitingApproval) { this.waitingApproval = false; this.emit('approval', false) }
      // 完成 hook 会清除 daemon 的停止标记，先记住轮询尚未看到的停止。
      if (this.invalidated?.()) this.stopSeq++
      this.emit('turn-finished', p.turn)
      this.turnId = null
      this.stopped = false
      this.hook('Stop')
    } else if (method === 'thread/status/changed') {
      // 等审批由终端处理；这里只把状态报给 daemon（日志、状态卡片），不代批。
      const waiting = Boolean(p.status?.activeFlags?.includes('waitingOnApproval'))
      if (waiting === Boolean(this.waitingApproval)) return
      this.waitingApproval = waiting
      this.emit('approval', waiting)
      this.hook('Approval', { waiting })
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = p.item
      if (!['commandExecution', 'mcpToolCall', 'fileChange', 'dynamicToolCall'].includes(item?.type)) return
      if (this.stopped) { this.interrupt({ bump: false }).catch(e => this.emit('failure', e)); return }
      this.hook(method === 'item/started' ? 'PreToolUse' : 'PostToolUse', { tool: item.type, toolUseId: item.id })
    }
  }
  recordAccepted(key, ids) {
    const added = !this.accepted.has(key)
    this.accepted.add(key)
    for (const id of ids) this.acceptedIds.add(id)
    if (added) this.emit('accepted', key)
  }
  accept(m) {
    const startSeq = this.stopSeq
    const invalid = () => this.stopSeq !== startSeq || this.invalidated?.()
    this.pendingDeliveries++
    const task = this.serial.then(async () => {
      try {
        const rawKey = deliveryKey(m)
        const ids = messageIdsOf(m)
        const byId = canDedupeById(m)
        const keys = [rawKey, ...(m.retryKeys ?? [])]
        const scoped = byId ? ids.map(id => scopedId(m,id)) : []
        if (keys.some(k => this.accepted.has(k)) || (!m.noticeIds?.length && scoped.length && scoped.every(id => this.acceptedIds.has(id)))) {
          this.recordAccepted(rawKey, scoped)
          return rawKey
        }
        if (invalid()) return null
        if (this.stopped) throw Object.assign(new Error('停止中，保留消息等待本轮结束'), { code: 'DELIVERY_STOPPED' })
        let deferred = false
        for (;;) {
          // 压缩拒绝明确表示未接收；等待后重新读取轮次和历史，不能盲重发。
          if (invalid()) return null
          if (deferred && this.stopped) { await this.waitForTurn(this.turnId); continue }
          // 通知之后轮次可能已结束，投递前重新读取当前状态。
          const containsDelivery = t => t.items?.some(i => i.type === 'userMessage' && i.content?.some(c => c.type === 'text' && matchesDelivery(c.text, keys)))
          const seenIds = new Set(ids.filter(id => this.acceptedIds.has(scopedId(m,id))))
          const collectIds = turnsList => {
            for (const t of turnsList) {
              for (const i of t.items ?? []) {
                if (i.type !== 'userMessage') continue
                for (const c of i.content ?? []) {
                  if (c.type === 'text') for (const id of extractDeliveredMessageIds(c.text,m)) seenIds.add(id)
                }
              }
            }
          }
          let turns
          try {
            const { thread } = await this.rpc.request('thread/read', { threadId: this.threadId, includeTurns: true })
            turns = thread.turns ?? []
          } catch (error) {
            if (error.message !== 'list_turns is not supported yet') throw error
            turns = []
            let cursor
            do {
              const page = await this.rpc.request('thread/turns/list', { threadId: this.threadId, itemsView: 'full', sortDirection: 'desc', cursor })
              turns.unshift(...page.data.reverse())
              cursor = page.nextCursor
            } while (cursor && !turns.some(containsDelivery))
          }
          if (byId) {
            collectIds(turns)
          }
          if (turns.some(containsDelivery)) {
            this.recordAccepted(rawKey, scoped)
            return rawKey
          }
          const effective = byId ? filterBatchRemaining(m, seenIds) : m
          if (!effective) {
            this.recordAccepted(rawKey, scoped)
            return rawKey
          }
          const key = deliveryKey(effective)
          const input = channelInput(effective, key)
          const active = turns.findLast(t => t.status === 'inProgress')
          if (invalid()) return null
          if (this.stopped) {
            if (deferred) { await this.waitForTurn(this.turnId); continue }
            throw Object.assign(new Error('停止中，未送出'), { code: 'DELIVERY_STOPPED' })
          }
          if (active) {
            this.turnId = active.id
            this.emit('submitting')
            try {
              await this.rpc.request('turn/steer', { threadId: this.threadId, expectedTurnId: active.id, input, clientUserMessageId: `feishu:${key}` })
            } catch (error) {
              // 超时或其他错误可能已经投递，不属于安全重试范围。
              if (error.message !== 'cannot steer a compact turn') throw error
              this.emit('deferred', key)
              deferred = true
              await this.waitForTurn(active.id)
              continue
            }
          } else {
            this.emit('submitting')
            const result = await this.rpc.request('turn/start', { threadId: this.threadId, input, clientUserMessageId: `feishu:${key}` })
            this.turnId = result.turn.id
          }
          this.recordAccepted(rawKey, scoped)
          if (key !== rawKey) this.recordAccepted(key, scoped)
          return rawKey
        }
      } finally {
        this.pendingDeliveries--
        if (this.pendingDeliveries === 0 && !this.turnId) this.stopped = false
      }
    })
    this.serial = task.catch(() => {})
    return task
  }
  async interrupt({ bump = true } = {}) {
    if (bump) this.stopSeq++
    this.stopped = true
    const target = this.turnId
    if (!target) {
      if (this.pendingDeliveries === 0) this.stopped = false
      return
    }
    let finished
    const ended = new Promise(resolve => {
      finished = turn => { if (turn.id === target) resolve() }
      this.on('turn-finished', finished)
    })
    try {
      const killed = this.commands?.stop(target) ?? []
      if (killed.length) this.emit('killed', killed)
      // 服务端可能只发轮次完成事件，没有返回中断 RPC 响应。
      // 匹配的完成事件可以确认停止，迟到的 RPC 超时不能关闭桥接。
      await Promise.race([this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: target }), ended])
    } finally {
      this.off('turn-finished', finished)
    }
  }
}
