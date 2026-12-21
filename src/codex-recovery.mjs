import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { join } from 'node:path'
import { HERE } from './common.mjs'

function listening(path) {
  return new Promise(resolve => {
    const socket = connect(path)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', e => resolve(!['ENOENT', 'ECONNREFUSED'].includes(e.code)))
    socket.setTimeout(1000, () => { socket.destroy(); resolve(true) })
  })
}

// 探测只用于减少拉起次数，并发启动最终由 supervise 的本角色端点互斥。
export function recovery(paths, config, needed) {
  let next = 0, delay = 1000, probing = false
  return async function ensure() {
    if (probing || Date.now() < next || !needed()) return
    probing = true
    try {
      if (await listening(paths.superSock) || await listening(paths.sock) || !needed()) return
      const child = spawn(process.execPath, [join(HERE, 'supervise.mjs')], {
        env: { ...process.env, FEISHU_CHANNEL_CONFIG: config }, detached: true, stdio: 'ignore', windowsHide: true,
      })
      child.on?.('error', e => console.error('supervise:', e.code))
      child.unref()
      delay = Math.min(delay * 2, 15000)
    } finally {
      next = Date.now() + delay
      probing = false
    }
  }
}
