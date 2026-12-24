/**
 * Canonical global behavior snapshot for the v0.9.0 group-override preview/save gate.
 *
 * The hash must change when any global setting that affects group behavior,
 * admission hints or text-@ parsing changes, and must stay stable when the same
 * inputs are represented with different list order/whitespace. It never includes
 * secrets, tokens or model parameters.
 */
import { createHash } from 'node:crypto'
import { normalizeQuietRanges } from './panel.js'

export const GLOBAL_BEHAVIOR_HASH_VERSION = 1
export const GLOBAL_BEHAVIOR_HASH_ALGORITHM = 'sha256'

const numberList = (value) => {
  const seen = new Set()
  for (const raw of Array.isArray(value) ? value : []) {
    const n = Number(raw)
    if (Number.isSafeInteger(n) && n >= 0) seen.add(n)
  }
  return [...seen].sort((a, b) => a - b)
}

const quietHours = (value) => {
  const normalized = normalizeQuietRanges(value)
  if (normalized.ok) return normalized.ranges
  return Array.isArray(value) ? value.map((item) => String(item)) : []
}

const aliases = (value) => {
  const seen = new Set()
  for (const raw of Array.isArray(value) ? value : []) {
    if (typeof raw !== 'string') continue
    const text = raw.trim()
    if (text !== '') seen.add(text)
  }
  return [...seen].sort()
}

/**
 * Accepts a plugin config-like object or an already-canonical globalBehavior
 * snapshot. Extra keys are ignored; the fixed key order is part of the protocol.
 */
export function canonicalGlobalBehavior(source) {
  const s = source && typeof source === 'object' ? source : {}
  const botQq = Number(s.botQq)
  return {
    replyOnlyWhenMentioned: s.replyOnlyWhenMentioned === true,
    quietHoursEnabled: s.quietHoursEnabled === true,
    quietHours: quietHours(s.quietHours),
    quietWeekendExempt: s.quietWeekendExempt === true,
    quoteReplyEnabled: s.quoteReplyEnabled === true,
    allowAllChats: s.allowAllChats === true,
    allowGroups: numberList(s.allowGroups),
    allowUsers: numberList(s.allowUsers),
    allowUsersPrivateOnly: s.allowUsersPrivateOnly === true,
    botQq: Number.isSafeInteger(botQq) && botQq >= 0 ? botQq : 0,
    mentionAliases: aliases(s.mentionAliases),
  }
}

/** Read the effective global fields from a bridge config with the same defaults as the bridge. */
export function globalBehaviorFromConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  return canonicalGlobalBehavior({
    replyOnlyWhenMentioned: Boolean(c.replyOnlyWhenMentioned),
    quietHoursEnabled: Boolean(c.quietHoursEnabled),
    quietHours: c.quietHours,
    quietWeekendExempt: Boolean(c.quietWeekendExempt),
    quoteReplyEnabled: c.quoteReplyEnabled === true,
    allowAllChats: c.allowAllChats === true,
    allowGroups: c.allowGroups,
    allowUsers: c.allowUsers,
    allowUsersPrivateOnly: c.allowUsersPrivateOnly === true,
    botQq: c.botQq,
    mentionAliases: c.mentionAliases,
  })
}

export function hashGlobalBehavior(source) {
  const canonical = canonicalGlobalBehavior(source)
  const digest = createHash(GLOBAL_BEHAVIOR_HASH_ALGORITHM)
    .update(JSON.stringify({ version: GLOBAL_BEHAVIOR_HASH_VERSION, behavior: canonical }))
    .digest('hex')
  return `${GLOBAL_BEHAVIOR_HASH_ALGORITHM}:${digest}`
}
