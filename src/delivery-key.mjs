import { createHash } from 'node:crypto'

export function deliveryKey(m) {
  const fields = [m.meta.chat_id, m.meta.message_id, m.content]
  if (m.noticeIds?.length) fields.push(m.noticeIds)
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

export function matchesDelivery(text, keys) {
  const first = text?.split('\n', 1)[0]
  return keys.some(key => first === `[feishu-delivery:${key}]`)
}

export const messageIdsOf = m => String(m?.meta?.message_id ?? '').split(',').filter(Boolean)

// 只读 transport 写入的固定头三行。其余全部是用户内容，包括引用的 JSON 和空行。
export function extractDeliveredMessageIds(text, target) {
  if (typeof text !== 'string') return []
  const [marker, source, json] = text.split('\n', 3)
  if (!/^\[feishu-delivery:[a-f0-9]{64}\]$/.test(marker) || !source?.startsWith('[飞书 channel：')) return []
  try {
    const meta = JSON.parse(json)
    if (!meta?.chat_id || typeof meta.message_id !== 'string') return []
    if (target && (target.meta.chat_id !== meta.chat_id || target.meta.trust !== meta.trust)) return []
    return messageIdsOf({meta})
  } catch { return [] }
}

export function canDedupeById(m) {
  return Boolean(m.parts?.length || Number(m.meta.merged) >= 1)
}

export function scopedId(m, id) {
  return JSON.stringify([m.meta.chat_id, m.meta.trust ?? '', id])
}

export function renderParts(parts) {
  return parts.length === 1 ? parts[0].content : parts.map(p => '[' + p.head + ']\n' + p.content).join('\n\n')
}

export function filterBatchRemaining(m, alreadyIds) {
  const ids = messageIdsOf(m)
  if (!ids.some(id => alreadyIds.has(id))) return m
  if (!m.parts) {
    if (ids.length === Number(m.meta.merged) && ids.every(id => alreadyIds.has(id))) return null
    throw new Error('无法安全拆分旧版混批，请升级本角色 daemon')
  }
  const parts = m.parts.filter(p => !p.id || !alreadyIds.has(p.id))
  if (!parts.length) return null
  const meta = { ...m.meta, ...parts[0].meta,
    message_id: parts.map(p => p.id).filter(Boolean).join(','), merged: String(parts.length) }
  const content = renderParts(parts)
  return { ...m, parts, meta, content }
}
