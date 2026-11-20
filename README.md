# dsh-vision-model

在**设置 → 通用**里加一行「视觉子代理模型」：两个下拉（供应商 / 模型），选定后 `subagent_vision`（固定视觉子代理）立刻换到该路由，**不用改 YAML、不用重启应用**。

## 为什么需要它

`subagent_vision` 的路由写在 `cordis.patch.yml` 的 `agentOptions` 里，改一次要动配置文件；这个插件把它变成设置页里的一次点选。

## 怎么用

1. 设置 → **通用** → 找到「视觉子代理模型」（在「外观」「字体」等行之后）；
2. 左下拉选**供应商**，右下拉选**模型**（带「视觉」标记的是声明了 image 输入的模型）；
3. 点**应用** → 出现「已生效：provider / model」即成功。

行下方常驻一行「当前生效：…」，显示 `subagent_vision` 此刻真正在用的路由，方便核对。

## 实现要点（出问题时看这里）

- **改的是哪条 entry**：按 profile patch 里的 entry id `tool-subagent-vision` 定位，不是按工具名猜。
- **为什么能即时生效**：走 Cordis 官方 `fiber.update(config, noSave)` —— 校验配置 → 触发 `internal/update` → 只重启这一个插件。等价于热重载单个 entry。
- **为什么不写回 YAML**：`noSave=true`。否则 loader 的 `internal/update` 钩子会把覆盖后的 `agentOptions` 持久化进 profile patch，导致 YAML 被用户覆盖层永久压住、卸载本插件后官方 entry 仍停在最后一次的值。
- **为什么不走官方 settings 写通道**：`settings` 只暴露带 `.volatile()` 的字段，而 `tool-subagent` 的 Config 一个 volatile 字段都没有 —— `volatileForm()` 递归后返回 `undefined`，该 entry 根本不出现在 settings 描述里。
- **重启后为什么还是上次选的**：用户选择存 `~/.dsh/state/dsh-vision-model/route.json`。因为 `fiber.update` 带 `noSave` 不落盘，插件启动时会等目标 fiber 激活后把选择**回写**一次。语义是：YAML 是初值（没选过时生效），state 是用户选择（选过就优先）。
- **基底用 `fiber.config`**：`fiber.update` 是**整体替换**语义，所以拿 resolveConfig 之后的生效配置做基底再覆盖 `agentOptions`，其余字段（`provider` / `toolName` / `maxDepth` …）原样保留。

## 自测（不需要 DSH）

```bash
node tests/host-check.mjs
```

覆盖：路由校验与剔除、`route.json` 原子写读、HTTP 五个端点（含 404 / 400 / OPTIONS）、
**`fiber.update` 必须带 `noSave=true`** 这条关键回归、entry/fiber 缺失时的失败路径（不假装成功）。

## 生效与回滚

- Host 代码（`lib/index.js`）改动**需要重启应用**；Client 改动（`lib/client.js`）也要重启（宿主启动时读 client bundle 快照）。
- 回滚：删掉 profile `cordis.patch.yml` 里的 `dsh-vision-model` insert 块 + `package.json` 依赖行 + 重启应用。
  本插件不写任何官方文件，也不改 YAML；删掉后再把 `tool-subagent-vision` 的 `agentOptions` 改回你想要的路由即可。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dsh-vision-model/health` | 探活 |
| GET | `/dsh-vision-model/state` | 当前生效值 + 用户选择 + provider/model 目录 + entry 可用性 |
| POST | `/dsh-vision-model/route` | `{provider, model, reasoningEffort?}` → 保存并热重载 |
