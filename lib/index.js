/**
 * dsh-vision-model — Host half.
 *
 * 在「设置 → 通用」提供一行「视觉子代理模型」选择器，控制 `subagent_vision`
 * （固定视觉子代理）实际使用的 provider / model 路由，改完即时生效。
 *
 * ── 为什么用 fiber.update(config, true) ──────────────────────────────────
 * `tool-subagent` 的 `agentOptions` 在每次 execute 时从它闭包里的 config 对象实时
 * 读取，但那个 config 是 loader 在激活期用 Schemastery 解析出的**新对象**，改
 * `entry.options.config` 不会反映到运行时。
 *
 * 官方 settings 写通道（`settings.mutate`）在这里用不了：它只暴露带 `.volatile()`
 * 的字段，而 `tool-subagent` 的 Config 一个 volatile 字段都没有 ——
 * `volatileForm()` 递归后返回 undefined，整个 entry 根本不出现在 settings 描述里。
 *
 * 所以走 Cordis 官方 `fiber.update(config, noSave)`：校验 → internal/update 瀑布 →
 * 重启该插件。**必须传 noSave=true**，否则 loader 的 internal/update 钩子会把
 * 覆盖后的 agentOptions 写回 profile patch，导致 YAML 被用户覆盖层永久压住、
 * 卸载本插件后官方 entry 仍停留在最后一次的路由值。
 *
 * ── 持久化 ────────────────────────────────────────────────────────────
 * 用户选择存 `~/.dsh/state/dsh-vision-model/route.json`。因为 fiber.update 带
 * noSave 不落盘，重启后 entry 会回到 YAML 初值，所以启动时把用户选择**回写**一次。
 * 语义：YAML 是初值（没选过时生效），state 是用户选择（选过就优先）。
 *
 * 回滚：删掉 profile patch 里 `dsh-vision-model` 的 insert 块 + package.json 依赖行，
 * 重启应用。本插件不改任何官方文件，也不写 YAML。
 */

const ROUTE = '/dsh-vision-model'
const STATE_DIR = 'dsh-vision-model'
const STATE_FILE = 'route.json'
/** 目标委派工具 entry 的 id（与本机 profile patch 一致）。 */
const TARGET_ENTRY_ID = 'tool-subagent-vision'
/** 目标工具名，用于自检与对外展示。 */
const TARGET_TOOL_NAME = 'subagent_vision'
const VERSION = '0.1.0'

const fs = process.getBuiltinModule('node:fs')
const path = process.getBuiltinModule('node:path')
const os = process.getBuiltinModule('node:os')

/** dsh 状态根目录：优先 DSH_HOME，否则 ~/.dsh。 */
function stateRoot() {
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.length > 0) return home
  return path.join(os.homedir(), '.dsh')
}

/** 路由状态文件绝对路径。 */
function stateFile() {
  return path.join(stateRoot(), 'state', STATE_DIR, STATE_FILE)
}

/**
 * 校验并规范化一条路由。
 * @param {unknown} candidate 候选路由
 * @returns {{ provider: string, model: string, reasoningEffort?: string }}
 */
function normalizeRoute(candidate) {
  if (candidate === null || typeof candidate !== 'object') {
    throw new Error('route must be an object with provider and model')
  }
  const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : ''
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : ''
  if (provider.length === 0) throw new Error('route.provider must be a non-empty string')
  if (model.length === 0) throw new Error('route.model must be a non-empty string')
  const effort = typeof candidate.reasoningEffort === 'string' ? candidate.reasoningEffort.trim() : ''
  return {
    provider,
    model,
    ...effort.length === 0 ? {} : { reasoningEffort: effort },
  }
}

/**
 * 读取持久化的路由选择。
 * @returns {{ provider: string, model: string, reasoningEffort?: string, updatedAt?: string } | undefined}
 */
function loadRoute() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    if (typeof parsed?.provider !== 'string' || typeof parsed?.model !== 'string') return undefined
    return { ...normalizeRoute(parsed), ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}) }
  } catch {
    return undefined
  }
}

/**
 * 原子写入路由选择（先写临时文件再 rename，避免半截文件）。
 * @param {unknown} candidate 待保存的路由
 * @returns {{ provider: string, model: string, reasoningEffort?: string, updatedAt: string }}
 */
function saveRoute(candidate) {
  const route = normalizeRoute(candidate)
  const record = { ...route, updatedAt: new Date().toISOString() }
  const file = stateFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
  return record
}

/**
 * 在 loader 里按 entry id 找到目标委派工具 entry，并校验它确实是 tool-subagent。
 * @param {any} ctx cordis 上下文
 * @returns {{ entry?: any, error?: string }}
 */
function findTargetEntry(ctx) {
  const loader = ctx.get?.('loader')
  if (loader === undefined || typeof loader.entries !== 'function') {
    return { error: 'loader service is unavailable' }
  }
  for (const entry of loader.entries()) {
    if (entry?.options?.id !== TARGET_ENTRY_ID) continue
    const pluginName = entry?.options?.name
    if (typeof pluginName === 'string' && !pluginName.includes('tool-subagent')) {
      return { error: `entry "${TARGET_ENTRY_ID}" is not a tool-subagent (name=${pluginName})` }
    }
    return { entry }
  }
  return { error: `entry "${TARGET_ENTRY_ID}" not found in the loader` }
}

/**
 * 列出当前已注册的 provider 及其模型，供设置页下拉使用。
 *
 * 与主模型选择器对齐（`session-controller/src/catalog.ts` 的 `buildModelCatalog` 原文）：
 * 先 `listProviders()`，再逐个 `listModels()`，并用 `Promise.all` 对每只模型
 * `resolveModelInfo()` —— 解析失败的模型不进清单；provider 级失败落进 `failures`；
 * 最后滤掉空 provider。三个 provider / 每 provider 内多个模型的并发形态与官方一致。
 *
 * 视觉标记从 `LlmModelInfo.inputModalities` 读（字段名就是它；写成 `model.input`
 * 会让所有模型恒判 false）。注意该字段**缺失 = 未知，不是否定能力**，所以标记为
 * `image: false` 只表示「没有明确声明」，不作为过滤条件 —— 清单本身跟选择器同集。
 *
 * @param {any} ctx cordis 上下文
 * @returns {Promise<{ providers: Array<{ provider: string, providerName: string, models: Array<{ id: string, name: string, image: boolean }> }>, failures: Array<{ provider: string, message: string }> }>}
 */
async function listRoutes(ctx) {
  const llm = ctx.get?.('llm')
  if (llm === undefined) return { providers: [], failures: [] }
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  const outcomes = await Promise.all(providers.map(async (provider) => {
    try {
      const listed = await llm.listModels(provider.id)
      const models = await Promise.all((listed ?? []).map(async (model) => {
        // 与选择器同口径：解析不了的那只不进清单。
        const info = await llm.resolveModelInfo(provider.id, model.id)
        const modalities = Array.isArray(model.inputModalities) ? model.inputModalities : []
        // 档位只来自 resolveModelInfo（listModels 不带 reasoning）。
        // 宿主保证 reasoning 存在时 efforts 必然非空（空数组会抛 INVALID_MODEL_REASONING），
        // 所以 efforts 为空 === 该模型不思考，UI 应隐藏档位控件而不是给空列表。
        const efforts = Array.isArray(info?.reasoning?.efforts)
          ? info.reasoning.efforts.map(effort => ({ id: effort.id, name: effort.name }))
          : []
        return {
          id: model.id,
          name: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
          image: modalities.includes('image'),
          efforts,
          // 缺省表示「保留 provider 自己的默认」：调用方不传 effort 时适配器不物化任何值。
          defaultEffort: typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : null,
        }
      }))
      return {
        kind: 'group',
        group: {
          provider: provider.id,
          providerName: typeof provider.name === 'string' && provider.name.length > 0 ? provider.name : provider.id,
          models,
        },
      }
    } catch (error) {
      return { kind: 'failure', failure: { provider: provider.id, message: String(error?.message ?? error) } }
    }
  }))
  return {
    // 与选择器一致：空 provider 不展示。
    providers: outcomes.flatMap(item => (item.kind === 'group' ? [item.group] : []))
      .filter(group => group.models.length > 0),
    failures: outcomes.flatMap(item => (item.kind === 'failure' ? [item.failure] : [])),
  }
}

/**
 * 把一条路由应用到目标 entry：以 fiber.config（resolveConfig 后的生效配置）为基底
 * 覆盖 agentOptions，再用 noSave=true 触发单 entry 热重载。
 * @param {any} ctx cordis 上下文
 * @param {{ provider: string, model: string, reasoningEffort?: string }} route 目标路由
 * @returns {Promise<{ applied: boolean, layer: string, detail?: string }>}
 */
async function applyRoute(ctx, route) {
  const { entry, error } = findTargetEntry(ctx)
  if (entry === undefined) return { applied: false, layer: 'none', detail: error }
  const fiber = entry.fiber
  if (fiber === undefined) {
    return { applied: false, layer: 'none', detail: `entry "${TARGET_ENTRY_ID}" is not active` }
  }
  // 基底用生效配置，避免整体替换时丢字段（fiber.update 是整体替换语义）。
  const base = fiber.config ?? entry.options?.config ?? {}
  const nextConfig = {
    ...base,
    agentOptions: {
      provider: route.provider,
      model: route.model,
      ...route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort },
    },
  }
  try {
    // noSave=true：只在内存里生效，不写回 profile patch。
    fiber.update(nextConfig, true)
    await fiber.await?.()
    return { applied: true, layer: 'fiber.update' }
  } catch (error_) {
    return { applied: false, layer: 'fiber.update', detail: String(error_?.message ?? error_) }
  }
}

/**
 * 响应 JSON + CORS。
 * @param {any} res node http 响应
 * @param {number} status 状态码
 * @param {unknown} body 响应体
 */
function reply(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

/**
 * 读取请求体 JSON（限制 64KB）。
 * @param {any} req node http 请求
 * @returns {Promise<any>}
 */
async function readJson(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > 64 * 1024) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text.length === 0 ? {} : JSON.parse(text)
}

/**
 * 构造路由 handler。
 * @param {any} ctx cordis 上下文
 * @returns {(req: any, res: any) => Promise<void>}
 */
function createHandler(ctx) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = url.pathname.replace(/\/+$/, '') || ROUTE
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '600',
      })
      res.end()
      return
    }
    try {
      if ((method === 'GET' || method === 'HEAD') && (route === ROUTE || route === `${ROUTE}/health`)) {
        reply(res, 200, { ok: true, name: 'dsh-vision-model', version: VERSION, target: TARGET_TOOL_NAME })
        return
      }
      // 一次请求把下拉需要的全部数据给齐：当前选择 + provider/model 目录 + entry 可用性。
      if ((method === 'GET' || method === 'HEAD') && (route === `${ROUTE}/state` || route === `${ROUTE}/routes`)) {
        const { entry, error } = findTargetEntry(ctx)
        // entry 存在但 fiber 未激活（例如目标插件加载失败）同样算不可用，否则前端会以为能改。
        const available = entry !== undefined && entry.fiber !== undefined
        const unavailableReason = available
          ? undefined
          : error ?? `entry "${TARGET_ENTRY_ID}" is not active`
        const catalog = await listRoutes(ctx)
        reply(res, 200, {
          ok: true,
          version: VERSION,
          target: TARGET_TOOL_NAME,
          entryId: TARGET_ENTRY_ID,
          entryAvailable: available,
          ...unavailableReason === undefined ? {} : { entryError: unavailableReason },
          // 当前生效值从 fiber 读，用户选择从 state 读，两者都给前端做对照。
          effective: entry?.fiber?.config?.agentOptions ?? null,
          current: loadRoute() ?? null,
          // providers 与主模型选择器同集（含逐只 resolveModelInfo 的过滤）。
          providers: catalog.providers,
          // 解析失败的 provider 单独报告，避免被误读成「这个 provider 没有模型」。
          failures: catalog.failures,
        })
        return
      }
      if (method === 'POST' && (route === `${ROUTE}/route` || route === `${ROUTE}/set`)) {
        const body = await readJson(req)
        const saved = saveRoute(body?.route ?? body)
        const outcome = await applyRoute(ctx, saved)
        reply(res, outcome.applied ? 200 : 500, { ok: outcome.applied, route: saved, outcome })
        return
      }
      reply(res, 404, { ok: false, error: `unknown route: ${method} ${route}` })
    } catch (error) {
      reply(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }
}

/** 带前缀的日志。 */
function log(message) {
  console.log(`[dsh-vision-model] ${message}`)
}

/**
 * 启动回写：把用户上次的选择重新应用到 entry（因为 fiber.update 带 noSave 不落盘）。
 * 用轮询等待目标 fiber 激活，避免固定延时在慢机器上不够、快机器上白等。
 * @param {any} ctx cordis 上下文
 */
async function reconcileOnBoot(ctx) {
  const saved = loadRoute()
  if (saved === undefined) return
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const { entry } = findTargetEntry(ctx)
    if (entry !== undefined && entry.fiber !== undefined) {
      const outcome = await applyRoute(ctx, saved)
      if (outcome.applied) {
        log(`boot reconcile applied ${saved.provider}/${saved.model}`)
      } else {
        log(`boot reconcile failed: ${outcome.detail ?? 'unknown'}`)
      }
      return
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  log(`boot reconcile gave up: "${TARGET_ENTRY_ID}" never became active within 30s`)
}

export const name = 'dsh-vision-model'
export const inject = []

/**
 * Host 插件入口。
 * @param {any} ctx cordis 上下文
 */
export function apply(ctx) {
  ctx.inject(['webServer'], (wctx) => {
    ctx.effect(
      () => wctx.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: createHandler(ctx),
      }),
      'dsh-vision-model: route',
    )
  })

  ctx.inject(['loader', 'llm'], () => {
    ctx.effect(() => {
      let cancelled = false
      void (async () => {
        if (!cancelled) await reconcileOnBoot(ctx)
      })()
      return () => { cancelled = true }
    }, 'dsh-vision-model: boot reconcile')
  })

  log(`host half mounted; ${ROUTE}/{state,routes,route} · state=${stateFile()}`)
}

/** 供离线自测复用的内部件。 */
export const __internal = {
  ROUTE,
  STATE_FILE,
  VERSION,
  TARGET_ENTRY_ID,
  TARGET_TOOL_NAME,
  normalizeRoute,
  createHandler,
  stateFile,
}
