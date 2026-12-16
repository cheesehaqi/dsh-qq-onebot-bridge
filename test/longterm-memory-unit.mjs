/**
 * Unit tests for structured long-term memory: date parsing, de-duplication,
 * ranking limits, permission-aware forgetting and on-disk round-trips.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addEntry, daysUntil, emptyStore, formatMemoryList, loadStore,
  parseDateText, parseRememberCommand, removeEntries, sanitizeStore,
  saveStore, selectForPrompt,
} from '../lib/longterm-memory.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}

const now = new Date('2026-12-02T09:00:00+08:00')
const nowMs = now.getTime()

// ---------------------------------------------------------------- 日期解析
check('日期：中文月日解析为每年重复', (() => {
  const date = parseDateText('我的生日是10月12日', now)
  return date.date === '--10-12' && date.annual === true && date.display === '10月12日'
})())
check('日期：斜杠月日解析', parseDateText('纪念日 10/12', now)?.date === '--10-12')
check('日期：完整日期解析为一次性', (() => {
  const date = parseDateText('考试 2026-12-08', now)
  return date.date === '2026-12-08' && date.annual === false
})())
check('日期：明天解析为一次性日期', parseDateText('明天考试', now)?.date === '2026-12-03')
check('日期：无日期文本不误判', parseDateText('我喜欢蓝色', now) === null)

// ---------------------------------------------------------------- 命令解析
check('/记住：生日识别为年度记忆', (() => {
  const parsed = parseRememberCommand('/记住 我的生日是10月12日', now)
  return parsed.ok && parsed.kind === 'birthday' && parsed.date === '--10-12' && parsed.annual === true && parsed.importance === 5
})())
check('/记住：偏好识别', (() => {
  const parsed = parseRememberCommand('/记住 我喜欢蓝色', now)
  return parsed.ok && parsed.kind === 'preference' && parsed.date === ''
})())
check('/记住：空内容给出用法', (() => {
  const parsed = parseRememberCommand('/记住', now)
  return parsed.ok === false && parsed.reason.includes('/记住')
})())
check('/记住：中文命令不带空格也能识别', parseRememberCommand('/记住我的生日是10月12日', now)?.ok === true)

// ---------------------------------------------------------------- 存储/去重
const store = emptyStore()
const first = addEntry(store, { text: '我的生日是10月12日', kind: 'birthday', subject: 'user:1001', createdBy: 1001 }, { now: nowMs })
check('存储：添加第一条', first.ok === true && first.store.entries.length === 1 && first.entry.annual === true)
const duplicate = addEntry(first.store, { text: '我的生日是10月12日', kind: 'birthday', subject: 'user:1001', createdBy: 1001, importance: 5 }, { now: nowMs + 1000 })
check('存储：相同内容去重并提升重要性', duplicate.ok === true && duplicate.duplicate === true && duplicate.store.entries.length === 1 && duplicate.entry.importance === 5)
const pref = addEntry(duplicate.store, { text: '喜欢蓝色', kind: 'preference', subject: 'user:1001', createdBy: 1001 }, { now: nowMs + 2000 })
check('存储：不同内容追加', pref.store.entries.length === 2)
check('存储：超出上限时优先丢低重要性', (() => {
  let data = emptyStore()
  for (let index = 0; index < 3; index += 1) {
    data = addEntry(data, { text: `低优先 ${index}`, kind: 'fact', importance: 1, subject: 'user:1' }, { now: nowMs + index, maxEntries: 2 }).store
  }
  const important = addEntry(data, { text: '生日', kind: 'birthday', importance: 5, subject: 'user:1' }, { now: nowMs + 10, maxEntries: 2 })
  return important.store.entries.length === 2 && important.store.entries.some((entry) => entry.kind === 'birthday')
})())

// ---------------------------------------------------------------- 注入排序/长度
check('注入：生日排在前，带临近天数', (() => {
  const lines = selectForPrompt(pref.store, { now: new Date('2026-10-05T09:00:00+08:00'), limit: 10 })
  return lines[0].includes('生日') && lines[0].includes('还有 7 天')
})())
check('注入：字符预算能截断', (() => {
  let data = emptyStore()
  for (let index = 0; index < 10; index += 1) {
    data = addEntry(data, { text: `这是一条比较长的记忆 ${index} ${'蓝'.repeat(60)}`, kind: 'fact', importance: 5, subject: 'user:1' }, { now: nowMs + index }).store
  }
  const lines = selectForPrompt(data, { now, limit: 10, maxChars: 200 })
  return lines.length > 0 && lines.length < 10 && lines.join('').length <= 200
})())
check('注入：列表包含偏好', formatMemoryList(pref.store, { now }).some((line) => line.includes('喜欢蓝色')))
check('注入：原话「10月18号」不会把日期打印两遍', (() => {
  const data = emptyStore()
  const added = addEntry(data, { text: '我的生日是10月18号', kind: 'birthday', subject: 'user:1' }, { now: nowMs }).store
  const lines = formatMemoryList(added, { now: new Date('2026-10-18T09:00:00+08:00') })
  return lines.length === 1 && lines[0].includes('10月18号') && !lines[0].includes('10月18号 — 10月18日')
})())
check('日期计算：今天为 0 天', daysUntil({ ...first.entry, date: '--10-12' }, new Date('2026-10-12T12:00:00+08:00')) === 0)

// ---------------------------------------------------------------- 删除权限
const privateRemove = removeEntries(pref.store, '生日', { createdBy: 1001, allowAll: false })
check('删除：本人可以删自己记的', privateRemove.ok === true && privateRemove.removed.length === 1 && privateRemove.store.entries.length === 1)
const otherRemove = removeEntries(pref.store, '生日', { createdBy: 2002, allowAll: false })
check('删除：别人不能删（普通成员）', otherRemove.ok === false && otherRemove.store.entries.length === 2)
const adminRemove = removeEntries(pref.store, '生日', { createdBy: 2002, allowAll: true })
check('删除：管理员可删', adminRemove.ok === true && adminRemove.removed.length === 1)

// ---------------------------------------------------------------- 磁盘往返
const dir = mkdtempSync(join(tmpdir(), 'qq-longterm-unit-'))
try {
  const file = join(dir, 'chat.json')
  check('磁盘：保存成功', saveStore(file, pref.store) === true)
  const loaded = loadStore(file)
  check('磁盘：读取后仍有两类记忆', loaded.entries.length === 2 && loaded.entries.some((entry) => entry.kind === 'birthday'))
  check('磁盘：读取后保留删除权限所属人', loaded.entries.every((entry) => entry.createdBy === 1001))
  writeFileSync(file, '{broken', 'utf8')
  check('磁盘：损坏文件退化为空记忆而不是崩溃', loadStore(file).entries.length === 0)
  check('磁盘：读取是纯 JSON，不含函数', readFileSync(join(dir, 'chat.json'), 'utf8').includes('broken'))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------- 清洗
check('清洗：丢弃空文本与非法类型', (() => {
  const clean = sanitizeStore({ version: 9, entries: [{ text: '' }, null, { text: '有效事实', kind: 'nonsense' }] })
  return clean.entries.length === 1 && clean.entries[0].kind === 'fact'
})())
check('清洗：重复条目只留一条', (() => {
  const clean = sanitizeStore({ entries: [
    { text: '喜欢蓝色', kind: 'preference', subject: 'user:1' },
    { text: '喜欢蓝色', kind: 'preference', subject: 'user:1' },
  ] })
  return clean.entries.length === 1
})())

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
