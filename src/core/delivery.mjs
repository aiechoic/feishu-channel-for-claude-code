import { randomUUID } from 'node:crypto'
import { deliveryKey, renderParts } from '../delivery-key.mjs'
// 送达：闲时把队列里同一会话的消息合并成一条，经桥（bridge.mjs）送出，桥确认后出队。
// 忙时发送者的消息也立刻送，Claude Code 在下一次工具调用前后带进这一轮（标成外部内容）；说明、定时和停止标记在时等闲。
// 会话没就绪时 Claude Code 会静默丢掉通知，所以送出后等到 hook 才算唤醒，等不到退回队列重发。
// 连续 wakeRetryMax 次没唤醒就停发，消息留在队列，日志和状态卡报警；之后收到任何 hook 或新会话连上时恢复。
import { existsSync, rmSync } from 'node:fs'
import { ago } from './state.mjs'

const CLIP = 6000
const WAKE_TIMEOUT_MAX_MS = 300_000
const HALT_WARNING = '会话一直没唤醒，已停止重发'

export function install(ctx) {
  const { cfg, P, S, save, log, PLATFORM, rt } = ctx
  const WAKE_TIMEOUT_MS = (cfg.wakeTimeoutSec ?? 20) * 1000
  const WAKE_RETRY_MAX = cfg.wakeRetryMax ?? 10
  rt.pushing = null
  /** 忙时送出、不含白名单消息（只有外部发送者的消息或说明）的批数；它们进会话时触发的 UserPromptSubmit 不解除定时暂停 */
  rt.plainInjected = 0
  rt.waking = null // { batch, keys, timer }：已送出、等会话唤醒
  rt.wakeTries = 0
  let wakeHalted = false // 连续 WAKE_RETRY_MAX 次没唤醒：闲时不再送，等 hook 或新会话

  /** 收到 hook 或新会话连上：会话还活着，停发的恢复送出（调用方接着会 deliver） */
  function resumeWake() {
    if (!wakeHalted) return false
    wakeHalted = false
    rt.wakeTries = 0
    ctx.warnings.delete(HALT_WARNING)
    log(`会话有动静了，恢复送出（排队 ${S.queue.length} 条）`)
    ctx.refreshCard()
    return true
  }

  function clip(text) {
    return text.length <= CLIP ? text : `${text.slice(0, CLIP)} …[已截断，${PLATFORM.fullTextHint}]`
  }

  function batchRefs(batch, keys) {
    const refs = batch.map(m => m.notice ? { notice: true, noticeId: m.noticeId } : { message_id: m.message_id })
    if (refs.length) refs[0].keys = keys
    return refs.length ? refs : null
  }

  /** 闲时：队首会话的排队（含说明、定时）合并送出，等 hook 确认唤醒；外部发送者的消息单独成一批，不和白名单的混。
   * 忙时：送发送者的消息和标了 urgent 的说明，其余说明和定时等闲；停止标记在时（「停」或撤回打断中）全部等闲 */
  function deliver() {
    if (!rt.bridge || rt.pushing || rt.waking || !S.queue.length) return
    const busy = S.busy
    if (wakeHalted && !busy) return
    if (busy && existsSync(P.stopFlag)) return
    const pool = busy ? S.queue.filter(m => !m.notice || m.urgent) : S.queue
    if (!pool.length) return
    let batch
    if (Array.isArray(S.inflightBatch) && S.inflightBatch.length) {
      // 上次送出后尚未 ack（例如连接断开或 daemon 重启）：按队列中仍存活的原批次原样重送，不把后来到达的新消息并入同一批，保证接收端 deliveryKey 幂等去重
      const pending = new Map(S.queue.map(m => [m.notice ? m.noticeId : m.message_id, m]))
      batch = S.inflightBatch.map(m => pending.get(m.notice ? m.noticeId : m.message_id)).filter(Boolean)
      if (batch.some(m => busy && m.notice && !m.urgent)) return
      if (!batch.length) {
        S.inflightBatch = null
        save()
      }
    }
    if (!batch?.length) {
      const chat = pool[0].chat
      const external = Boolean(pool[0].external)
      batch = pool.filter(m => m.chat === chat && Boolean(m.external) === external)
      for (const m of batch) if (m.notice) m.noticeId ??= randomUUID()
    }
    const chat = batch[0].chat
    const external = Boolean(batch[0].external)
    const ids = batch.filter(m => !m.notice).map(m => m.message_id)
    const head = m => [m.label ?? m.message_id ?? '系统说明', m.sender_name, m.external && m.sender_id !== m.sender_name ? m.sender_id : '', m.create_time]
    const parts = batch.map(m => ({
      id: m.notice ? null : m.message_id, content: clip(m.content), head: head(m).filter(Boolean).join(' '),
      meta: {
        chat_type: m.chat_type ?? 'group', sender_id: m.sender_id ?? 'system',
        sender_name: m.sender_name ?? PLATFORM.label + ' channel', sender_type: m.sender_type ?? 'system',
        msg_type: m.msg_type ?? 'text', create_time: m.create_time ?? '',
      },
    }))
    const content = renderParts(parts)
    const noticeIds = batch.filter(m => m.notice).map(m => m.noticeId)
    const key = deliveryKey({ meta: { chat_id: chat, message_id: ids.join(',') }, content, noticeIds })
    // 撤回会缩小批次；旧批次若已落历史，其余成员也已送达。
    const retryKeys = S.inflightBatch?.[0]?.keys ?? []
    const keys = retryKeys.includes(key) ? retryKeys : [...retryKeys, key]
    S.inflightBatch = batchRefs(batch, keys)
    save()
    rt.pushing = { batch, busy, pushId: randomUUID() }
    if (!busy) {
      rmSync(P.stopFlag, { force: true })
      ctx.setBusy('送出消息')
    }
    rt.bridge.sock.write(`${JSON.stringify({
      t: 'push', parts, noticeIds, retryKeys,
      pushId: rt.pushing.pushId,
      content,
      meta: {
        chat_id: chat,
        ...parts[0].meta,
        message_id: ids.join(','),
        merged: String(batch.length),
        ...(external ? { trust: 'external' } : {}),
        ...(rt.wakeTries && !busy ? { retry: String(rt.wakeTries) } : {}),
      },
    })}\n`)
  }

  function onAck(pushId) {
    if (rt.pushing?.pushId !== pushId) return
    const { batch, busy } = rt.pushing
    const keys = S.inflightBatch?.[0]?.keys ?? []
    rt.pushing = null
    S.inflightBatch = null
    const sent = new Set(batch)
    S.queue = S.queue.filter(m => !sent.has(m))
    // 若在途推送期间已收到「停」（doStop 已清空队列并写了 stopFlag），这批在途消息算已作废：不加入 active/delivered，直接补打 stopped 表情
    if (existsSync(P.stopFlag)) {
      for (const m of batch) if (!m.notice) ctx.react(m.message_id, 'stopped')
      log(`送出期间已收到停，作废在途 ${batch.length} 条`)
      save()
      ctx.refreshCard()
      return
    }
    for (const m of batch) {
      if (m.notice) continue
      S.active.push(m.message_id)
      S.delivered[m.message_id] = { chat: m.chat, at: Date.now(), ...(m.external ? { external: true } : {}) }
      ctx.react(m.message_id, 'active')
    }
    if (busy) {
      // 会话正在跑，Claude Code 在下一次工具调用前后把它带进这一轮，不用等唤醒；白名单的消息是新指令，同样恢复「停」暂停的定时
      if (batch.some(m => !m.notice && !m.external)) S.schedulesPaused = false
      else rt.plainInjected++
    }
    save()
    log(`${busy ? '忙时送出' : '已送出'} ${batch.length} 条：${batch.map(m => (m.notice ? '说明' : `${m.message_id}（创建→送出 ${ago(m.createMs)}ms）`)).join(' ')}`)
    ctx.refreshCard()
    if (busy || !batch.length) return deliver()
    const wait = Math.min(WAKE_TIMEOUT_MS * 2 ** rt.wakeTries, WAKE_TIMEOUT_MAX_MS)
    rt.waking = { batch, keys, timer: setTimeout(notWoken, wait) }
    rt.waking.timer.unref()
  }

  function woke() {
    if (!rt.waking) return
    clearTimeout(rt.waking.timer)
    log(`已唤醒，送达确认 ${rt.waking.batch.length} 条`)
    rt.waking = null
    rt.wakeTries = 0
  }

  /** 通知被静默丢弃：退回队首重发。若其实收到了只是没触发 hook，会多送一次，meta.retry 标明，按 message_id 去重 */
  function notWoken() {
    if (!rt.waking) return
    const { batch, keys, timer } = rt.waking
    clearTimeout(timer)
    rt.waking = null
    rt.wakeTries++
    const ids = new Set(batch.map(m => m.message_id))
    S.active = S.active.filter(id => !ids.has(id))
    for (const id of ids) delete S.delivered[id]
    // ACK 后未唤醒仍是同一次投递。保留原批次的历史键，后来到达的消息另送。
    S.inflightBatch = batchRefs(batch, keys)
    S.queue.unshift(...batch)
    batch.filter(m => !m.notice).forEach(m => ctx.react(m.message_id, 'queued'))
    if (rt.wakeTries >= WAKE_RETRY_MAX) {
      wakeHalted = true
      ctx.warnings.add(HALT_WARNING)
      log(`${batch.length} 条送出后没有唤醒会话，退回队列；连续 ${rt.wakeTries} 次没唤醒，停止重发，排队 ${S.queue.length} 条等会话下一次 hook`)
    } else {
      log(`${batch.length} 条送出后没有唤醒会话，退回队列，第 ${rt.wakeTries} 次重发`)
    }
    ctx.setIdle('未唤醒', false)
  }

  function enqueue(item) {
    S.queue.push(item)
    save()
    if (!item.notice) log(`入队${item.external ? '（外部发送者）' : ''} ${item.message_id}：创建→入队 ${ago(item.createMs)}ms，忙 ${S.busy}，桥 ${Boolean(rt.bridge)}`)
    deliver()
    if (!item.notice && !rt.pushing?.batch.includes(item)) ctx.react(item.message_id, 'queued')
    ctx.refreshCard()
  }

  Object.assign(ctx, { resumeWake, clip, deliver, onAck, woke, notWoken, enqueue })
}
