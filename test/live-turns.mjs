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
 *   - each reply quotes its own message (independent FIFO tickets).
 *
 * Real ids are read from the local profile when args are omitted and are never
 * printed. Usage:
 *   node test/live-turns.mjs [--group <id>] [--user <id>] [--bot <id>] [--url ws://127.0.0.1:6700/]
 */
import { WebSocket } from 'ws'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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
function finish(ok, detail) {
  if (finished) return
  finished = true
  console.log(`${ok ? 'PASS' : 'FAIL'} ${detail}`)
  try { ws.close() } catch { /* ignore */ }
  process.exit(ok ? 0 : 1)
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
    if (Array.isArray(message)) {
      for (const segment of message) if (segment.type === 'reply') quote = String(segment.data?.id ?? '')
    }
    if (quote) replies.push(quote)
    if (replies.length >= 2) {
      const first = replies[0] === pendingIds[0] ? 'first' : replies[0] === pendingIds[1] ? 'second' : 'other'
      const second = replies[1] === pendingIds[1] ? 'second' : replies[1] === pendingIds[0] ? 'first' : 'other'
      const ok = replies.length === 2 && new Set([replies[0], replies[1]]).size === 2 &&
        replies.includes(pendingIds[0]) && replies.includes(pendingIds[1])
      finish(ok, `two sequential replies; quotes=${first},${second}; replies=${replies.length}`)
    }
  }
  ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: messageSeq }, echo: frame.echo }))
})
ws.on('error', (error) => finish(false, `WebSocket error: ${error.message}`))
setTimeout(() => finish(false, `timeout waiting for two replies (got ${replies.length})`), 150_000)
