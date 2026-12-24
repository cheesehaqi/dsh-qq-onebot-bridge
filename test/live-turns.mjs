/**
 * Reproducible live-host check for DSH turn ordering and quote binding.
 *
 * Prereqs: the target DSH host is running and the bridge reverse-WS endpoint
 * (default ws://127.0.0.1:6700/) is loaded. No real QQ connection is used: this
 * process is a fake OneBot client and replies to outbound actions locally.
 *
 * It sends TWO followup-triggering group messages back-to-back, before the first
 * turn finishes, then verifies that:
 *   - two separate turn replies arrive (followups were not merged), and
 *   - 甲 arrives first quoting the first message, and 乙 arrives second quoting
 *     the second message (independent FIFO tickets; reversed/duplicate quotes fail).
 * If the model does not answer 甲/乙 in order, the run is INCONCLUSIVE (exit 2).
 *
 * Real ids are read from the local profile when args are omitted and are never
 * printed. Usage:
 *   node test/live-turns.mjs [--group <id>] [--user <id>] [--bot <id>] [--url ws://127.0.0.1:6700/]
 */
import { WebSocket } from 'ws'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { evaluateTurnPairing } from './live-turns-eval.mjs'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}
function privateIds() {
  for (const profile of ['desktop', 'web']) {
    try {
      const text = readFileSync(join(homedir(), '.dsh', 'profiles', profile, 'cordis.patch.yml'), 'utf8')
      const pick = (re) => (re.exec(text)?.[1] ?? '').split(',').map((item) => item.trim()).filter(Boolean)
      const ids = {
        bot: (/^\s*botQq:\s*(\d+)/m.exec(text)?.[1] ?? ''),
        user: pick(/^\s*allowUsers:\s*\[([^\]]*)\]/m)[0] ?? '',
        group: pick(/^\s*allowGroups:\s*\[([^\]]*)\]/m)[0] ?? '',
      }
      if (ids.bot && ids.user && ids.group) return ids
    } catch { /* try next profile */ }
  }
  return { bot: '', user: '', group: '' }
}
const local = privateIds()
const groupId = Number(arg('group', local.group || '100000001'))
const userId = Number(arg('user', local.user || '2000000001'))
const botQq = Number(arg('bot', local.bot || '3000000001'))
const url = arg('url', 'ws://127.0.0.1:6700/')
if (!groupId || !userId || !botQq) { console.log('FAIL missing group/user/bot ids'); process.exit(1) }

let messageSeq = (Date.now() % 100000) * 100 + 10
function sendMessage(ws, text) {
  const id = ++messageSeq
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'group', group_id: groupId, user_id: userId, self_id: botQq,
    message_id: id, sender: { card: '自检', nickname: '自检' },
    message: `[CQ:at,qq=${botQq},name=小鲸鱼] ${text}`,
  }))
  return String(id)
}

const ws = new WebSocket(url)
const pendingIds = []
const replies = []
let finished = false
function finish(code, detail) {
  if (finished) return
  finished = true
  console.log(`${code === 0 ? 'PASS' : code === 2 ? 'INCONCLUSIVE' : 'FAIL'} ${detail}`)
  try { ws.close() } catch { /* ignore */ }
  process.exit(code)
}

ws.on('open', () => {
  // Back-to-back: both followups are queued before the first model answer returns.
  pendingIds.push(sendMessage(ws, '请只回复一个字：甲'))
  pendingIds.push(sendMessage(ws, '请只回复一个字：乙'))
})
ws.on('message', (data) => {
  const frame = JSON.parse(String(data))
  if (!frame.action) return
  if (frame.action === 'send_group_msg') {
    const message = frame.params?.message
    let quote = ''
    let text = ''
    if (Array.isArray(message)) {
      for (const segment of message) {
        if (segment.type === 'reply') quote = String(segment.data?.id ?? '')
        if (segment.type === 'text') text += String(segment.data?.text ?? '')
      }
    }
    if (text !== '') replies.push({ quote, text })
    if (replies.length >= 2) {
      const result = evaluateTurnPairing({ firstId: pendingIds[0], secondId: pendingIds[1], replies })
      finish(result.status === 'pass' ? 0 : result.status === 'inconclusive' ? 2 : 1, result.detail)
    }
  }
  ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: messageSeq }, echo: frame.echo }))
})
ws.on('error', (error) => finish(1, `WebSocket error: ${error.message}`))
setTimeout(() => finish(1, `timeout waiting for two replies (got ${replies.length})`), 150_000)
