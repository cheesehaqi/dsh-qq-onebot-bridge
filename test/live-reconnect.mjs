/**
 * Reproducible live-host check for disconnect/reconnect recovery.
 *
 * A fake OneBot client sends one group message, waits for the agent's quoted
 * reply, closes the WebSocket (bridge receives bot-disconnect and clears that
 * session), reconnects, and asks a new question. The new reply must quote the
 * NEW message id: the old session's ticket must not be reused. No real QQ
 * connection is used. Real ids are read from the local profile when omitted
 * and are never printed.
 *
 * Usage: node test/live-reconnect.mjs [--group <id>] [--user <id>] [--bot <id>] [--url ws://127.0.0.1:6700/]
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
let ws = null
let firstId = ''
let secondId = ''
let phase = 0
const quoted = []
let finished = false
function finish(ok, detail) {
  if (finished) return
  finished = true
  console.log(`${ok ? 'PASS' : 'FAIL'} ${detail}`)
  try { ws?.close() } catch { /* ignore */ }
  process.exit(ok ? 0 : 1)
}
function send(text) {
  const id = ++messageSeq
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'group', group_id: groupId, user_id: userId, self_id: botQq,
    message_id: id, sender: { card: '自检', nickname: '自检' },
    message: `[CQ:at,qq=${botQq},name=小鲸鱼] ${text}`,
  }))
  return String(id)
}
function onFrame(data) {
  const frame = JSON.parse(String(data))
  if (!frame.action) return
  if (frame.action === 'send_group_msg') {
    let quote = ''
    for (const segment of Array.isArray(frame.params?.message) ? frame.params.message : []) {
      if (segment.type === 'reply') quote = String(segment.data?.id ?? '')
    }
    if (quote) quoted.push(quote)
    if (phase === 0 && quote === firstId) {
      phase = 1
      try { ws.close() } catch { /* ignore */ }
      setTimeout(async () => {
        try {
          await new Promise((resolve, reject) => {
            const next = new WebSocket(url)
            next.on('open', () => { ws = next; ws.on('message', onFrame); phase = 2; secondId = send('断开重连后请只回复一个字：丙'); resolve() })
            next.on('error', reject)
          })
        } catch (error) { finish(false, `reconnect error: ${error.message}`) }
      }, 1800)
    } else if (phase === 2 && quote === secondId) {
      const ok = quoted.length === 2 && quoted[0] === firstId && quoted[1] === secondId && firstId !== secondId
      finish(ok, `disconnect/reconnect: new reply quotes new message; old=${quoted[0] === firstId ? 'yes' : 'no'}; replies=${quoted.length}`)
    }
  }
  try { ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: messageSeq }, echo: frame.echo })) } catch { /* ignore */ }
}
ws = new WebSocket(url)
ws.on('open', () => { firstId = send('请只回复一个字：甲') })
ws.on('message', onFrame)
ws.on('error', (error) => finish(false, `WebSocket error: ${error.message}`))
setTimeout(() => finish(false, `timeout waiting for reconnect replies (phase=${phase}, got ${quoted.length})`), 160_000)
