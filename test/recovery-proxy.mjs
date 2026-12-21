import { createServer } from 'node:http'
import { connect } from 'node:net'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { WebSocketServer } from 'ws'

const server = createServer()
const wss = new WebSocketServer({ server })
wss.on('connection', ws => ws.on('message', raw => {
  const m = JSON.parse(raw)
  if (m.id === undefined) return
  const history = existsSync('accepted') ? readFileSync('accepted','utf8').trim().split('\n').map(JSON.parse) : []
  appendFileSync('methods', m.method + '\n')
  let result = {}
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    result = { thread: { id: m.params.threadId ?? 'original' } }
  }
  if (m.method === 'thread/read') result = { thread: { turns: history.map(content => ({
    status: 'completed', items: [{ type: 'userMessage', content }],
  })) } }
  if (m.method === 'turn/start' || m.method === 'turn/steer') {
    appendFileSync('accepted', JSON.stringify(m.params.input) + '\n')
    if (!history.length) process.exit(3) // 已落历史，响应之前断开
    result = { turn: { id: 'turn-2' } }
  }
  ws.send(JSON.stringify({ id: m.id, result }))
}))
server.listen(0, '127.0.0.1', () => {
  const socket = connect(server.address().port, '127.0.0.1')
  process.stdin.pipe(socket)
  socket.pipe(process.stdout)
})
process.stdin.on('end', () => process.exit(0))
