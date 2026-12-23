import { createServer } from 'node:http'

function connectFrame(obj, flags = 0) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8')
  const frame = Buffer.alloc(5 + buf.length)
  frame.writeUInt8(flags, 0)
  frame.writeUInt32BE(buf.length, 1)
  buf.copy(frame, 5)
  return frame
}

/**
 * 内存版假 Antigravity Language Server：
 * 实现 ConversationService（Create/Get/Update）与 LanguageServerService（ListProjects/ReadProjects/
 * GetCascadeTrajectorySteps/SendUserCascadeMessage/CancelCascadeInvocation/SmartFocusConversation/StreamAgentStateUpdates）。
 */
export async function startFakeAgyServer({
  csrfToken = 'fake-csrf-token',
  projects = [],
  existingDeliveryKey = '',
} = {}) {
  const behavior = {}
  const calls = []
  const conversations = new Map()
  const subscribers = new Map() // conversationId -> Set<res>
  let seq = 0

  function ensureConv(id, opts = {}) {
    if (!conversations.has(id)) {
      const steps = existingDeliveryKey
        ? [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: `[feishu-delivery:${existingDeliveryKey}]` }] } }]
        : []
      conversations.set(id, {
        id,
        projectId: opts.projectId ?? '',
        title: opts.title ?? '',
        model: opts.model ?? 'flash',
        runState: 'RUN_STATE_IDLE',
        steps,
        timers: [],
      })
    }
    return conversations.get(id)
  }

  ensureConv('conv_existing', { title: 'Existing' })

  function pushStream(id, update) {
    const subs = subscribers.get(id)
    if (!subs) return
    const frame = connectFrame({ update })
    for (const res of subs) {
      if (!res.writableEnded) res.write(frame)
    }
  }

  function clearTimers(conv) {
    for (const t of conv.timers) clearTimeout(t)
    conv.timers = []
  }

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', d => chunks.push(d))
    req.on('end', async () => {
      const isCs = req.url.startsWith('/product.v1.ConversationService/')
      const expectedHeader = isCs ? req.headers['x-antigravity-csrf-token'] : req.headers['x-codeium-csrf-token']
      if (expectedHeader !== csrfToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 'permission_denied', message: 'bad csrf' }))
        return
      }
      const raw = Buffer.concat(chunks)
      if (req.url === '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates') {
        const bodyJson = raw.length >= 5 ? raw.subarray(5, 5 + raw.readUInt32BE(1)).toString('utf8') : '{}'
        const params = JSON.parse(bodyJson)
        calls.push({ method: 'StreamAgentStateUpdates', params })
        const conv = ensureConv(params.conversationId)
        res.socket?.setNoDelay(true)
        res.writeHead(200, { 'Content-Type': 'application/connect+json' })
        res.flushHeaders()
        let subs = subscribers.get(conv.id)
        if (!subs) { subs = new Set(); subscribers.set(conv.id, subs) }
        subs.add(res)
        res.on('close', () => subs.delete(res))
        res.write(connectFrame({
          update: {
            conversationId: conv.id,
            status: conv.runState === 'RUN_STATE_RUNNING' ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
          },
        }))
        return
      }

      const params = raw.length ? JSON.parse(raw.toString('utf8')) : {}
      const method = req.url.split('/').at(-1)
      calls.push({ method, params })
      if (behavior[method]) await new Promise(ok => setTimeout(ok,behavior[method]))
      const json = (obj, code = 200) => {
        res.writeHead(code, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(obj))
      }

      if (method === 'ListProjects') return json({ projectIds: projects.map(p => p.id) })
      if (method === 'ReadProjects') return json({ projects })
      if (method === 'CreateConversation') {
        const id = `conv_${++seq}`
        const conv = ensureConv(id, params)
        if (behavior.wrongProject) conv.projectId = 'unexpected'
        return json({
          conversation: {
            id: conv.id,
            metadata: { projectId: conv.projectId },
            annotations: { title: conv.title },
            state: { runState: conv.runState },
          },
        })
      }
      if (method === 'GetConversation') {
        const conv = conversations.get(params.conversationId)
        if (!conv) return json({ code: 'not_found', message: 'conversation not found' }, 404)
        if (behavior.finishOnRead) {
          behavior.finishOnRead = false
          clearTimers(conv)
          conv.runState = 'RUN_STATE_IDLE'
          pushStream(conv.id, { conversationId: conv.id, status: 'CASCADE_RUN_STATUS_IDLE' })
        }
        return json({
          id: conv.id,
          metadata: { projectId: conv.projectId },
          annotations: { title: conv.title },
          state: { runState: conv.runState },
        })
      }
      if (method === 'UpdateConversation') {
        const conv = ensureConv(params.conversationId)
        if (params.annotations?.title !== undefined) conv.title = params.annotations.title
        return json({
          id: conv.id,
          metadata: { projectId: conv.projectId },
          annotations: { title: conv.title },
          state: { runState: conv.runState },
        })
      }
      if (method === 'GetCascadeTrajectorySteps') {
        const conv = ensureConv(params.cascadeId)
        const offset = Number(params.stepOffset ?? 0)
        return json({ steps: conv.steps.slice(offset, offset + 50) })
      }
      if (method === 'SmartFocusConversation') return json({})
      if (method === 'CancelCascadeInvocation') {
        if (behavior.keepRunning) return json({})
        const conv = ensureConv(params.cascadeId)
        clearTimers(conv)
        conv.runState = 'RUN_STATE_IDLE'
        pushStream(conv.id, { conversationId: conv.id, status: 'CASCADE_RUN_STATUS_IDLE' })
        return json({})
      }
      if (method === 'SendUserCascadeMessage') {
        const conv = ensureConv(params.cascadeId)
        const text = params.items?.[0]?.text ?? params.messageText ?? ''
        conv.steps.push({
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          userInput: { items: [{ text }], userResponse: text, clientMessageId: params.clientMessageId ?? '' },
        })
        if (behavior.truncateNext) {
          behavior.truncateNext = false
          res.writeHead(200, { 'Content-Length': 300 })
          res.write('{"cascadeId":')
          setImmediate(() => res.destroy())
          return
        }
        const wasRunning = conv.runState === 'RUN_STATE_RUNNING'
        conv.runState = 'RUN_STATE_RUNNING'
        if (!wasRunning) {
          pushStream(conv.id, { conversationId: conv.id, status: 'CASCADE_RUN_STATUS_RUNNING' })
        }
        clearTimers(conv)
        // 测试主动控制在途响应、任务结束，避免定时自然结束抢在撤回前。
        if (behavior.holdTurn) {
          await behavior.beforeReply?.()
          return json({ cascadeId: conv.id })
        }
        const stepIdx = conv.steps.length
        conv.steps.push({ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_RUNNING' })
        if (text.includes('这步要审批')) {
          conv.timers.push(setTimeout(() => {
            pushStream(conv.id, {
              conversationId: conv.id,
              mainTrajectoryUpdate: {
                stepsUpdate: {
                  indices: [stepIdx],
                  steps: [{ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING', requestedInteraction: { permission: {} } }],
                },
              },
            })
          }, 20))
          conv.timers.push(setTimeout(() => {
            pushStream(conv.id, {
              conversationId: conv.id,
              mainTrajectoryUpdate: {
                stepsUpdate: {
                  indices: [stepIdx],
                  steps: [{ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE' }],
                },
              },
            })
          }, 80))
          conv.timers.push(setTimeout(() => {
            conv.runState = 'RUN_STATE_IDLE'
            pushStream(conv.id, { conversationId: conv.id, status: 'CASCADE_RUN_STATUS_IDLE' })
          }, 120))
        } else {
          conv.timers.push(setTimeout(() => {
            pushStream(conv.id, {
              conversationId: conv.id,
              mainTrajectoryUpdate: {
                stepsUpdate: {
                  indices: [stepIdx],
                  steps: [{ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_RUNNING' }],
                },
              },
            })
          }, 15))
          conv.timers.push(setTimeout(() => {
            conv.steps[stepIdx].status = 'CORTEX_STEP_STATUS_DONE'
            pushStream(conv.id, {
              conversationId: conv.id,
              mainTrajectoryUpdate: {
                stepsUpdate: {
                  indices: [stepIdx],
                  steps: [{ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE' }],
                },
              },
            })
          }, 500))
          conv.timers.push(setTimeout(() => {
            conv.runState = 'RUN_STATE_IDLE'
            pushStream(conv.id, { conversationId: conv.id, status: 'CASCADE_RUN_STATUS_IDLE' })
          }, 560))
        }
        return json({ cascadeId: conv.id })
      }
      return json({ code: 'unimplemented', message: req.url }, 404)
    })
  })

  await new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })
  const port = server.address().port
  return {
    address: `127.0.0.1:${port}`,
    port,
    csrfToken,
    calls, behavior,
    conversations,
    pushStream,
    dropStreams() {
      for (const subs of subscribers.values()) {
        for (const res of subs) res.destroy()
        subs.clear()
      }
    },
    close() {
      for (const conv of conversations.values()) clearTimers(conv)
      this.dropStreams()
      return new Promise(ok => server.close(() => ok()))
    },
  }
}
