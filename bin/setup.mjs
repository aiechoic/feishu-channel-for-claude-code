#!/usr/bin/env node
// 在配置目录生成 mcp.json 和 settings.json，并打印启动命令
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { configFile, HERE } from '../src/common.mjs'
import { channelCommand, writeClaudeFiles } from '../src/claude-launch.mjs'
import { platformOf } from '../src/platform.mjs'
import { agyMcpServerName } from '../src/agy-rpc.mjs'

const codexMode = process.argv.includes('--codex')
const agyMode = process.argv.includes('--agy')
process.argv = process.argv.filter(a => a !== '--codex' && a !== '--agy')
const cfgFile = configFile()
const dir = dirname(cfgFile)
if (codexMode && agyMode) {
  console.error('--codex 和 --agy 不能同时传')
  process.exit(2)
}
if (codexMode) {
  const p = platformOf(existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {})
  if (!p.codex) {
    console.error(`Codex 接入目前只支持飞书，这份配置是 ${p.label}`)
    process.exit(2)
  }
  // 生成独立片段，不覆盖用户的全局 Codex 配置。
  const toml = `[mcp_servers.feishu]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([join(HERE, 'bridge.mjs')])}\n\n[mcp_servers.feishu.env]\nFEISHU_CHANNEL_CONFIG = ${JSON.stringify(cfgFile)}\nFEISHU_CODEX_TOOLS_ONLY = "1"\n`
  writeFileSync(join(dir, 'codex.config.toml'), toml)
  console.log(`node ${JSON.stringify(join(HERE, 'codex.mjs'))} ${JSON.stringify(cfgFile)}`)
  console.log(`MCP fragment: ${join(dir, 'codex.config.toml')}; session events provide lifecycle reporting, no Claude hooks installed.`)
  process.exit(0)
}
if (agyMode) {
  const cfgObj = existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, 'utf8')) : {}
  const p = platformOf(cfgObj)
  if (!p.agy) {
    console.error(`Antigravity 接入目前只支持飞书，这份配置是 ${p.label}`)
    process.exit(2)
  }
  const serverName = agyMcpServerName(cfgObj)
  const mcp = {
    mcpServers: {
      [serverName]: {
        command: process.execPath,
        args: [join(HERE, 'bridge.mjs')],
        env: { FEISHU_CHANNEL_CONFIG: cfgFile, FEISHU_CODEX_TOOLS_ONLY: '1' },
        tools: { reply: { eager: true } },
      },
    },
  }
  writeFileSync(join(dir, 'agy.mcp_config.json'), JSON.stringify(mcp, null, 2) + '\n')
  console.log(`node ${JSON.stringify(join(HERE, 'agy.mjs'))} ${JSON.stringify(cfgFile)}`)
  console.log(`MCP fragment: ${join(dir, 'agy.mcp_config.json')}; merge mcpServers.${serverName} into workspace .agents/mcp_config.json (team-agy does this automatically).`)
  process.exit(0)
}
writeClaudeFiles(cfgFile)
console.log(channelCommand(cfgFile))
console.log('装了 team-claude（node bin/install.mjs）的话，以后在工作目录直接打 team-claude。')
