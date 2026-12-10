// 假 Codex 的前几次启动起来不久就带着 stderr 退出（退出码 3），之后正常：测接收端记录退出原因、自动重连和停止重连。
import { appendFileSync, readFileSync } from 'node:fs'
const counter = `${process.env.FAKE}/crash-count`
let n = 0
try { n = readFileSync(counter, 'utf8').length } catch {}
appendFileSync(counter, 'x')
if (n < Number(process.env.FAKE_CRASH_TIMES ?? 0)) {
  setTimeout(() => { process.stderr.write(`fatal: crash-test ${n + 1}\n`); process.exit(3) }, Number(process.env.FAKE_CRASH_AFTER_MS ?? 300))
}
await import('./fake-codex.mjs')
