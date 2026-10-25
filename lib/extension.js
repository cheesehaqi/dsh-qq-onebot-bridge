/**
 * 扩展接缝（v0.6.9）：给同宿主里的其它插件留的两个**只读/受控**入口。
 *
 * 背景（issue #4）：有人希望"加工具、在消息发出前审计、把已有能力换个方式暴露"时
 * 不用改本插件源码。评估后只做两条**不碰热路径、不新增旁路**的：
 *
 *   ① 实例出口 `qqBridge`：sendText / sendImage / sendFile / sendVoice（**内部走原有护栏**：
 *      `#replyTo` 的出站限流与注入抑制、`#sendImageTo` 的路径解析与压缩、`#sendFileTo` 的 ActionGate），
 *      外加只读快照 sessions() / agents() / config()。
 *   ② 只读事件 `qqbridge:inbound` / `qqbridge:outbound`：**只能观察，不能改写、不能拦截**。
 *
 * 明确**不做**（评估结论见 CHANGELOG）：工具 provider 链（提示段是每消息成本，且工具名/过滤规则
 * 一旦公开就是契约）、出站改写/拦截（等于给第三方开"替机器人说话"与"静默吞消息"的旁路）。
 *
 * ⚠️ 这里的 `attachExtensionService` 是**尽力而为**：本仓库此前只用过 `ctx.get`，
 * 没有注册服务的先例，所以三种机制挨个试（`ctx.set` → `ctx.provide` + 赋值 → 模块级注册表），
 * 全都失败也不算致命——`ctx.on('qqbridge:inbound')` 那条路与模块级 `getExtensionApi()` 仍然可用。
 */
export const EXTENSION_SERVICE = 'qqBridge'
export const EXTENSION_VERSION = 1
export const EXTENSION_EVENTS = Object.freeze({
  inbound: 'qqbridge:inbound',
  outbound: 'qqbridge:outbound',
})

/** 配置快照里必须抹掉的键（密钥类一律不出口）。 */
const SECRET_KEY = /(token|api[-_]?key|secret|password|passwd|cookie|credential)/i

/**
 * 给第三方看的配置快照：**浅拷贝 + 抹掉密钥类键**。
 * 不做深拷贝（配置里没有嵌套对象），但数组要复制一份，避免调用方 push 改到桥。
 */
export function redactConfig(config = {}) {
  const safe = {}
  for (const [key, value] of Object.entries(config ?? {})) {
    if (SECRET_KEY.test(key)) continue
    safe[key] = Array.isArray(value) ? [...value] : value
  }
  return safe
}

/** 模块级注册表：同一个 Node 进程里 `import` 到同一份模块的插件可以拿它当兜底。 */
const registry = { api: null }

export function publishExtensionApi(api) {
  registry.api = api
  return api
}

export function getExtensionApi() {
  return registry.api
}

/**
 * 把出口挂到宿主 ctx 上，按可用性依次尝试：
 *   1. `ctx.set(name, value)`（cordis 新版）
 *   2. `ctx.provide(name)` + `ctx[name] = value`（cordis 旧版）
 *   3. 只写模块级注册表（其它插件 `getExtensionApi()` 仍能拿到）
 *
 * 返回 `{ ok, via, reason }`；**永不抛**（挂不上只是少一个入口，不能影响 QQ 桥）。
 */
export function attachExtensionService(ctx, api) {
  publishExtensionApi(api)
  const failures = []
  const assign = (name) => {
    try { ctx[name] = api; return true } catch (error) { failures.push(`${name}: ${error?.message ?? error}`); return false }
  }
  if (typeof ctx?.set === 'function') {
    try {
      ctx.set(EXTENSION_SERVICE, api)
      return { ok: true, via: 'ctx.set', reason: '' }
    } catch (error) {
      failures.push(`ctx.set: ${error?.message ?? error}`)
    }
  }
  if (typeof ctx?.provide === 'function') {
    try {
      ctx.provide(EXTENSION_SERVICE)
      return { ok: assign(EXTENSION_SERVICE), via: 'ctx.provide', reason: failures.join('; ') }
    } catch (error) {
      failures.push(`ctx.provide: ${error?.message ?? error}`)
    }
  }
  return {
    ok: false,
    via: 'module-registry',
    reason: failures.length > 0 ? failures.join('; ') : '宿主既没有 ctx.set 也没有 ctx.provide',
  }
}
