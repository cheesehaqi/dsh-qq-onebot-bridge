/**
 * Stage C unit tests: canonical global hash, real-group aggregation, pure
 * preview, guarded save/clear/restore and recovery status.
 */
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGroupOverrideStore, resolveGroupBehavior } from '../lib/group-overrides.js'
import {
  canonicalGlobalBehavior, hashGlobalBehavior, GLOBAL_BEHAVIOR_HASH_ALGORITHM, GLOBAL_BEHAVIOR_HASH_VERSION,
} from '../lib/global-behavior.js'
import {
  GROUP_SNAPSHOT_FRESH_MS, checkSnapshotGate, createGroupConfigService, groupsConfigView, inspectRuntimeSnapshot,
} from '../control/lib/group-config.mjs'
import { createControlServer } from '../control/lib/server.mjs'
import { createSupervisor } from '../control/lib/supervisor.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log('PASS', name) }
  else { failed++; console.log('FAIL', name, detail) }
}
const baseDir = mkdtempSync(join(tmpdir(), 'qq-stage-c-'))
const dirs = [baseDir]
const temp = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir }
const globalBase = canonicalGlobalBehavior({
  replyOnlyWhenMentioned: true, quietHoursEnabled: false, quietHours: [], quietWeekendExempt: true,
  quoteReplyEnabled: false, allowAllChats: false, allowGroups: [100000001, 100000002],
  allowUsers: [200000001, 200000002], allowUsersPrivateOnly: false, botQq: 3000000001,
  mentionAliases: ['小鲸', '小鲸鱼'],
})
const hashOf = (global = globalBase) => hashGlobalBehavior(global)

function runtimeFor(store, global = globalBase, extra = {}) {
  const now = Date.now()
  const state = store.readState()
  const overrides = state.document?.groups ?? {}
  const ids = new Set([...(global.allowGroups ?? []).map(String), ...Object.keys(overrides)])
  const effective = {}
  for (const id of ids) effective[id] = resolveGroupBehavior(global, state.document, id)
  return {
    updatedAt: now, pid: process.pid, instanceId: 'test-instance', stopped: false,
    botOnline: null, botOnlineAt: 0, features: {}, sessions: [], botAdmin: [], jobs: { broadcast: [] },
    replayHints: { ...global },
    groupConfig: {
      loadedGeneration: state.loadedGeneration, loadedRevision: state.loadedRevision,
      savedGeneration: state.savedGeneration, savedRevision: state.savedRevision,
      loadedAt: now, loadSource: state.source, loadError: state.loadError ?? '', recoveryPending: state.recoveryPending === true,
      globalBehavior: global, globalBehaviorHash: hashGlobalBehavior(global),
      globalBehaviorHashVersion: GLOBAL_BEHAVIOR_HASH_VERSION, globalBehaviorHashAlgorithm: GLOBAL_BEHAVIOR_HASH_ALGORITHM,
      overrides, effective,
    },
    ...extra,
  }
}

// ---------------------------------------------------------------- hash canonicalization
{
  check('哈希算法/版本常量明确', GLOBAL_BEHAVIOR_HASH_ALGORITHM === 'sha256' && GLOBAL_BEHAVIOR_HASH_VERSION === 1)
  const canonical = canonicalGlobalBehavior(globalBase)
  check('规范快照固定键序', Object.keys(canonical).join(',') === 'replyOnlyWhenMentioned,quietHoursEnabled,quietHours,quietWeekendExempt,quoteReplyEnabled,allowAllChats,allowGroups,allowUsers,allowUsersPrivateOnly,botQq,mentionAliases', Object.keys(canonical).join(','))
  const reordered = hashGlobalBehavior({
    ...globalBase, allowGroups: [100000002, 100000001, 100000001], allowUsers: ['200000002', 200000001],
    mentionAliases: [' 小鲸鱼 ', '小鲸', '小鲸'], quietHours: ['9:00-12:00'],
  })
  const simple = hashGlobalBehavior({ ...globalBase, quietHours: ['09:00-12:00'] })
  check('列表顺序/重复/别名空白不影响哈希', reordered === simple, `${reordered} != ${simple}`)
  const keys = ['replyOnlyWhenMentioned', 'quietHoursEnabled', 'quietHours', 'quietWeekendExempt', 'quoteReplyEnabled', 'allowAllChats', 'allowGroups', 'allowUsers', 'allowUsersPrivateOnly', 'botQq', 'mentionAliases']
  const variants = {
    replyOnlyWhenMentioned: false, quietHoursEnabled: true, quietHours: ['22:00-07:00'], quietWeekendExempt: false,
    quoteReplyEnabled: true, allowAllChats: true, allowGroups: [100000001], allowUsers: [200000001],
    allowUsersPrivateOnly: true, botQq: 3000000002, mentionAliases: ['小鲸'],
  }
  check('每个纳入的全局字段变化都会改变哈希', keys.every((key) => hashGlobalBehavior({ ...globalBase, [key]: variants[key] }) !== hashOf()))
  check('哈希带 sha256 前缀且长度为 71', /^sha256:[0-9a-f]{64}$/.test(hashOf()))
}

// ---------------------------------------------------------------- groups view: real group aggregation + snapshot status
{
  const store = createGroupOverrideStore(temp('qq-gc-view-'))
  const a = store.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { quoteReplyEnabled: true } })
  const b = store.saveChange({ groupId: '100000004', generation: a.generation, revision: a.revision, set: { replyOnlyWhenMentioned: false } })
  check('分组测试准备：写入两个群覆盖', a.ok === true && b.ok === true)
  const runtime = runtimeFor(store)
  runtime.sessions = [
    { chatKey: 'g:100000001', sessionId: 's-a1', status: 'idle', lastTurnAt: 1000 },
    { chatKey: 'g:100000001:u:200000001', sessionId: 's-a2', status: 'running', lastTurnAt: 3000 },
    { chatKey: 'g:100000002', sessionId: 's-b', status: 'idle', lastTurnAt: 2000 },
    { chatKey: 'u:200000001', sessionId: 's-p', status: 'idle', lastTurnAt: 9999 },
  ]
  runtime.botAdmin = [{ groupId: '100000003', admin: true, at: Date.now(), stale: false }]
  const view = groupsConfigView(runtime, { now: Date.now(), storeState: store.readState() })
  const ids = view.groups.map((g) => g.groupId).sort()
  check('T19 同群 g: 与 g::u: 只显示一行', ids.join(',') === '100000001,100000002,100000003,100000004' && view.groups.find((g) => g.groupId === '100000001').sessions.length === 2, ids.join(','))
  const ga = view.groups.find((g) => g.groupId === '100000001')
  check('群列表聚合 allowGroups、会话、管理员状态与覆盖文件群', view.groups.some((g) => g.groupId === '100000003') && view.groups.some((g) => g.groupId === '100000004'))
  check('按真实群号聚合后最近回合/状态汇总', ga.lastTurnAt === 3000 && ga.status === '2 个会话' && ga.sessionId === 's-a2')
  check('五项覆盖与来源透传（本群/全局）', ga.override.quoteReplyEnabled === true && ga.sources.quoteReplyEnabled === 'group' && ga.sources.replyOnlyWhenMentioned === 'global' && ga.values.quoteReplyEnabled === true)
  check('全局哈希与加载状态透传', view.globalBehaviorHash === hashOf() && view.snapshot.fresh === true && view.load.key === 'effective')
  check('白名单/准入提示准确', ga.allowlisted === true && ga.admission.known === true && ga.admission.allowed === true && ga.memberRestriction.restricted === true)
  const gc = view.groups.find((g) => g.groupId === '100000003')
  check('仅有管理员状态的群也列出并标出名单拒绝', gc.admission.allowed === false && gc.allowlisted === false)
  // allowAllChats=true + empty allowGroups
  const allRuntime = { ...runtime, replayHints: { ...runtime.replayHints, allowAllChats: true, allowGroups: [], allowUsersPrivateOnly: true } }
  const allView = groupsConfigView(allRuntime, { now: Date.now() })
  const allRow = allView.groups.find((g) => g.groupId === '100000001')
  check('T08 allowAllChats 未列名单显示全局放行，不显示拒绝', allRow.allowlisted === true && allRow.admission.allowed === true && allRow.admission.text.includes('全局放行') && !allRow.admission.text.includes('拒绝'))
  check('allowAllChats 下成员名单不参与准入的提示', allRow.memberRestriction.text.includes('不参与准入'))
  // Missing snapshot/groupConfig must not guess.
  const noGc = groupsConfigView({ updatedAt: Date.now(), replayHints: { allowGroups: [100000001] }, sessions: [{ chatKey: 'g:100000001', sessionId: 's', status: 'idle', lastTurnAt: 1 }] })
  check('缺 groupConfig 不伪装成已生效', noGc.snapshot.fresh === false && noGc.canEdit === false && noGc.load.key === 'snapshot-old' && noGc.groups[0].effective === null)
  const empty = groupsConfigView({}, { now: Date.now() })
  check('空快照显示桥离线且不宣称已允许', empty.snapshot.fresh === false && empty.load.key === 'bridge-offline' && empty.groups.length === 0)
  // botQq warning
  const warnRuntime = { ...runtime, groupConfig: { ...runtime.groupConfig, globalBehavior: { ...globalBase, botQq: 0 }, globalBehaviorHash: hashGlobalBehavior({ ...globalBase, botQq: 0 }) } }
  check('botQq=0 有明确提示', inspectRuntimeSnapshot(warnRuntime, { now: Date.now() }).fresh === true && groupsConfigView(warnRuntime, { now: Date.now() }).warnings.some((w) => w.includes('botQq=0')))
  const awaitingRuntime = { ...runtime, groupConfig: { ...runtime.groupConfig, loadSource: 'memory-after-missing', recoveryPending: true, loadError: '主覆盖文件缺失', loadedGeneration: 'old-generation', loadedRevision: 1 } }
  const awaitingView = groupsConfigView(awaitingRuntime, { now: Date.now(), storeState: store.readState() })
  check('C7 恢复写盘后桥未加载：显示等待加载，停止引导重复恢复', awaitingView.load.key === 'awaiting-load' && awaitingView.load.loadSource === 'memory-after-missing' && awaitingView.recovery.pending === false && awaitingView.recovery.awaitingLoad === true && awaitingView.recovery.healthy === false && awaitingView.canEdit === false)
  const baseRuntime = runtimeFor(store)
  const future = inspectRuntimeSnapshot({ ...baseRuntime, updatedAt: baseRuntime.updatedAt + 3_600_000 }, { now: baseRuntime.updatedAt })
  check('C5 异常未来时间戳被拒绝', future.fresh === false && future.staleReason.includes('未来'))
  const dead = inspectRuntimeSnapshot(baseRuntime, { now: baseRuntime.updatedAt, pidAlive: () => false })
  check('C5 桥进程已退出被识别', dead.fresh === false && dead.pidAlive === false && dead.staleReason.includes('已退出'))
  const stopped = inspectRuntimeSnapshot({ ...baseRuntime, stopped: true }, { now: baseRuntime.updatedAt })
  check('C5 停桥标记使快照失效', stopped.fresh === false && stopped.staleReason.includes('停机'))
  const deadGate = checkSnapshotGate(baseRuntime, { requestHash: hashOf(), now: baseRuntime.updatedAt, pidAlive: () => false })
  check('C5 进程退出时预览/写入 gate 返回 409', deadGate.ok === false && deadGate.status === 409 && deadGate.code === 'snapshot-stale')
  check('控制台区分桥实例/进程/QQ 在线状态', groupsConfigView(baseRuntime, { now: baseRuntime.updatedAt }).bridge.instanceId === 'test-instance' && groupsConfigView(baseRuntime, { now: baseRuntime.updatedAt }).bridge.pid === process.pid && groupsConfigView(baseRuntime, { now: baseRuntime.updatedAt }).bridge.botOnline === null)
}

// ---------------------------------------------------------------- preview / save / conflict
{
  const dir = temp('qq-gc-api-')
  const store = createGroupOverrideStore(dir)
  const auditFile = join(dir, 'qq-actions.log')
  let clock = Date.now()
  let runtime = runtimeFor(store)
  const svc = createGroupConfigService({ store, readRuntime: () => runtime, now: () => clock, freshWindowMs: GROUP_SNAPSHOT_FRESH_MS, auditFile })
  const initial = svc.getGroups()
  check('首次无文件：显示尚无覆盖、允许编辑、base 为空代 rev0', initial.ok && initial.load.key === 'no-overrides' && initial.canEdit === true && initial.base.generation === '' && initial.base.revision === 0)
  const input = { groupId: '100000001', generation: '', revision: 0, globalBehaviorHash: hashOf(), set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } }
  const pv = svc.preview(input)
  check('T03 预览返回值与来源变化', pv.ok === true && pv.previewOnly === true && pv.changed === true && pv.changes.some((c) => c.field === 'replyOnlyWhenMentioned' && c.after.source === 'group' && c.after.value === false) && pv.changes.some((c) => c.field === 'quoteReplyEnabled'))
  check('T22 预览取消：无写盘、无 revision 变化', !existsSync(join(dir, 'qq-group-overrides.json')) && store.readState().savedRevision === null && store.readState().document === null)
  const saved = svc.save(input)
  check('T03 保存后与预览一致', saved.ok === true && saved.changed === true && saved.revision === 1 && saved.changedFields.includes('quoteReplyEnabled') && existsSync(join(dir, 'qq-group-overrides.json')))
  runtime = runtimeFor(store)
  const after = svc.getGroups()
  const row = after.groups.find((g) => g.groupId === '100000001')
  check('保存后刷新 saved/loaded 与 effective', after.savedRevision === 1 && after.loadedRevision === 1 && after.load.key === 'effective' && row.override?.quoteReplyEnabled === true)
  check('审计记录保存成功且包含字段/群号', readFileSync(auditFile, 'utf8').includes('group-override-save') && readFileSync(auditFile, 'utf8').includes('group=100000001'))
  check('审计成功记录含前后来源/值摘要', readFileSync(auditFile, 'utf8').includes('changes=') && readFileSync(auditFile, 'utf8').includes('quoteReplyEnabled{继承全局->本群覆盖=true}'))
  const nextBase = { generation: saved.generation, revision: saved.revision }
  const inputB = { groupId: '100000001', ...nextBase, globalBehaviorHash: hashOf(), set: { quoteReplyEnabled: false } }
  const savedB = svc.save(inputB)
  check('T06 第一窗口保存成功', savedB.ok === true && savedB.revision === 2)
  const mid = svc.getGroups()
  check('保存后桥尚未重载：区分 saved=2 / loaded=1，不宣称已生效', mid.load.key === 'not-loaded' && mid.saved.revision === 2 && mid.loaded.revision === 1)
  const conflict = svc.save(inputB)
  check('T06 同 revision 第二窗口 409 override-revision-conflict', conflict.ok === false && conflict.status === 409 && conflict.code === 'override-revision-conflict' && conflict.current?.revision === 2)
  check('冲突不覆盖文件', JSON.parse(readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8')).revision === 2)
  // T23: global behavior changes after draft; old hash must 409 and not write.
  const newGlobal = { ...globalBase, replyOnlyWhenMentioned: false, quoteReplyEnabled: true }
  runtime = runtimeFor(store, newGlobal)
  const oldHashInput = { groupId: '100000001', generation: savedB.generation, revision: savedB.revision, globalBehaviorHash: hashOf(), set: { quietHoursEnabled: true } }
  const changed = svc.save(oldHashInput)
  check('T23 全局行为变化后旧哈希保存 409 global-behavior-changed', changed.ok === false && changed.status === 409 && changed.code === 'global-behavior-changed' && changed.current?.globalBehaviorHash === hashOf(newGlobal))
  check('T23 失败不写文件', JSON.parse(readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8')).revision === 2)
  const newHashInput = { ...oldHashInput, globalBehaviorHash: hashOf(newGlobal) }
  const pvNew = svc.preview(newHashInput)
  const savedNew = svc.save(newHashInput)
  check('刷新 hash 后重新确认可保存', pvNew.ok === true && savedNew.ok === true && savedNew.revision === 3)
  // snapshot stale / invalid hash gate
  runtime = { ...runtimeFor(store, newGlobal), updatedAt: clock - GROUP_SNAPSHOT_FRESH_MS - 1000 }
  const stale = svc.save({ groupId: '100000001', generation: savedNew.generation, revision: savedNew.revision, globalBehaviorHash: hashOf(newGlobal), set: { quoteReplyEnabled: false } })
  check('快照过期：409 snapshot-stale，不写盘', stale.ok === false && stale.status === 409 && stale.code === 'snapshot-stale' && JSON.parse(readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8')).revision === 3)
  runtime = { ...runtimeFor(store, newGlobal), groupConfig: { ...runtimeFor(store, newGlobal).groupConfig, globalBehaviorHash: 'sha256:bad' } }
  const badHash = svc.save({ groupId: '100000001', generation: savedNew.generation, revision: savedNew.revision, globalBehaviorHash: hashOf(newGlobal), set: { quoteReplyEnabled: false } })
  check('快照全局哈希不一致：拒绝保存', badHash.ok === false && badHash.status === 409 && badHash.code === 'snapshot-stale')
  runtime = runtimeFor(store, newGlobal)
  // clear single field then whole group; no-op keeps revision
  const cur = store.readState().document
  const clearedField = svc.clear({ groupId: '100000001', generation: cur.generation, revision: cur.revision, globalBehaviorHash: hashOf(newGlobal), fields: ['quoteReplyEnabled'] })
  check('清除单项只移除该字段并保留其它覆盖', clearedField.ok === true && clearedField.changed === true && JSON.parse(readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8')).groups['100000001'].quoteReplyEnabled === undefined && JSON.parse(readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8')).groups['100000001'].replyOnlyWhenMentioned === false)
  const cur2 = store.readState().document
  const whole = svc.clear({ groupId: '100000001', generation: cur2.generation, revision: cur2.revision, globalBehaviorHash: hashOf(newGlobal), clearGroup: true })
  check('清除整群删除群对象并递增 revision', whole.ok === true && whole.revision === cur2.revision + 1 && !Object.hasOwn(JSON.parse(readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8')).groups, '100000001'))
  const repeat = svc.clear({ groupId: '100000001', generation: whole.generation, revision: whole.revision, globalBehaviorHash: hashOf(newGlobal), clearGroup: true })
  check('T04 重复清除无变化不递增 revision', repeat.ok === true && repeat.changed === false && repeat.revision === whole.revision)
  check('失败路径也记审计', readFileSync(auditFile, 'utf8').includes('FAILED') && readFileSync(auditFile, 'utf8').includes('snapshot-stale'))
}

// ---------------------------------------------------------------- restore / recovery
{
  const dir = temp('qq-gc-recover-')
  const store = createGroupOverrideStore(dir)
  let clock = Date.now()
  let runtime = runtimeFor(store)
  const svc = createGroupConfigService({ store, readRuntime: () => runtime, now: () => clock, auditFile: join(dir, 'audit.log') })
  const one = svc.save({ groupId: '100000001', generation: '', revision: 0, globalBehaviorHash: hashOf(), set: { quoteReplyEnabled: true } })
  const two = svc.save({ groupId: '100000001', generation: one.generation, revision: one.revision, globalBehaviorHash: hashOf(), set: { replyOnlyWhenMentioned: false } })
  check('恢复准备：两次保存产生备份', one.ok && two.ok && existsSync(join(dir, 'qq-group-overrides.json.bak')))
  const oldGen = two.generation
  const healthyRestore = svc.restore({ generation: oldGen, revision: two.revision, source: 'backup', globalBehaviorHash: hashOf() })
  check('健康主文件正式恢复：换代、新代 revision=1、来源备份', healthyRestore.ok === true && healthyRestore.generation !== oldGen && healthyRestore.revision === 1 && healthyRestore.restoredFrom === 'backup')
  const oldCred = svc.save({ groupId: '100000001', generation: oldGen, revision: 2, globalBehaviorHash: hashOf(), set: { quoteReplyEnabled: false } })
  check('恢复后旧 generation/revision 凭据 409', oldCred.ok === false && oldCred.status === 409 && oldCred.code === 'override-revision-conflict')
  check('恢复写审计', readFileSync(join(dir, 'audit.log'), 'utf8').includes('group-override-restore'))
  // Make main missing with valid backup, then use two-step confirmation.
  const backupValid = existsSync(join(dir, 'qq-group-overrides.json.bak'))
  if (backupValid) rmSync(join(dir, 'qq-group-overrides.json'))
  runtime = runtimeFor(store)
  const view = svc.getGroups()
  check('主文件缺失+备份：显示恢复待处理与备份可用，禁止普通编辑', backupValid && view.load.key === 'recovery-pending' && view.recovery.pending === true && view.recovery.backupAvailable === true && view.canEdit === false)
  const challenged = svc.restore({ globalBehaviorHash: hashOf(), source: 'backup' })
  check('不可读主文件先发放一次性确认（无 confirm）', challenged.ok === false && challenged.status === 409 && challenged.code === 'recovery-confirmation-required' && typeof challenged.confirmationId === 'string' && existsSync(join(dir, 'qq-group-overrides.json')) === false)
  const restored = svc.restore({ globalBehaviorHash: hashOf(), source: 'backup', confirmationId: challenged.confirmationId })
  check('凭一次性确认正式恢复成功（来源备份，新代）', restored.ok === true && restored.restoredFrom === 'backup' && restored.revision === 1 && restored.generation !== challenged.current?.generation && existsSync(join(dir, 'qq-group-overrides.json')))
  const oldConfirm = svc.restore({ globalBehaviorHash: hashOf(), source: 'backup', confirmationId: challenged.confirmationId })
  check('恢复成功后旧确认不能再生效', oldConfirm.ok === false && oldConfirm.status === 409)
  // Corrupt main with valid backup + confirm:true auto path.
  if (existsSync(join(dir, 'qq-group-overrides.json.bak'))) {
    writeFileSync(join(dir, 'qq-group-overrides.json'), '{ broken', 'utf8')
    runtime = runtimeFor(store)
    const corruptView = svc.getGroups()
    check('主文件损坏+合法备份：保留恢复提示，不自动覆盖', corruptView.load.key === 'recovery-pending' && corruptView.canEdit === false && readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8') === '{ broken')
    const challenged2 = svc.restore({ globalBehaviorHash: hashOf(), source: 'backup' })
    const auto = svc.restore({ globalBehaviorHash: hashOf(), source: 'backup', confirmationId: challenged2.confirmationId })
    check('两步票据界面恢复：正式恢复且保留损坏原件到回收站', challenged2.ok === false && challenged2.status === 409 && challenged2.confirmationId && auto.ok === true && auto.quarantined !== '' && existsSync(auto.quarantined) && readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8').includes('version'))
  }
  // lock busy -> 423
  const lockFile = join(dir, 'qq-group-overrides.lock')
  const st = store.readState()
  writeFileSync(lockFile, '999999:held-by-test', 'utf8')
  runtime = runtimeFor(store)
  const locked = svc.save({ groupId: '100000001', generation: st.document.generation, revision: st.document.revision, globalBehaviorHash: hashOf(), set: { quoteReplyEnabled: false } })
  check('遗留锁：普通保存 423 lock-busy，不自动删锁', locked.ok === false && locked.status === 423 && locked.code === 'lock-busy' && existsSync(lockFile))
  rmSync(lockFile)
}

{
  // Corrupt main with no usable backup: recovery from empty, never overwrite the bad source silently.
  const dir = temp('qq-gc-corrupt-')
  writeFileSync(join(dir, 'qq-group-overrides.json'), '{ broken', 'utf8')
  const store = createGroupOverrideStore(dir)
  let clock = Date.now()
  let runtime = runtimeFor(store)
  const svc = createGroupConfigService({ store, readRuntime: () => runtime, now: () => clock })
  const view = svc.getGroups()
  check('T21 损坏且无备份：显示恢复待处理、无备份、禁止普通编辑', view.load.key === 'recovery-pending' && view.recovery.backupAvailable === false && view.canEdit === false)
  const badSource = svc.restore({ globalBehaviorHash: hashOf(), source: 'backup' })
  check('T21 无合法备份时恢复 backup 返回 409 backup-invalid', badSource.ok === false && badSource.status === 409 && /backup-invalid/.test(badSource.code ?? ''))
  const confirmOnly = svc.restore({ globalBehaviorHash: hashOf(), source: 'empty', confirm: true })
  check('C2 仅 confirm:true 的单步恢复被拒绝且不自动代签', confirmOnly.ok === false && confirmOnly.status === 409 && confirmOnly.code === 'recovery-confirmation-required' && !confirmOnly.confirmationId && readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8') === '{ broken')
  runtime = { ...runtimeFor(store), updatedAt: clock - GROUP_SNAPSHOT_FRESH_MS - 1 }
  const staleRestore = svc.restore({ globalBehaviorHash: hashOf(), source: 'empty', confirm: true })
  check('恢复也要求新鲜快照（否则 409 snapshot-stale）', staleRestore.ok === false && staleRestore.status === 409 && staleRestore.code === 'snapshot-stale')
  runtime = runtimeFor(store)
  const corruptTicket = svc.restore({ globalBehaviorHash: hashOf(), source: 'empty' })
  const recovered = svc.restore({ globalBehaviorHash: hashOf(), source: 'empty', confirmationId: corruptTicket.confirmationId })
  check('T21 损坏无备份显式恢复：两步票据、隔离原件、换代、新代 revision=1', corruptTicket.ok === false && corruptTicket.confirmationId && recovered.ok === true && recovered.restoredFrom === 'empty' && recovered.revision === 1 && recovered.quarantined && existsSync(recovered.quarantined) && readFileSync(join(dir, 'qq-group-overrides.json'), 'utf8').includes('version'))
}

// ---------------------------------------------------------------- HTTP status mapping for new routes
{
  const dir = temp('qq-gc-supervisor-')
  const store = createGroupOverrideStore(dir)
  const saved = store.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { quoteReplyEnabled: true } })
  const runtimeFile = join(dir, 'qq-runtime.json')
  const runtime = runtimeFor(store)
  runtime.replay = runtime.replayHints
  runtime.botAdmin = [{ groupId: '100000001', admin: true, at: Date.now(), stale: false }]
  writeFileSync(runtimeFile, JSON.stringify(runtime), 'utf8')
  const sup = createSupervisor({
    cwd: dir, ports: { control: 8799, onebot: 6700 },
    logs: { runtime: runtimeFile, audit: join(dir, 'audit.log'), trace: '' },
  }, { logger: { info() {}, warn() {}, error() {} } })
  const rt = sup.runtime()
  check('supervisor.runtime 透传 groupConfig / botAdmin / replayHints', rt?.groupConfig?.globalBehaviorHash === hashOf() && Array.isArray(rt?.botAdmin) && rt.botAdmin.length === 1 && rt?.replayHints?.quoteReplyEnabled === false)
  const view = sup.groups()
  check('supervisor.groups 通过真实 Store 返回覆盖与 base', view.ok === true && view.base.revision === saved.revision && view.base.generation === saved.generation && view.groups.some((g) => g.groupId === '100000001' && g.override?.quoteReplyEnabled === true))
  check('supervisor 暴露预览/保存/清除/恢复 API', ['groupsPreview', 'groupsSave', 'groupsClear', 'groupsRestore'].every((name) => typeof sup[name] === 'function'))
}

// ---------------------------------------------------------------- HTTP status mapping for new routes
{
  const fake = {
    groupsPreview: async () => ({ ok: false, status: 409, code: 'global-behavior-changed', reason: 'changed', current: { revision: 2 } }),
    groupsSave: async () => ({ ok: false, status: 423, code: 'lock-busy', reason: 'busy' }),
    groupsClear: async () => ({ ok: false, status: 400, code: 'invalid-change', reason: 'bad' }),
    groupsRestore: async () => ({ ok: true, revision: 1 }),
  }
  const token = 'stage-c-test-token'
  const server = createControlServer({ config: { ports: { control: 8799 } }, token, api: fake, ui: readFileSync(new URL('../control/ui.html', import.meta.url), 'utf8'), logger: { info() {}, warn() {}, error() {} } })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const request = async (path, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}${path.includes('?') ? '&' : '?'}token=${token}`, {
      ...options, headers: { 'content-type': 'application/json', 'x-control-token': token },
    })
    return { status: response.status, body: await response.json() }
  }
  const pv = await request('/api/groups/preview', { method: 'POST', body: '{}' })
  check('POST /api/groups/preview 保留服务端 409 状态码', pv.status === 409 && pv.body.ok === false && pv.body.code === 'global-behavior-changed' && pv.body.current?.revision === 2)
  const save = await request('/api/groups/override', { method: 'POST', body: '{}' })
  check('POST /api/groups/override 保留 423 状态码', save.status === 423 && save.body.code === 'lock-busy')
  const clear = await request('/api/groups/override/clear', { method: 'POST', body: '{}' })
  check('POST /api/groups/override/clear 保留 400 状态码', clear.status === 400 && clear.body.code === 'invalid-change')
  const restore = await request('/api/groups/restore', { method: 'POST', body: '{}' })
  check('POST /api/groups/restore 成功返回 200', restore.status === 200 && restore.body.ok === true)
  const ui = await (await fetch(`http://127.0.0.1:${port}/?token=${token}`)).text()
  check('群配置页含预览/保存/清除/恢复入口', ui.includes('previewGroup(') && ui.includes('saveGroupOverrides(') && ui.includes('clearGroupOverride(') && ui.includes('restoreGroupConfig(') && ui.includes('group-field'))
  await new Promise((resolve) => server.close(resolve))
}

for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
