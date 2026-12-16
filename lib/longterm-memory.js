/**
 * Structured long-term memory for one QQ conversation.
 *
 * The rolling `qq-memory` window is deliberately dumb: it keeps the last N
 * chat lines so a restarted host can continue. This module adds the missing
 * layer: a small, editable list of durable facts/dates (birthdays,
 * anniversaries, preferences, promises) that the agent can remember across
 * sessions without stuffing the whole transcript into the prompt.
 *
 * Storage is a per-chat JSON document; all public functions are pure except
 * `loadStore`/`saveStore` so the ranking and date math are unit-testable.
 */
import { randomUUID } from 'node:crypto'
import { readJson, writeJsonAtomic } from './store.js'

export const LONG_TERM_VERSION = 1
export const LONG_TERM_KINDS = Object.freeze(['birthday', 'anniversary', 'event', 'preference', 'promise', 'fact'])
export const KIND_LABELS = Object.freeze({
  birthday: '生日',
  anniversary: '纪念日',
  event: '事件',
  preference: '偏好',
  promise: '约定',
  fact: '事实',
})
const KIND_IMPORTANCE = Object.freeze({
  birthday: 5,
  anniversary: 5,
  promise: 4,
  event: 4,
  preference: 3,
  fact: 3,
})
const DATE_DISPLAY = /^\d{4}-\d{2}-\d{2}$/

function text(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function localDate(year, month, day) {
  return new Date(year, month - 1, day, 0, 0, 0, 0)
}

function validYmd(year, month, day) {
  const date = localDate(year, month, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function startOfDay(now = Date.now()) {
  const date = now instanceof Date ? new Date(now.getTime()) : new Date(now)
  date.setHours(0, 0, 0, 0)
  return date
}

function dateFromNow(days, now = new Date()) {
  const date = startOfDay(now)
  date.setDate(date.getDate() + days)
  return { date: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`, annual: false, display: `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` }
}

/**
 * Extract a date from free text. Supports:
 *   2026-10-12 / 2026/10/12 / 2026.10.12
 *   10月12日 / 10 月 12 号 / 每年 10月12日
 *   10-12 / 10/12 (month-day only)
 *   今天 / 明天 / 后天
 * Returns null when the text has no recognisable date, so normal chat is not
 * accidentally turned into an event.
 */
export function parseDateText(input, now = new Date()) {
  const raw = text(input)
  if (!raw) return null
  const full = /(?:^|[^\d])(\d{4})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})(?:[^\d]|$)/.exec(raw)
  if (full) {
    const year = Number(full[1])
    const month = Number(full[2])
    const day = Number(full[3])
    if (validYmd(year, month, day)) {
      return { date: `${year}-${pad2(month)}-${pad2(day)}`, annual: false, display: `${year}-${pad2(month)}-${pad2(day)}` }
    }
  }
  const cnFull = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(raw)
  if (cnFull) {
    const year = Number(cnFull[1])
    const month = Number(cnFull[2])
    const day = Number(cnFull[3])
    if (validYmd(year, month, day)) {
      return { date: `${year}-${pad2(month)}-${pad2(day)}`, annual: false, display: `${year}-${pad2(month)}-${pad2(day)}` }
    }
  }
  const cn = /(?:每年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(raw)
  if (cn) {
    const month = Number(cn[1])
    const day = Number(cn[2])
    if (validYmd(2000, month, day)) {
      return { date: `--${pad2(month)}-${pad2(day)}`, annual: true, display: `${month}月${day}日` }
    }
  }
  const slash = /(?:^|[^\d])(\d{1,2})\s*[-/]\s*(\d{1,2})(?:[^\d]|$)/.exec(raw)
  if (slash) {
    const month = Number(slash[1])
    const day = Number(slash[2])
    if (validYmd(2000, month, day)) {
      return { date: `--${pad2(month)}-${pad2(day)}`, annual: true, display: `${month}月${day}日` }
    }
  }
  if (/今天/.test(raw)) return dateFromNow(0, now)
  if (/明天/.test(raw)) return dateFromNow(1, now)
  if (/后天/.test(raw)) return dateFromNow(2, now)
  return null
}

function inferKind(input) {
  const s = text(input)
  if (/生日|生辰|出生/.test(s)) return 'birthday'
  if (/纪念日|周年|结婚纪念|恋爱纪念/.test(s)) return 'anniversary'
  if (/答应|约定|承诺|说好/.test(s)) return 'promise'
  if (/喜欢|讨厌|爱吃|不吃|偏好|习惯/.test(s)) return 'preference'
  if (/考试|面试|出差|旅行|搬家|会议|约会|活动|比赛|演出|开学|放假/.test(s)) return 'event'
  return 'fact'
}

export function normalizeKind(value, fallback = 'fact') {
  const kind = text(value).toLowerCase()
  if (LONG_TERM_KINDS.includes(kind)) return kind
  const label = Object.entries(KIND_LABELS).find(([, valueLabel]) => valueLabel === text(value))
  return label ? label[0] : fallback
}

function normalizeDateInfo(info, kind, now = new Date()) {
  if (!info || !info.date) return null
  if (kind === 'birthday' || kind === 'anniversary') {
    const match = /^--(\d{2})-(\d{2})$/.exec(info.date) || /^\d{4}-(\d{2})-(\d{2})$/.exec(info.date)
    if (!match) return null
    const month = Number(match[1])
    const day = Number(match[2])
    if (!validYmd(2000, month, day)) return null
    return { date: `--${pad2(month)}-${pad2(day)}`, annual: true, display: `${month}月${day}日` }
  }
  if (DATE_DISPLAY.test(info.date)) {
    const [year, month, day] = info.date.split('-').map(Number)
    if (!validYmd(year, month, day)) return null
    return { date: info.date, annual: info.annual === true, display: `${year}-${pad2(month)}-${pad2(day)}` }
  }
  return null
}

/**
 * Turn `/记住 …` text into a validated memory write.
 * The command text is kept as the human-readable fact; `kind` and `date` are
 * inferred only when the wording is clear enough.
 */
export function parseRememberCommand(raw, now = new Date()) {
  const match = /^\s*[/／](?:记住|remember)\s*(.*)$/i.exec(String(raw ?? ''))
  if (!match) return { ok: false, reason: '用法：/记住 我的生日是 10 月 12 日' }
  const rest = text(match[1])
  if (rest === '') return { ok: false, reason: '要记什么？例如：/记住 我的生日是 10 月 12 日' }
  const kind = inferKind(rest)
  const parsedDate = parseDateText(rest, now)
  const dateInfo = normalizeDateInfo(parsedDate, kind, now)
  return {
    ok: true,
    kind,
    text: rest.slice(0, 500),
    date: dateInfo?.date ?? '',
    annual: dateInfo?.annual ?? false,
    dateDisplay: dateInfo?.display ?? '',
    importance: KIND_IMPORTANCE[kind] ?? 3,
  }
}

export function createEntry(input, now = Date.now()) {
  const kind = normalizeKind(input?.kind)
  const fact = text(input?.text).slice(0, 500)
  if (fact === '') return null
  const dateInfo = normalizeDateInfo(parseDateText(input?.date || fact, new Date(now)), kind, new Date(now))
  const entry = {
    id: text(input?.id).slice(0, 80) || randomUUID(),
    kind,
    text: fact,
    date: dateInfo?.date ?? '',
    annual: dateInfo?.annual === true,
    display: dateInfo?.display ?? '',
    importance: Math.max(1, Math.min(5, Math.floor(Number(input?.importance) || KIND_IMPORTANCE[kind] || 3))),
    subject: text(input?.subject).slice(0, 80),
    subjectName: text(input?.subjectName).slice(0, 80),
    sourceMessageId: text(input?.sourceMessageId).slice(0, 80),
    createdBy: Number(input?.createdBy) || 0,
    createdAt: Number(input?.createdAt) || now,
    updatedAt: Number(input?.updatedAt) || now,
  }
  return entry
}

function entryKey(entry) {
  return `${entry.kind}|${entry.subject}|${entry.text.toLocaleLowerCase()}|${entry.date}`
}

export function emptyStore() {
  return { version: LONG_TERM_VERSION, updatedAt: 0, entries: [] }
}

/** Load and sanitise a store; corrupt files degrade to an empty store. */
export function loadStore(file) {
  const raw = readJson(file, null)
  return sanitizeStore(raw)
}

export function sanitizeStore(raw) {
  const store = emptyStore()
  if (!raw || typeof raw !== 'object') return store
  if (Number.isFinite(Number(raw.updatedAt))) store.updatedAt = Number(raw.updatedAt)
  const seen = new Set()
  const entries = Array.isArray(raw.entries) ? raw.entries : []
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue
    const entry = createEntry(item, Number(item.createdAt) || Date.now())
    if (!entry) continue
    const key = entryKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    store.entries.push(entry)
  }
  return store
}

export function saveStore(file, store) {
  const safe = sanitizeStore(store)
  safe.updatedAt = Date.now()
  return writeJsonAtomic(file, safe, { pretty: true })
}

/**
 * Add one entry, de-duplicating by kind/subject/text/date. An existing entry is
 * refreshed (importance and text) instead of creating a second copy.
 */
export function addEntry(store, input, { maxEntries = 100, now = Date.now() } = {}) {
  const entry = createEntry({ ...input, createdAt: now, updatedAt: now }, now)
  if (!entry) return { ok: false, reason: '记的内容为空' }
  const target = sanitizeStore(store)
  const key = entryKey(entry)
  const existing = target.entries.find((item) => entryKey(item) === key)
  if (existing) {
    existing.text = entry.text
    existing.importance = Math.max(existing.importance, entry.importance)
    existing.subjectName = entry.subjectName || existing.subjectName
    existing.updatedAt = now
    target.updatedAt = now
    return { ok: true, duplicate: true, entry: existing, store: target }
  }
  target.entries.push(entry)
  const cap = Math.max(1, Math.floor(Number(maxEntries) || 100))
  if (target.entries.length > cap) {
    target.entries.sort((a, b) => (b.importance - a.importance) || (b.updatedAt - a.updatedAt))
    target.entries = target.entries.slice(0, cap)
  }
  target.updatedAt = now
  return { ok: true, duplicate: false, entry, store: target }
}

/** Remove entries matching an id prefix, kind label, subject, or text substring. */
export function removeEntries(store, query, { createdBy = 0, allowAll = false } = {}) {
  const needle = text(query).toLocaleLowerCase()
  if (needle === '') return { ok: false, reason: '要忘记什么？例如：/忘记 生日', removed: [] }
  const target = sanitizeStore(store)
  const removed = []
  target.entries = target.entries.filter((entry) => {
    const owner = Number(entry.createdBy) || 0
    if (!allowAll && owner !== Number(createdBy)) return true
    const haystack = `${entry.id} ${KIND_LABELS[entry.kind] ?? entry.kind} ${entry.subject} ${entry.subjectName} ${entry.text}`.toLocaleLowerCase()
    if (!haystack.includes(needle)) return true
    removed.push(entry)
    return false
  })
  if (removed.length > 0) target.updatedAt = Date.now()
  return { ok: removed.length > 0, removed, store: target, reason: removed.length > 0 ? '' : '没有找到匹配的记忆' }
}

function entryDate(entry, now = new Date()) {
  if (!entry.date) return null
  if (entry.date.startsWith('--')) {
    const match = /^--(\d{2})-(\d{2})$/.exec(entry.date)
    if (!match) return null
    let candidate = localDate(now.getFullYear(), Number(match[1]), Number(match[2]))
    const today = startOfDay(now)
    if (candidate.getTime() < today.getTime()) candidate = localDate(now.getFullYear() + 1, Number(match[1]), Number(match[2]))
    return candidate
  }
  const [year, month, day] = entry.date.split('-').map(Number)
  return validYmd(year, month, day) ? localDate(year, month, day) : null
}

export function daysUntil(entry, now = new Date()) {
  const date = entryDate(entry, now)
  if (!date) return null
  return Math.round((date.getTime() - startOfDay(now).getTime()) / 86_400_000)
}

export function formatRelative(entry, now = new Date()) {
  const days = daysUntil(entry, now)
  if (days === null) return ''
  if (days === 0) return '今天'
  if (days === 1) return '明天'
  if (days > 1) return `还有 ${days} 天`
  return '已过期'
}

function lineFor(entry, now = new Date()) {
  const label = KIND_LABELS[entry.kind] ?? '记忆'
  const who = entry.subjectName || entry.subject || ''
  const date = entry.display || (entry.date.startsWith('--') ? entry.date.slice(2).replace('-', '月') + '日' : entry.date)
  const relative = formatRelative(entry, now)
  const datePart = date ? `${date}${relative ? `（${relative}）` : ''}` : ''
  // 用户原话可能是「10月18号」，而 display 是「10月18日」；不能因为
  // 一个字不同就把同一个日期在列表里打印两遍。
  const dateInText = Boolean(date) && (
    entry.text.includes(date)
    || entry.text.includes(date.replace(/日$/, '号'))
    || entry.text.includes(date.replace(/日$/, ''))
  )
  const suffix = datePart
    ? (dateInText ? (relative ? `（${relative}）` : '') : ` — ${datePart}`)
    : ''
  return `- [${label}] ${who ? `${who}：` : ''}${entry.text}${suffix}`
}

/**
 * Ranking for prompt injection: high importance first, then dates that are
 * near (birthdays/anniversaries get a boost), then recency. Output is capped by
 * both entry count and characters so the system prompt stays small.
 */
export function selectForPrompt(store, { now = new Date(), limit = 12, maxChars = 1200 } = {}) {
  const target = sanitizeStore(store)
  const today = startOfDay(now)
  const scored = target.entries.map((entry) => {
    const days = daysUntil(entry, now)
    let score = entry.importance * 100
    if (entry.kind === 'birthday' || entry.kind === 'anniversary') score += 50
    if (days !== null) {
      if (days >= 0 && days <= 30) score += (31 - days) * 20
      else if (days < -1) score -= 250
      else score -= 100
    }
    // Stable tie-break: newer edits slightly preferred, but never over importance.
    score += Math.min(30, Math.floor((Number(entry.updatedAt) || 0) / 1e10))
    return { entry, score }
  }).sort((a, b) => b.score - a.score)

  const lines = []
  let chars = 0
  for (const { entry } of scored) {
    const line = lineFor(entry, now)
    if (lines.length >= Math.max(1, Math.floor(Number(limit) || 12))) break
    if (chars + line.length > Math.max(200, Math.floor(Number(maxChars) || 1200))) break
    lines.push(line)
    chars += line.length
  }
  return lines
}

/** Compact list for `/记忆`. */
export function formatMemoryList(store, { now = new Date(), limit = 50 } = {}) {
  const target = sanitizeStore(store)
  if (target.entries.length === 0) return []
  return [...target.entries]
    .sort((a, b) => {
      const da = daysUntil(a, now)
      const db = daysUntil(b, now)
      if (da !== null && db !== null && da !== db) return da - db
      if ((a.kind === 'birthday' || a.kind === 'anniversary') !== (b.kind === 'birthday' || b.kind === 'anniversary')) {
        return (b.kind === 'birthday' || b.kind === 'anniversary') ? 1 : -1
      }
      return (b.importance - a.importance) || (b.updatedAt - a.updatedAt)
    })
    .slice(0, Math.max(1, Math.floor(Number(limit) || 50)))
    .map((entry) => lineFor(entry, now))
}

export function countEntries(store) {
  return sanitizeStore(store).entries.length
}

export function isAnnualDate(entry) {
  return entry?.annual === true || (typeof entry?.date === 'string' && entry.date.startsWith('--'))
}
