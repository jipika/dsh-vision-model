/**
 * dsh-vision-model — Client half.
 *
 * 在「设置 → 通用」注册一行「视觉子代理模型」：两个下拉（供应商 / 模型），
 * 选中即写入 Host 并热重载 `subagent_vision`，无需重启应用。
 *
 * 数据来自 Host 的 GET /dsh-vision-model/state：
 *   - providers：llm.listProviders() + listModels() 的真实目录
 *   - effective：`subagent_vision` 当前生效的 agentOptions
 *   - current：用户上次保存的选择
 * 写入走 POST /dsh-vision-model/route。
 *
 * 只列真实存在的路由，不让人手滑写错 id；image 能力的模型在模型名后标「视觉」。
 */
window.__ModuleLoader__.load({
  id: 'dsh-vision-model',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const API = '/dsh-vision-model'
    /** 行内样式集中在这里，避免依赖官方 CSS Module 的哈希类名。 */
    const styles = {
      group: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '16px 0',
        // 不能用 border-bottom：官方 GeneralSection.module.css 有
        // `.section > [data-slot='settings.general.item'] > :last-child { border-bottom:none }`，
        // 插件根元素永远是那个 slot 的唯一子元素，边框会被清掉。用内阴影画线。
        boxShadow: 'inset 0 -0.5px 0 0 var(--dsw-alias-border-l2)',
      },
      titleRow: {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      },
      title: {
        fontSize: '14px',
        fontWeight: 400,
        lineHeight: '22px',
        color: 'var(--dsw-alias-label-primary)',
      },
      hint: {
        fontSize: '12px',
        fontWeight: 400,
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      controls: {
        display: 'flex',
        flexWrap: 'wrap',
        gap: '8px',
        alignItems: 'center',
      },
      select: {
        height: '36px',
        minWidth: '160px',
        padding: '0 12px',
        borderRadius: 'var(--dsw-radius-md)',
        border: 'none',
        background: 'var(--dsw-alias-bg-module-platform)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '14px',
        lineHeight: '22px',
      },
      status: {
        fontSize: '12px',
        fontWeight: 400,
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      error: {
        fontSize: '12px',
        color: 'var(--dsw-alias-state-error, #d33)',
      },
    }

    /**
     * 调 Host 的 JSON 接口。
     * @param {string} path 相对路径（如 /state）
     * @param {object} [init] fetch 选项
     * @returns {Promise<any>}
     */
    async function callHost(path, init) {
      const res = await fetch(`${API}${path}`, {
        headers: { Accept: 'application/json', ...(init?.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...init,
      })
      const text = await res.text()
      let body
      try {
        body = text.length === 0 ? {} : JSON.parse(text)
      } catch {
        throw new Error(`Host 返回了非 JSON 响应（HTTP ${res.status}）`)
      }
      if (!res.ok || body?.ok === false) {
        throw new Error(body?.error ?? `HTTP ${res.status}`)
      }
      return body
    }

    /**
     * 「视觉子代理模型」设置行。
     * @returns {any} React 元素
     */
    function VisionModelRow() {
      const [loading, setLoading] = React.useState(true)
      const [providers, setProviders] = React.useState([])
      const [provider, setProvider] = React.useState('')
      const [model, setModel] = React.useState('')
      // '' 表示「不指定档位」，即 POST 时不带 reasoningEffort（走 provider 默认）。
      const [effort, setEffort] = React.useState('')
      const [effective, setEffective] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [message, setMessage] = React.useState('')
      const [error, setError] = React.useState('')

      /** 拉一次 Host 状态并同步到本地控件。 */
      const reload = React.useCallback(async () => {
        setError('')
        try {
          const body = await callHost('/state')
          const list = Array.isArray(body?.providers) ? body.providers : []
          setProviders(list)
          setEffective(body?.effective ?? null)
          const chosen = body?.current ?? body?.effective ?? null
          if (chosen !== null && typeof chosen.provider === 'string') {
            setProvider(chosen.provider)
            setModel(typeof chosen.model === 'string' ? chosen.model : '')
            setEffort(typeof chosen.reasoningEffort === 'string' ? chosen.reasoningEffort : '')
          } else if (list.length > 0) {
            const first = list[0]
            setProvider(first.provider)
            setModel(first.models?.[0]?.id ?? '')
            setEffort('')
          }
          if (body?.entryAvailable === false) {
            setError(body?.entryError ?? '找不到 subagent_vision 这个委派工具 entry')
          } else {
            // 与主选择器一致：解析不了的 provider 单独报告，避免被当成「这个 provider 没有模型」。
            const broken = Array.isArray(body?.failures) ? body.failures : []
            if (broken.length > 0) {
              setError(`这些供应商无法加载模型清单：${broken.map(item => `${item.provider}（${item.message}）`).join('；')}`)
            }
          }
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => { void reload() }, [reload])

      /** 当前 provider 下的模型选项。 */
      const models = React.useMemo(() => {
        const hit = providers.find(candidate => candidate.provider === provider)
        return Array.isArray(hit?.models) ? hit.models : []
      }, [providers, provider])

      /** 当前选中的模型条目（含 efforts / defaultEffort）。 */
      const currentModel = React.useMemo(
        () => models.find(candidate => candidate.id === model) ?? null,
        [models, model],
      )

      /**
       * 档位选项，规则照抄官方模型选择器
       * （packages/client/ui-model-selection/src/client/ModelSelect.tsx:139-150）：
       *   · 模型不思考（efforts 为空）→ 不给选项，UI 隐藏档位控件
       *   · defaultEffort 缺省 → 首项「provider 默认」对应 effort: ''
       *   · defaultEffort 有值 → 不加「provider 默认」项（默认档已在列表里）
       */
      const effortChoices = React.useMemo(() => {
        const model_ = currentModel
        if (model_ === null || !Array.isArray(model_.efforts) || model_.efforts.length === 0) return []
        const out = []
        if (model_.defaultEffort === null || model_.defaultEffort === undefined) {
          out.push({ id: '', name: '供应商默认' })
        }
        for (const level of model_.efforts) out.push({ id: level.id, name: level.name })
        return out
      }, [currentModel])

      /** 换 provider 时把 model 落到该 provider 的第一个可用模型。 */
      const onProviderChange = (nextProvider) => {
        setProvider(nextProvider)
        const hit = providers.find(candidate => candidate.provider === nextProvider)
        const first = hit?.models?.[0]?.id ?? ''
        setModel(first)
        setEffort('')
        setMessage('')
        setError('')
      }

      /** 换模型时档位回到「默认」，避免把上一个模型的档位带过去。 */
      const onModelChange = (nextModel) => {
        setModel(nextModel)
        setEffort('')
        setMessage('')
        setError('')
      }

      /** 保存并把新路由热重载到 subagent_vision。 */
      const onSave = async () => {
        if (provider.length === 0 || model.length === 0) {
          setError('请先选定供应商和模型')
          return
        }
        setSaving(true)
        setMessage('')
        setError('')
        try {
          // effort 为空串就不带该字段 —— 与官方一致：省略字段即走 provider 默认。
          const payload = { provider, model, ...effort.length === 0 ? {} : { reasoningEffort: effort } }
          const body = await callHost('/route', {
            method: 'POST',
            body: JSON.stringify(payload),
          })
          if (body?.outcome?.applied === true) {
            setMessage(`已生效：${provider} / ${model}${effort.length === 0 ? '' : ` / ${effort}`}`)
            await reload()
          } else {
            setError(`保存成功但热重载失败：${body?.outcome?.detail ?? '未知原因'}`)
          }
        } catch (failure) {
          setError(String(failure?.message ?? failure))
        } finally {
          setSaving(false)
        }
      }

      const effectiveText = effective !== null && typeof effective?.provider === 'string'
        ? `当前生效：${effective.provider} / ${effective.model ?? '?'}`
        : '当前生效：未知（entry 未激活）'

      return h('div', { style: styles.group },
        h('div', { style: styles.titleRow },
          h('div', { style: styles.title }, '视觉子代理模型'),
          h('div', { style: styles.hint }, '控制 subagent_vision 使用的路由'),
        ),
        loading
          ? h('div', { style: styles.hint }, '读取中…')
          : h('div', { style: styles.controls },
            h('select', {
              style: styles.select,
              value: provider,
              disabled: saving,
              'aria-label': '供应商',
              onChange: event => onProviderChange(event.target.value),
            },
              providers.length === 0
                ? h('option', { value: '' }, '（无可用供应商）')
                : providers.map(candidate => h('option', { key: candidate.provider, value: candidate.provider },
                  candidate.providerName === candidate.provider
                    ? candidate.provider
                    : `${candidate.providerName}（${candidate.provider}）`,
                )),
            ),
            h('select', {
              style: styles.select,
              value: model,
              disabled: saving || models.length === 0,
              'aria-label': '模型',
              onChange: event => onModelChange(event.target.value),
            },
              models.length === 0
                ? h('option', { value: '' }, '（该供应商没有可用模型）')
                : models.map(entry => h('option', { key: entry.id, value: entry.id },
                  entry.image ? `${entry.name}（视觉）` : entry.name,
                )),
            ),
            // 只在模型确实声明了档位时出现；不思考的模型不显示这个下拉。
            effortChoices.length === 0 ? null : h('select', {
              style: styles.select,
              value: effort,
              disabled: saving,
              'aria-label': '推理强度',
              onChange: event => { setEffort(event.target.value); setMessage(''); setError('') },
            },
              effortChoices.map(choice => h('option', { key: choice.id || '__default', value: choice.id },
                choice.id === '' ? choice.name : `推理：${choice.name}`,
              )),
            ),
            h('button', {
              type: 'button',
              style: {
                height: '36px',
                padding: '0 16px',
                borderRadius: 'var(--dsw-radius-md)',
                border: 'none',
                cursor: saving ? 'default' : 'pointer',
                background: 'var(--dsw-alias-brand-primary, #4d6bfe)',
                color: '#fff',
                fontSize: '14px',
                lineHeight: '22px',
                opacity: saving ? 0.6 : 1,
              },
              disabled: saving,
              onClick: () => { void onSave() },
            }, saving ? '应用中…' : '应用'),
          ),
        h('div', { style: styles.status }, effectiveText),
        message.length > 0 ? h('div', { style: styles.status }, message) : null,
        error.length > 0 ? h('div', { style: styles.error }, error) : null,
      )
    }

    /**
     * Client 插件入口。
     * @param {any} ctx client 上下文
     */
    function apply(ctx) {
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item',
        id: 'vision-model',
        order: 31,
      }, VisionModelRow))
      // eslint-disable-next-line no-console
      console.log('[dsh-vision-model] client loaded')
    }

    exports.apply = apply
    // 只依赖 slots（其余能力走同源 HTTP），不注入任何可能缺失的服务。
    exports.inject = ['slots']
    return module.exports
  },
})
