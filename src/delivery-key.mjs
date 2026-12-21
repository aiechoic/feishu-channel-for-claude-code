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
