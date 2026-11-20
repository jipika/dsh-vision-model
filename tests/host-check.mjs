/**
 * dsh-vision-model 离线自测（不依赖 DSH 宿主）。
 *
 * 覆盖：
 *   1. normalizeRoute 的校验与剔除
 *   2. route.json 的原子写读往返
 *   3. HTTP handler 的 /health、/state、/route、404、OPTIONS
 *   4. applyRoute 在 target entry 缺失 / fiber 缺失时给出明确失败而不是抛错
 *   5. 关键回归：applyRoute 调 fiber.update 时必须带 noSave=true（防止写回 YAML）
 *
 * 跑法：node tests/host-check.mjs
 */
import { createRequire } from 'node:module'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require_ = createRequire(import.meta.url)

let failed = 0
let passed = 0

/** 断言。 */
function ok(condition, label, detail) {
  if (condition) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

/** 起一个临时 http server 托管 handler。 */
async function serve(handler) {
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

/** 发一次 JSON 请求。 */
async function call(base, route, init) {
  const res = await fetch(`${base}${route}`, {
    headers: { Accept: 'application/json', ...(init?.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...init,
  })
  const text = await res.text()
  return { status: res.status, body: text.length === 0 ? {} : JSON.parse(text) }
}

/** 造一个假的 cordis ctx：只实现被测代码用到的那几个口子。 */
function fakeCtx(options) {
  const { entry, providers } = options ?? {}
  const calls = { updateCalls: [] }
  const entries = []
  if (entry !== undefined) {
    entries.push({
      options: { id: 'tool-subagent-vision', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent_vision' } },
      fiber: entry.fiber,
    })
  }
  return {
    calls,
    get(name) {
      if (name === 'loader') return { entries: () => entries }
      if (name === 'llm') {
        return {
          listProviders: () => providers ?? [],
          listModels: async (id) => {
            const hit = (providers ?? []).find(candidate => candidate.id === id)
            if (hit === undefined) throw new Error('unknown provider')
            return hit.models
          },
          // 主选择器会对每只模型解析；解析失败即整 provider 剔除。夹具用 failModels 模拟。
          resolveModelInfo: async (id, modelId) => {
            const hit = (providers ?? []).find(candidate => candidate.id === id)
            if (hit !== undefined && (hit.failModels ?? []).includes(modelId)) {
              throw new Error(`model ${modelId} cannot be resolved`)
            }
            // effortFixtures 形状：{ [modelId]: { efforts: [...], defaultEffort? } }
            const fixture = hit?.effortFixtures?.[modelId]
            return {
              provider: id,
              id: modelId,
              name: modelId,
              ...fixture === undefined ? {} : {
                reasoning: {
                  efforts: fixture.efforts,
                  ...fixture.defaultEffort === undefined ? {} : { defaultEffort: fixture.defaultEffort },
                },
              },
            }
          },
        }
      }
      return undefined
    },
  }
}

// ── 准备隔离的状态目录，避免碰到真实 ~/.dsh/state ──
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vision-model-'))
process.env.DSH_HOME = sandbox

const mod = await import('../lib/index.js')
const { normalizeRoute, createHandler, stateFile, VERSION, TARGET_ENTRY_ID } = mod.__internal

console.log(`\n[dsh-vision-model] 离线自测 v${VERSION}，DSH_HOME=${sandbox}\n`)

// ── 1. normalizeRoute ──
console.log('1. normalizeRoute')
ok(normalizeRoute({ provider: 'a', model: 'b' }).provider === 'a', '接受合法路由')
ok(normalizeRoute({ provider: ' a ', model: ' b ' }).provider === 'a', '去掉首尾空白')
ok(normalizeRoute({ provider: 'a', model: 'b', reasoningEffort: '' }).reasoningEffort === undefined, '空 effort 被剔除')
ok(normalizeRoute({ provider: 'a', model: 'b', reasoningEffort: 'high' }).reasoningEffort === 'high', '保留 effort')
ok(normalizeRoute({ provider: 'a', model: 'b', extra: 1 }).extra === undefined, '丢弃未知字段')
for (const [label, value] of [
  ['缺 provider', { model: 'b' }],
  ['空 provider', { provider: '  ', model: 'b' }],
  ['缺 model', { provider: 'a' }],
  ['空 model', { provider: 'a', model: '' }],
  ['非对象', null],
]) {
  let threw = false
  try { normalizeRoute(value) } catch { threw = true }
  ok(threw, `拒绝${label}`)
}

// ── 2. HTTP handler ──
console.log('\n2. HTTP handler')
const providers = [
  { id: 'dsh-opencode-go', name: 'OpenCode Go', models: [
    { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', inputModalities: ['text', 'image'] },
    { id: 'kimi-k3', name: 'Kimi K3', inputModalities: ['text'] },
  ] },
  { id: 'company', name: '公司中转', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek', inputModalities: ['text', 'image'] }] },
]
const updateCalls = []
const fakeFiber = {
  config: { provider: 'spawn', toolName: 'subagent_vision', agentOptions: { provider: 'old', model: 'old' } },
  update(config, noSave) { updateCalls.push({ config, noSave }) },
  await: async () => {},
}
const ctx = fakeCtx({ entry: { fiber: fakeFiber }, providers })
const server = await serve(createHandler(ctx))

const health = await call(server.url, '/dsh-vision-model/health')
ok(health.status === 200 && health.body.ok === true, '/health 返回 ok')
ok(health.body.target === 'subagent_vision', '/health 带 target')

const state = await call(server.url, '/dsh-vision-model/state')
ok(state.status === 200 && state.body.ok === true, '/state 返回 ok')
ok(state.body.entryId === TARGET_ENTRY_ID, '/state 带 entryId')
ok(state.body.entryAvailable === true, '/state 报告 entry 可用')
// 回归：可用时不得同时给出 entryError（曾出现过两者自相矛盾）
ok(state.body.entryAvailable === true && state.body.entryError === undefined, '可用时不带 entryError')
ok(Array.isArray(state.body.providers) && state.body.providers.length === 2, '/state 列出两个 provider')
ok(state.body.providers[0].models[0].image === true, '视觉模型被标记 image=true（从 inputModalities 读）')
ok(state.body.providers[0].models[1].image === false, '纯文本模型 image=false')
ok(Array.isArray(state.body.failures) && state.body.failures.length === 0, '无失败 provider 时 failures 为空数组')
ok(state.body.effective.provider === 'old', '/state 回传当前生效值')
ok(state.body.current === null, '未保存过时 current 为 null')

const missing = await call(server.url, '/dsh-vision-model/nope')
ok(missing.status === 404 && missing.body.ok === false, '未知路径返回 404')

const saved = await call(server.url, '/dsh-vision-model/route', {
  method: 'POST',
  body: JSON.stringify({ provider: 'dsh-opencode-go', model: 'glm-5.3-flash' }),
})
ok(saved.status === 200 && saved.body.ok === true, 'POST /route 保存成功')
ok(saved.body.route.provider === 'dsh-opencode-go', '回传保存后的 provider')

// 关键回归：必须带 noSave=true，否则会把 agentOptions 写回 YAML
ok(updateCalls.length === 1, 'fiber.update 被调用一次')
ok(updateCalls[0]?.noSave === true, 'fiber.update 带 noSave=true（不写回 YAML）')
ok(updateCalls[0]?.config?.agentOptions?.provider === 'dsh-opencode-go', 'update 注入新 provider')
ok(updateCalls[0]?.config?.agentOptions?.model === 'glm-5.3-flash', 'update 注入新 model')
ok(updateCalls[0]?.config?.toolName === 'subagent_vision', '保留原有 toolName 字段')
ok(updateCalls[0]?.config?.provider === 'spawn', '保留原有 provider 字段')

// 落盘校验
const onDisk = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
ok(onDisk.provider === 'dsh-opencode-go' && onDisk.model === 'glm-5.3-flash', 'route.json 落盘正确')
ok(typeof onDisk.updatedAt === 'string', 'route.json 带 updatedAt')

const state2 = await call(server.url, '/dsh-vision-model/state')
ok(state2.body.current.provider === 'dsh-opencode-go', '再次 /state 读到已保存值')

const badRoute = await call(server.url, '/dsh-vision-model/route', {
  method: 'POST',
  body: JSON.stringify({ provider: '', model: 'x' }),
})
ok(badRoute.status === 400 && badRoute.body.ok === false, '空 provider 被拒 400')

const before = updateCalls.length
const badJson = await call(server.url, '/dsh-vision-model/route', { method: 'POST', body: '{not json' })
ok(badJson.status === 400, '坏 JSON 被拒 400')
ok(updateCalls.length === before, '坏 JSON 不触发 update')

await server.close()

// ── 3. entry / fiber 缺失时的失败路径 ──
console.log('\n3. 失败路径')
const ctxNoEntry = fakeCtx({ providers })
const serverNoEntry = await serve(createHandler(ctxNoEntry))
const noEntryState = await call(serverNoEntry.url, '/dsh-vision-model/state')
ok(noEntryState.body.entryAvailable === false, 'entry 缺失时 entryAvailable=false')
ok(typeof noEntryState.body.entryError === 'string', 'entry 缺失时给出 entryError')
const noEntrySave = await call(serverNoEntry.url, '/dsh-vision-model/route', {
  method: 'POST',
  body: JSON.stringify({ provider: 'dsh-opencode-go', model: 'glm-5.3-flash' }),
})
ok(noEntrySave.status === 500 && noEntrySave.body.ok === false, 'entry 缺失时保存返回 500 而不是假装成功')
await serverNoEntry.close()

const ctxNoFiber = fakeCtx({ entry: { fiber: undefined }, providers })
const serverNoFiber = await serve(createHandler(ctxNoFiber))
const noFiberState = await call(serverNoFiber.url, '/dsh-vision-model/state')
ok(noFiberState.body.entryAvailable === false, 'fiber 缺失时 entryAvailable=false')
await serverNoFiber.close()

// ── 4. OPTIONS 预检 ──
console.log('\n4. CORS 预检')
const serverOpt = await serve(createHandler(fakeCtx({ providers })))
const opt = await fetch(`${serverOpt.url}/dsh-vision-model/state`, { method: 'OPTIONS' })
ok(opt.status === 204, 'OPTIONS 返回 204')
ok(opt.headers.get('access-control-allow-origin') === '*', 'OPTIONS 带 CORS 头')
await serverOpt.close()

// ── 5. 与主模型选择器对齐 ──
console.log('\n5. 与主选择器对齐')
// 官方 buildModelCatalog 的三条语义：解析失败的模型不进清单、失败 provider 落 failures、滤空 provider。
const catalogProviders = [
  { id: 'alpha', name: 'Alpha', models: [
    { id: 'good-vision', name: 'Good Vision', inputModalities: ['text', 'image'] },
    { id: 'unresolvable', name: 'Broken', inputModalities: ['text'] },
  ], failModels: ['unresolvable'] },
  { id: 'beta', name: 'Beta', models: [] },
  { id: 'gamma', name: 'Gamma', models: [{ id: 'plain', name: 'Plain', inputModalities: ['text'] }] },
]
const serverCat = await serve(createHandler(fakeCtx({ entry: { fiber: fakeFiber }, providers: catalogProviders })))
const cat = await call(serverCat.url, '/dsh-vision-model/state')
// 官方语义：provider 级 try/catch 包住「listModels + 逐只 resolveModelInfo」的 Promise.all，
// 所以**一只模型解析失败会让整个 provider 落进 failures**（不是只剔除那一只）。
ok(cat.body.providers.every(group => group.provider !== 'alpha'), '含解析失败模型的 provider 整体不出现')
ok(cat.body.failures.some(item => item.provider === 'alpha'), '该 provider 落进 failures（不静默丢弃）')
ok(cat.body.providers.every(group => group.models.length > 0), '空 provider 被过滤（beta 不出现）')
ok(cat.body.providers.some(group => group.provider === 'gamma'), '纯文本 provider 仍保留（不作为过滤条件）')

// provider 级失败 → 落 failures，而不是静默变成「没有模型」
const brokenProviders = [
  { id: 'delta', name: 'Delta', models: [] },
]
const ctxBroken = fakeCtx({ entry: { fiber: fakeFiber }, providers: brokenProviders })
ctxBroken.get = ((original) => (name) => {
  if (name !== 'llm') return original(name)
  return {
    listProviders: () => brokenProviders,
    listModels: async () => { throw new Error('catalog unavailable') },
    resolveModelInfo: async () => ({}),
  }
})(ctxBroken.get)
const serverBroken = await serve(createHandler(ctxBroken))
const broken = await call(serverBroken.url, '/dsh-vision-model/state')
ok(broken.body.providers.length === 0, 'provider 全失败时 providers 为空')
ok(broken.body.failures.length === 1 && broken.body.failures[0].provider === 'delta', '失败 provider 落进 failures')
ok(broken.body.failures[0].message.includes('catalog unavailable'), 'failures 带原始错误信息')
await serverBroken.close()

// inputModalities 缺失 = 未知，不是否定能力：仍列进清单，只是不标视觉
const unknownProviders = [{ id: 'eps', name: 'Eps', models: [{ id: 'mystery', name: 'Mystery' }] }]
const serverUnknown = await serve(createHandler(fakeCtx({ entry: { fiber: fakeFiber }, providers: unknownProviders })))
const unknown = await call(serverUnknown.url, '/dsh-vision-model/state')
ok(unknown.body.providers.length === 1, '未声明 inputModalities 的模型仍列进清单')
ok(unknown.body.providers[0].models[0].image === false, '未声明时不标视觉（未知 ≠ 有）')
await serverUnknown.close()
await serverCat.close()

// ── 6. 推理强度 ──
console.log('\n6. 推理强度')
const effortProviders = [{
  id: 'pool',
  name: 'Pool',
  models: [
    { id: 'thinking-model', name: 'Thinking', inputModalities: ['text', 'image'] },
    { id: 'plain-noreason', name: 'No Reason', inputModalities: ['text', 'image'] },
  ],
  effortFixtures: {
    'thinking-model': { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
    // 无 reasoning 字段 == 该模型不思考
  },
}]
const effortCalls = []
const effortFiber = {
  config: { provider: 'spawn', toolName: 'subagent_vision', agentOptions: { provider: 'old', model: 'old' } },
  update(config, noSave) { effortCalls.push({ config, noSave }) },
  await: async () => {},
}
const serverEffort = await serve(createHandler(fakeCtx({ entry: { fiber: effortFiber }, providers: effortProviders })))
const effState = await call(serverEffort.url, '/dsh-vision-model/state')
const thinkingModel = effState.body.providers[0].models.find(m => m.id === 'thinking-model')
const plainModel = effState.body.providers[0].models.find(m => m.id === 'plain-noreason')
ok(Array.isArray(thinkingModel.efforts) && thinkingModel.efforts.length === 2, '声明档位的模型返回 efforts')
ok(thinkingModel.efforts[0].id === 'low' && thinkingModel.efforts[0].name === 'Low', 'efforts 保留 id 与显示名')
ok(thinkingModel.defaultEffort === 'high', '返回 defaultEffort')
ok(Array.isArray(plainModel.efforts) && plainModel.efforts.length === 0, '不思考的模型 efforts 为空数组')
ok(plainModel.defaultEffort === null, '不思考的模型 defaultEffort 为 null')

// 带档位保存
await call(serverEffort.url, '/dsh-vision-model/route', {
  method: 'POST',
  body: JSON.stringify({ provider: 'pool', model: 'thinking-model', reasoningEffort: 'low' }),
})
ok(effortCalls.at(-1)?.config?.agentOptions?.reasoningEffort === 'low', '档位写进 agentOptions')
ok(effortCalls.at(-1)?.noSave === true, '带档位保存仍强制 noSave')

// 不带档位保存 → 不应留下上一轮的 reasoningEffort
await call(serverEffort.url, '/dsh-vision-model/route', {
  method: 'POST',
  body: JSON.stringify({ provider: 'pool', model: 'thinking-model' }),
})
ok(effortCalls.at(-1)?.config?.agentOptions?.reasoningEffort === undefined, '省略档位时不残留旧值')
await serverEffort.close()

// ── 清理 ──
fs.rmSync(sandbox, { recursive: true, force: true })

console.log(`\n结果：${passed} 通过 / ${failed} 失败\n`)
process.exit(failed === 0 ? 0 : 1)
