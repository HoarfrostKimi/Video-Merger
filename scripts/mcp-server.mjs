// scripts/mcp-server.mjs - 视频合并项目专属维护 MCP Server（stdio / JSON-RPC 2.0）
// 启动方式：node scripts/mcp-server.mjs（已在根目录 .mcp.json 注册；或在 MCP 客户端配置 command: "node", args: ["<项目绝对路径>/scripts/mcp-server.mjs"]）
// 注意：stdio 传输中 stdout 只准写协议消息，诊断日志一律走 stderr。
import { createInterface } from 'node:readline'
import { handleRpcMessage } from './lib/mcpCore.mjs'

process.stderr.write('[video-merger-mcp] maintainer MCP server started on stdio\n')

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch (e) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: ' + e.message } }) + '\n')
    return
  }
  Promise.resolve(handleRpcMessage(msg))
    .then((resp) => {
      if (resp) process.stdout.write(JSON.stringify(resp) + '\n')
    })
    .catch((e) => {
      process.stderr.write('[video-merger-mcp] unhandled error: ' + (e?.stack || e) + '\n')
    })
})

process.stdin.on('end', () => process.exit(0))
