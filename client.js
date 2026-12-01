// companion-memory 面板（client 半）— 2026-11-07 重写版
//
// 唯一数据来源：Host 的 panelState() 与 PANEL_FIELDS（见 src/panel.js），前端不再做任何猜测。
//   GET  <ROUTE>/state        → { ok, value: state }
//   POST <ROUTE>/patch        { patch }        → { ok, value: { applied, ignored, state } }
//   POST <ROUTE>/action       { op, payload }  → { ok, value: { op, result, state } }
//
// state 形状（后端 panelState() 实际返回，14 键 —— 见 src/panel.js 的 panelState）：
//   version, config{}, fields[], sections{},
//   stats{total,active,byType,skippedLines,noVector,lineCount}, dataDir,
//   series{root,installDir,created,legacyDir,migration}, files{itemsBytes},
//   lastConsolidation{at,reason,before,after,noise,superseded,decayed,merged,expired,compacted,compactError}|null,
//   memories[],
//   retrieval{source,model,dim,vectors{built,total},npu,lastBackfill,lastSwitch,mode,npuAvailable}|null,
//   sync{available,peers[],last}|null, actions[], logTail[]
// 注：此前注释里的 now 与 ocr{enabled,available,python} 后端从不产出；series / sync 此前漏记。
//
// 样式只用 DSH 设计令牌 var(--dsw-*, 兜底)；深色/浅色由令牌自动切换，不写死亮色底。
window.__ModuleLoader__.load({
  id: 'dsh-plugin-companion-memory',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState } = React

    let primitives = null
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch { primitives = null }
    const NativeSwitch = primitives && typeof primitives.Switch === 'function' ? primitives.Switch : null

    const VERSION = '2.1.0'
    const PANEL_ID = 'companion-memory-panel'
    const ROUTE = '/plugins/dsh-plugin-companion-memory/panel'
    const POLL_MS = 5000
    const STYLE_ID = 'companion-memory-panel-style'

    /* ------------------------------------------------------------------ 文案 -- */

    const STR = {
      title: '棱镜',
      subtitle: '分层、取舍与记账',
      back: '返回对话',
      refresh: '刷新',
      save: '保存',
      saving: '保存中…',
      dirty: '未保存',
      restart: '需重启',
      loading: '正在读取…',
      // 修复 3：dirty 期间轮询只冻结配置、运行态照刷，页头要把这件事说出来，
      // 否则用户看到「改了一个配置项之后向量数再也不动」会以为是 bug。
      dirtyPolling: { zh: '有未保存修改，状态仍在刷新', en: 'Unsaved edits — status keeps refreshing' },
      // 修复 5：刷新会丢掉草稿，必须先问一句。
      refreshConfirm: { zh: '有未保存的修改，刷新会丢弃。继续？', en: 'You have unsaved edits; refreshing discards them. Continue?' },
      refreshDirty: { zh: '有未保存修改', en: 'unsaved edits' },
      retry: { zh: '重试', en: 'Retry' },
      // 修复 7/8：协议层的三类失败都要有明确中文，而不是永久「正在读取…」。
      errors: {
        badJson: { zh: '响应不是 JSON', en: 'Response is not JSON' },
        badShape: { zh: '响应结构异常（缺少 ok）', en: 'Unexpected response shape (missing ok)' },
        rejected: { zh: 'Host 拒绝了请求', en: 'Host rejected the request' },
        emptyState: { zh: '服务端返回空状态', en: 'Server returned an empty state' },
        emptyStateKept: { zh: '服务端返回空状态，已保留上一份数据', en: 'Server returned an empty state; kept the previous snapshot' },
        timeout: { zh: '请求超时（30 秒无响应）', en: 'Request timed out (no response in 30s)' },
      },
      tabs: { status: '状态', library: '记忆库', actions: '操作' },
      status: {
        title: '概览',
        active: '活跃记忆',
        total: '总条目',
        vectors: '已建向量',
        source: '嵌入来源',
        modes: '检索模式',
        modesDesc: '点一张卡片切换检索方式，立即生效。',
        modeNpu: 'NPU 增强检索',
        modeLocal: '内置小模型',
        modeLexical: '纯词面',
        modeNpuDesc: '使用 dsh-npu 露出的检索槽位。',
        modeLocalDesc: '插件内置 bge-small-zh-v1.5（CPU/WASM），不占用 NPU。',
        modeLexicalDesc: '倒排索引 + 同义词扩展 + 类型/时间先验，不加载任何模型。',
        modeActive: '当前生效',
        modeAuto: { zh: '自动（有 NPU 就用）', en: 'Auto (use NPU when available)' },
        modeAutoDesc: { zh: '按当前环境自动选择：有 NPU 检索槽位就用 NPU，否则回落内置小模型。', en: 'Picks automatically: the NPU slot when present, otherwise the bundled small model.' },
        modeSwitched: '已切换检索模式',
        tagActive: '当前生效',
        tagOff: '未启用',
        tagFallback: '兜底',
        tagReady: '已就绪',
        tagNotReady: '未就绪',
        retrieval: '检索链路',
        model: '模型',
        dim: '向量维度',
        backfill: '最近补齐',
        switchLog: '上次来源切换',
        npuSlot: 'NPU 槽位',
        runtime: '运行数据',
        byType: '类型分布',
        dataDir: '数据目录',
        seriesRoot: '系列数据根',
        migrated: '已迁入',
        itemsBytes: 'items.jsonl',
        lastConsolidation: '最近一次分层',
        lineCount: '索引行数',
        diagSkipped: '启动时跳过了 {n} 行无法解析的记录，数据文件里可能有坏行；建议先备份 items.jsonl 再「立即分层」。',
        diagNoVector: '{n} 条活跃记忆还没有向量，语义检索会退化成纯词面；到「操作」页点「重建向量索引」可补齐。',
        log: '最近日志',
        logEmpty: '暂无日志',
        // ---- 修复 9：精排 / 摘要 / 画像（后端 panelState.rerank / summary / profile）----
        // 为什么单独成卡：`rerankEnabled: true` 只说明配置开着，答不出「它是不是真的
        // 在工作」。这三组是**运行态**，必须能在页面上被看见。
        runtimeCards: { zh: '精排 / 摘要 / 画像', en: 'Rerank / Summaries / Profile' },
        rerankTitle: { zh: '精排', en: 'Rerank' },
        rerankWorking: { zh: '工作中', en: 'working' },
        rerankDegraded: { zh: '未就绪（降级）', en: 'not ready (degraded)' },
        rerankOff: { zh: '已关闭', en: 'off' },
        rerankLastSkip: { zh: '最近跳过', en: 'last skip' },
        rerankTopN: { zh: 'topN', en: 'topN' },
        rerankBudget: { zh: '窗口', en: 'window' },
        summaryTitle: { zh: '摘要', en: 'Summaries' },
        summaryUnit: { zh: '条', en: 'items' },
        summaryLastFlush: { zh: '最近刷新', en: 'last flush' },
        profileTitle: { zh: '画像', en: 'Profile' },
        profileOff: { zh: '已关闭', en: 'off' },
        profileGenerating: { zh: '生成中', en: 'generating' },
        profileLinesUnit: { zh: '行', en: 'lines' },
        profileItemsUnit: { zh: '条', en: 'items' },
        profileUpdated: { zh: '更新', en: 'updated' },
        never: { zh: '尚未', en: 'never' },
        none: { zh: '—', en: '—' },
        // ---- 修复 9：身份与鉴权（后端 panelState.auth）----
        // 后端专门加了 `authenticates: false` 这条安全声明：这一层**不做身份认证**。
        // 用户看不见它就会误以为「面板有鉴权」，所以必须显式渲染，不能只放进 title。
        authTitle: { zh: '身份与鉴权', en: 'Identity & auth' },
        authMode: { zh: '鉴权模式', en: 'Auth mode' },
        authModeDetail: { zh: '模式说明', en: 'Mode detail' },
        authAuthenticates: { zh: '是否做身份认证', en: 'Authenticates identity' },
        authSessionUsable: { zh: '本会话可用', en: 'Usable in this session' },
        authCredential: { zh: '凭据类型', en: 'Credential' },
        authYes: { zh: '是', en: 'yes' },
        authNo: { zh: '否', en: 'no' },
        authNoIdentity: { zh: '不校验身份', en: 'no identity check' },
        unavailable: { zh: '不可用', en: 'unavailable' },
      },
      library: {
        title: '记忆库',
        desc: '只读浏览 active 记忆；展开一行可看完整内容与事实状态链。',
        allTypes: '全部类型',
        search: '按关键词过滤',
        count: '条',
        empty: '还没有记忆',
        emptyHint: '对话中产生的可记忆内容会自动出现在这里。',
        noMatch: '没有匹配的记忆',
        content: '内容',
        fact: '事实槽位',
        state: '状态链',
        validFrom: '生效',
        validTo: '失效',
        supersededBy: '被取代',
        vector: '向量',
        forget: '遗忘',
        forgetConfirm: '确定遗忘这条记忆？',
      },
      actions: {
        title: '维护',
        desc: '这些操作会直接改动记忆库，执行前请确认。',
        consolidate: '立即分层',
        consolidateHint: '清理闲聊、合并重复、把到期未兑现的承诺标为过期。',
        backfill: '重建向量索引',
        backfillHint: '按当前嵌入来源重算全部记忆向量（切换模型/来源后需要）。',
        reset: '恢复默认配置',
        resetHint: '删除面板覆盖并回到内置默认值，需要重启 DSH。',
        forget: '遗忘单条记忆',
        forgetHint: '在「记忆库」里展开某条记忆后操作。',
        done: '已完成',
        // 修复 1：后端 action 自带 `ok:false` 表示「操作没做成」，默认失败文案兜底。
        failed: { zh: '没有执行成功', en: 'did not succeed' },
        // 修复 10：每个操作自己的「进行中」文案，不能全都写成「保存中…」。
        runningConsolidate: { zh: '整理中…', en: 'Consolidating…' },
        runningBackfill: { zh: '重建中…', en: 'Rebuilding…' },
        runningReset: { zh: '恢复中…', en: 'Resetting…' },
        runningForget: { zh: '遗忘中…', en: 'Forgetting…' },
      },
      config: {
        restartCount: '项需重启',
        noFields: '这一组没有可配置项。',
        // 修复 4：写响应回来时如果还有新的未提交修改，不能静默清 dirty。
        keepDirty: { zh: '服务端已保存上一批，你还有未提交的修改', en: 'Server saved the previous batch; you still have unsubmitted edits' },
      },
      sync: {
        title: '跨设备同步',
        unavailable: '未检测到 dsh-sync（设备同步插件），同步通道不可用。',
        noPeer: '没有已配对且在线设备。',
        peers: '对端',
        online: '在线',
        offline: '离线',
        items: '条',
        last: '最近一次',
        never: '尚未同步',
        now: '立即同步',
        running: '同步中…',
        unchanged: '两端已一致（无需传输）',
        pulled: '拉取',
        pushed: '写入',
        detail: '本次：拉取 {pulled} · 写入 {pushed} · 采纳 {adopted} · 用时 {ms}ms',
        legacyNote: '按 id 差集 + updatedAt 取新，遗忘状态一并传播。',
        // 修复 1：未装 dsh-sync 时后端 syncNow 返回 {ok:false} 且没有 error 文案。
        failed: { zh: '同步没做成（未装 dsh-sync 或对端离线）', en: 'Sync failed (dsh-sync missing or peer offline)' },
      },
      footer: { left: 'dsh-plugin-companion-memory · 面板 v' + VERSION },
    }

    /**
     * 文案取值：既接受普通字符串（历史写法），也接受 { zh, en } 结构（与后端
     * sections / fields 的 label 风格一致）。新增文案都写成双语结构，取值统一走这里，
     * 以后要跟随语言切换只改这一个函数。
     */
    function pickStr(text) {
      if (text === undefined || text === null) return ''
      if (typeof text === 'string') return text
      if (typeof text === 'object') return text.zh || text.en || ''
      return String(text)
    }

    const TYPE_LABELS = {
      profile: '档案', relationship: '关系', episodic: '经历', semantic: '事实',
      affective: '感受', procedural: '习惯', commitment: '承诺',
    }
    const SOURCE_LABELS = { npu: 'NPU 检索槽位', local: '内置小模型', lexical: '纯词面' }
    const ACTION_META = {
      // running：该操作自己的「进行中」文案（修复 10 —— 所有按钮都写「保存中…」是错的）。
      consolidate: { label: STR.actions.consolidate, hint: STR.actions.consolidateHint, tone: 'secondary', running: STR.actions.runningConsolidate },
      backfill: { label: STR.actions.backfill, hint: STR.actions.backfillHint, tone: 'secondary', running: STR.actions.runningBackfill },
      syncNow: { label: STR.sync.now, hint: STR.sync.legacyNote, tone: 'secondary', running: STR.sync.running },
      reset: { label: STR.actions.reset, hint: STR.actions.resetHint, tone: 'danger', running: STR.actions.runningReset },
      forget: { label: STR.library.forget, hint: STR.actions.forgetHint, tone: 'danger', running: STR.actions.runningForget },
    }

    /* ------------------------------------------------------------------- CSS -- */

    const CSS = [
      // 页面骨架：单一 880px 版心，由 align-items:center 居中（不要用 margin auto，会被子块 margin 覆盖）
      '.cmp-page{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;height:100%;max-height:100dvh;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:20px 28px 40px;background:transparent;color:var(--dsw-alias-label-primary,#0f1115);font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif);font-size:13px;line-height:20px;-webkit-font-smoothing:antialiased;overflow-wrap:anywhere}',
      '.cmp-page *,.cmp-page *::before,.cmp-page *::after{box-sizing:border-box}',
      '.cmp-page>*{flex:none;width:100%;max-width:880px;min-width:0}',
      '.cmp-back{display:block;text-align:left;appearance:none;margin:0 0 6px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font:inherit;font-size:12px;line-height:18px;cursor:pointer}',
      '.cmp-back:hover{color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-back:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);outline-offset:2px;border-radius:var(--dsw-radius-xs,4px)}',

      // 页头
      '.cmp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding-bottom:14px}',
      '.cmp-head-main{display:flex;align-items:center;gap:10px;min-width:0}',
      '.cmp-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,#f5f6f7);color:var(--dsw-alias-label-secondary,#61666b)}',
      '.cmp-title{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-sub{margin:1px 0 0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#81858c)}',

      // 页签
      '.cmp-tabs{display:flex;align-items:stretch;gap:20px;margin:0 0 16px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));overflow-x:auto;scrollbar-width:none}',
      '.cmp-tabs::-webkit-scrollbar{display:none}',
      '.cmp-tab{appearance:none;flex:none;margin:0 0 -0.5px;padding:0 0 9px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font:inherit;font-size:13px;line-height:20px;cursor:pointer;transition:color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}',
      '.cmp-tab:hover{color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary,#0f1115);font-weight:500;border-bottom-color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);outline-offset:2px;border-radius:var(--dsw-radius-xs,4px)}',
      '.cmp-body{display:block;min-height:0}',

      // 卡片 / 区块
      '.cmp-card{margin:0 0 14px;border:.5px solid var(--dsw-alias-settings-card-stroke,rgba(0,0,0,.16));border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-settings-card-fill,#fff);overflow:hidden}',
      '.cmp-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px 0;font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-card-body{padding:10px 16px 14px;color:var(--dsw-alias-label-secondary,#61666b);font-size:12px;line-height:19px}',
      '.cmp-sect-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin:0 0 12px}',
      '.cmp-sect-title{margin:0;font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-sect-desc{margin:2px 0 0;font-size:12px;line-height:19px;color:var(--dsw-alias-label-tertiary,#81858c);max-width:76ch}',

      // 统计卡
      '.cmp-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(126px,1fr));gap:10px;margin:0 0 14px}',
      '.cmp-stat{display:flex;flex-direction:column;gap:2px;padding:11px 13px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04))}',
      '.cmp-stat-value{display:block;font-size:17px;line-height:25px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-stat-label{display:block;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,#81858c)}',
      '.cmp-stat-hint{display:block;margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption,#adb2b8)}',
      // 健康度告警：只在异常时出现，可堆叠多行（沿用 .cmp-note 的告警态）
      '.cmp-diag{display:flex;flex-direction:column;gap:8px;margin:0 0 14px}',
      '.cmp-diag>.cmp-note{margin:0}',

      // 键值表
      '.cmp-kv{display:grid;grid-template-columns:132px minmax(0,1fr);gap:6px 14px;margin:0}',
      '.cmp-kv dt{margin:0;color:var(--dsw-alias-label-tertiary,#81858c)}',
      '.cmp-kv dd{margin:0;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-mono{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11.5px}',

      // 降级链
      '.cmp-mode{display:flex;flex-direction:column;gap:8px;margin-top:10px}',
      '.cmp-mode-card{display:flex;align-items:center;gap:10px;width:100%;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.cmp-mode-card:hover{border-color:var(--dsw-alias-border-l3,rgba(0,0,0,.2))}',
      '.cmp-mode-card[data-state="active"]{border-color:var(--dsw-alias-state-success-border,rgba(47,191,113,.4));background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#2fbf71) 8%, transparent)}',
      '.cmp-mode-card:disabled{cursor:default;opacity:.7}',
      '.cmp-mode-radio{flex:none;width:14px;height:14px;border-radius:50%;border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.25))}',
      '.cmp-mode-card[data-state="active"] .cmp-mode-radio{border-color:var(--dsw-alias-state-success-primary,#2fbf71);background:var(--dsw-alias-state-success-primary,#2fbf71);box-shadow:inset 0 0 0 3px var(--dsw-alias-bg-base,#fff)}',
      '.cmp-mode-main{min-width:0;flex:1}',
      '.cmp-mode-title{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-mode-desc{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#81858c);overflow-wrap:anywhere}',

      // 标签 / 状态点
      '.cmp-tag{display:inline-flex;align-items:center;gap:4px;padding:0 6px;border-radius:var(--dsw-radius-xs,4px);font-size:11px;line-height:17px;white-space:nowrap}',
      '.cmp-tag[data-tone="ok"]{color:var(--dsw-alias-state-success-primary,#2fbf71);background:color-mix(in srgb, var(--dsw-alias-state-success-primary,#2fbf71) 10%, transparent)}',
      '.cmp-tag[data-tone="warn"]{color:var(--dsw-alias-state-warn-label,#dd8629);background:color-mix(in srgb, var(--dsw-alias-state-warn-primary,#dd8629) 12%, transparent)}',
      '.cmp-tag[data-tone="err"]{color:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb, var(--dsw-alias-state-error-primary,#e5484d) 12%, transparent)}',
      '.cmp-tag[data-tone="info"]{color:var(--dsw-alias-state-business-primary,#4176e6);background:color-mix(in srgb, var(--dsw-alias-state-business-primary,#4176e6) 12%, transparent)}',
      '.cmp-tag[data-tone="neutral"]{color:var(--dsw-alias-label-tertiary,#81858c);background:var(--dsw-alias-fill-quaternary,rgba(127,127,127,.06))}',

      // 按钮
      '.cmp-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.14));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,#f5f6f7);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),border-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}',
      '.cmp-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.08))}',
      '.cmp-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.12))}',
      '.cmp-btn:disabled{opacity:.45;cursor:default}',
      '.cmp-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);outline-offset:2px}',
      '.cmp-btn[data-kind="primary"]{border-color:transparent;background:var(--dsw-alias-button-primary-fill,#0f1115);color:var(--dsw-alias-label-primary-foreground,#fff)}',
      '.cmp-btn[data-kind="primary"]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#333)}',
      '.cmp-btn[data-kind="danger"]{border-color:transparent;color:var(--dsw-alias-state-error-primary,#e5484d);background:color-mix(in srgb, var(--dsw-alias-state-error-primary,#e5484d) 10%, transparent)}',
      '.cmp-btn[data-kind="danger"]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(229,72,77,.16))}',
      '.cmp-btn[data-size="sm"]{height:24px;padding:0 9px;font-size:11.5px}',

      // 表单行
      '.cmp-rows{display:flex;flex-direction:column}',
      '.cmp-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:11px 0;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}',
      '.cmp-row:last-child{border-bottom:0}',
      '.cmp-row-main{min-width:0;flex:1}',
      '.cmp-row-title{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-row-desc{margin-top:1px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#81858c);max-width:64ch}',
      '.cmp-row-ctl{display:flex;align-items:center;gap:8px;flex:none}',
      '.cmp-row.is-dirty .cmp-row-title{color:var(--dsw-alias-state-warn-label,#dd8629)}',
      '.cmp-input{height:30px;padding:0 9px;border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.14));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,#f5f6f7);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:12px;line-height:1;outline:none}',
      '.cmp-input:hover{border-color:var(--dsw-alias-border-l4,rgba(0,0,0,.2))}',
      '.cmp-input:focus-visible{border-color:var(--dsw-focus-ring-color,#4176e6);box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-focus-ring-color,#4176e6) 22%, transparent)}',
      '.cmp-input.is-num{width:104px;text-align:right;font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace)}',
      '.cmp-input.is-text{width:min(340px,42vw)}',
      '.cmp-input.is-search{width:min(240px,40vw)}',
      '.cmp-select-wrap{position:relative;display:inline-flex;align-items:center}',
      '.cmp-select{appearance:none;height:30px;padding:0 26px 0 9px;border:.5px solid var(--dsw-alias-border-l3,rgba(0,0,0,.14));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-module-platform,#f5f6f7);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:12px;line-height:1;cursor:pointer;outline:none}',
      '.cmp-select:focus-visible{border-color:var(--dsw-focus-ring-color,#4176e6);box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-focus-ring-color,#4176e6) 22%, transparent)}',
      '.cmp-select-wrap::after{content:"";position:absolute;right:10px;width:6px;height:6px;border-right:1.2px solid var(--dsw-alias-label-tertiary,#81858c);border-bottom:1.2px solid var(--dsw-alias-label-tertiary,#81858c);transform:translateY(-2px) rotate(45deg);pointer-events:none}',
      '.cmp-unit{font-size:11px;line-height:17px;color:var(--dsw-alias-label-caption,#adb2b8)}',
      '.cmp-switch{position:relative;display:inline-flex;align-items:center;flex:none;width:34px;height:20px;padding:0;border:0;border-radius:10px;background:var(--dsw-alias-fill-tertiary,rgba(127,127,127,.16));cursor:pointer;transition:background var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}',
      '.cmp-switch[aria-checked="true"]{background:var(--dsw-alias-state-success-primary,#2fbf71)}',
      '.cmp-switch::after{content:"";position:absolute;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb,#fff);transition:transform var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}',
      '.cmp-switch[aria-checked="true"]::after{transform:translateX(14px)}',
      '.cmp-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);outline-offset:2px}',
      '.cmp-filters{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 12px}',

      // 记忆列表
      '.cmp-mem{border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));margin:0 0 8px}',
      '.cmp-mem>summary{display:flex;align-items:flex-start;gap:8px;padding:9px 12px;cursor:pointer;list-style:none}',
      '.cmp-mem>summary::-webkit-details-marker{display:none}',
      '.cmp-mem>summary::before{content:"";flex:none;width:6px;height:6px;margin-top:7px;border-right:1.2px solid var(--dsw-alias-label-tertiary,#81858c);border-bottom:1.2px solid var(--dsw-alias-label-tertiary,#81858c);transform:rotate(-45deg);transition:transform var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}',
      '.cmp-mem[open]>summary::before{transform:rotate(45deg)}',
      '.cmp-mem>summary:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.06))}',
      '.cmp-mem>summary:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#4176e6);outline-offset:-2px;border-radius:var(--dsw-radius-sm,8px)}',
      '.cmp-mem-main{min-width:0;flex:1}',
      '.cmp-mem-text{font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-primary,#0f1115)}',
      '.cmp-mem-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:3px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption,#adb2b8)}',
      '.cmp-mem-body{padding:0 12px 11px 26px;font-size:12px;line-height:19px;color:var(--dsw-alias-label-secondary,#61666b)}',
      '.cmp-mem-body .cmp-kv{grid-template-columns:96px minmax(0,1fr);gap:4px 12px;margin-top:6px}',

      // 提示 / 空态 / 日志
      '.cmp-note{display:flex;gap:8px;padding:9px 12px;margin:0 0 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}',
      '.cmp-note[data-tone="warn"]{border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary,#dd8629) 40%, transparent);color:var(--dsw-alias-state-warn-label,#dd8629)}',
      '.cmp-note[data-tone="err"]{border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary,#e5484d) 40%, transparent);color:var(--dsw-alias-state-error-primary,#e5484d)}',
      '.cmp-note[data-tone="ok"]{border-color:color-mix(in srgb, var(--dsw-alias-state-success-primary,#2fbf71) 40%, transparent);color:var(--dsw-alias-state-success-primary,#2fbf71)}',
      '.cmp-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:34px 16px;border:.5px dashed var(--dsw-alias-border-l3,rgba(0,0,0,.14));border-radius:var(--dsw-radius-sm,8px);text-align:center;color:var(--dsw-alias-label-tertiary,#81858c);font-size:12px;line-height:18px}',
      '.cmp-sync{display:flex;flex-direction:column;gap:10px}',
      '.cmp-sync-actions{display:flex;justify-content:flex-end}',
      '.cmp-pre{margin:8px 0 0;padding:10px 12px;max-height:230px;overflow:auto;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-markdown-code-block,#f5f6f7);color:var(--dsw-alias-label-secondary,#61666b);font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-all}',

      // 页脚
      '.cmp-footer{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-top:6px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-caption,#adb2b8)}',
      '.cmp-footer-actions{display:flex;align-items:center;gap:8px}',

      // 窄屏
      '@media (max-width:720px){.cmp-page{padding:16px 16px 32px}.cmp-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.cmp-row{flex-wrap:wrap;gap:8px}.cmp-row-ctl{width:100%;justify-content:flex-start}.cmp-kv{grid-template-columns:104px minmax(0,1fr)}.cmp-input.is-text,.cmp-input.is-search{width:100%}}',
      '@media (prefers-reduced-motion:reduce){.cmp-tab,.cmp-btn,.cmp-switch,.cmp-switch::after,.cmp-mem>summary::before{transition:none}}',
    ].join('\n')

    function ensureStyle() {
      try {
        if (typeof document === 'undefined') return
        if (document.getElementById(STYLE_ID)) return
        const style = document.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        document.head.appendChild(style)
      } catch (ignored) { /* 样式注入失败不影响功能 */ }
    }

    /* ----------------------------------------------------------------- 协议 -- */

    // 修复 7：fetch 没有超时的话，「consolidate 卡住」= 面板永久 busy、按钮全灰、
    // 用户只能刷新页面。30 秒是折中：consolidate 实测可能几十毫秒到几秒，
    // 3 秒会把正常的全库分层/重建向量误判成超时。
    const REQUEST_TIMEOUT_MS = 30000

    /** 带 code 的错误：调用方据此区分「空状态」「超时」等可恢复情形。 */
    function codedError(message, code) {
      const error = new Error(message)
      if (code) error.code = code
      return error
    }

    async function api(endpoint, body) {
      const url = ROUTE + '/' + endpoint
      const init = body === undefined
        ? { method: 'GET', credentials: 'same-origin' }
        : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }

      // 超时控制：broadcast 环境不一定有 AbortController（旧宿主/测试沙箱），
      // 没有时退化成「不超时但也不崩」——宁可慢，不能死。
      let timer = null
      let timedOut = false
      if (typeof AbortController === 'function') {
        try {
          const controller = new AbortController()
          init.signal = controller.signal
          timer = setTimeout(() => {
            timedOut = true
            try { controller.abort() } catch (ignored) { /* 忽略 */ }
          }, REQUEST_TIMEOUT_MS)
          if (timer && typeof timer.unref === 'function') timer.unref()
        } catch (ignored) { timer = null }
      }

      let response
      let text
      try {
        response = await fetch(url, init)
        text = await response.text()
      } catch (error) {
        if (timedOut || (error && error.name === 'AbortError')) {
          // 超时 / 被中止：给一句明确的话，调用方 finally 里会复位 busy。
          throw codedError(pickStr(STR.errors.timeout), 'panel/timeout')
        }
        throw error
      } finally {
        if (timer && typeof clearTimeout === 'function') { try { clearTimeout(timer) } catch (ignored) { /* 忽略 */ } }
      }

      // 修复 8：以前 JSON 解析失败会变成 payload=null → 返回 null →
      // 界面永远停在「正在读取…」（没有错误、没有重试入口）。
      // 反向代理返回 HTML 错误页、网关返回空体都会走到这里，必须显式失败。
      let payload = null
      let parseFailed = false
      try { payload = text ? JSON.parse(text) : null } catch (ignored) { parseFailed = true }

      if (!response.ok) {
        const backendMessage = payload && payload.error && payload.error.message ? payload.error.message : ''
        const suffix = parseFailed ? '（' + pickStr(STR.errors.badJson) + '）' : ''
        throw codedError(backendMessage || ('HTTP ' + response.status + suffix), 'panel/http-' + response.status)
      }
      if (parseFailed) throw codedError(pickStr(STR.errors.badJson), 'panel/bad-json')
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw codedError(pickStr(STR.errors.badJson), 'panel/bad-json')
      }
      if (payload.ok !== true) {
        // ok 显式 false，或者结构里根本没有 ok —— 两种情况都不能当作成功。
        const backendMessage = payload.error && payload.error.message ? payload.error.message : ''
        throw codedError(backendMessage || pickStr(STR.errors.badShape), payload.ok === false ? 'panel/rejected' : 'panel/bad-shape')
      }
      const value = payload.value
      if (value === null || value === undefined) {
        // 修复 8：`{ok:true, value:null}` 不是「空数据」，是后端没准备好面板状态。
        // 打上 code，让 load() 能区分首屏（报错）与轮询（保留旧数据）。
        throw codedError(pickStr(STR.errors.emptyState), 'panel/empty-state')
      }
      return value
    }

    /* --------------------------------------------------------------- 纯函数 -- */

    /**
     * 计数缩写（修复 12）：1000 进制、保留 1 位小数。
     * 旧实现 `10000 → "10.0k"` 之外还有两个坑：`999999 → "1000k"`（位数与单位都不对），
     * 以及非数值直接原样回显（会把 `[object Object]` 渲染到页面上）。
     * 现在：非法值返回 undefined（Kv 会跳过该行），999999 进位成 "1.0M"。
     */
    function fmtCount(value) {
      if (value === undefined || value === null || value === '') return undefined
      const number = Number(value)
      if (!Number.isFinite(number)) return undefined
      const abs = Math.abs(number)
      // 四位以内保持原样：`1200 行` 比 `1.2k 行` 更易读，也避免把行数念成缩写。
      if (abs < 10000) return String(number)
      const units = ['k', 'M', 'G', 'T']
      let scaled = number / 1000
      let index = 0
      let text = scaled.toFixed(1)
      // toFixed 可能把 999.999 变成 "1000.0" —— 这种情况下必须再进一位，否则会出现 "1000.0k"。
      while (Math.abs(Number(text)) >= 1000 && index < units.length - 1) {
        scaled /= 1000
        index += 1
        text = scaled.toFixed(1)
      }
      return text + units[index]
    }

    /** 健康度告警：只在非零时返回（零值不占地方）。 */
    function diagAlerts(stats) {
      const info = stats || {}
      const skipped = Number(info.skippedLines) || 0
      const noVector = Number(info.noVector) || 0
      const alerts = []
      if (skipped > 0) alerts.push({ key: 'skipped', text: STR.status.diagSkipped.replace('{n}', fmtCount(skipped)) })
      if (noVector > 0) alerts.push({ key: 'noVector', text: STR.status.diagNoVector.replace('{n}', fmtCount(noVector)) })
      return alerts
    }

    /** 字节数（修复 12：补 GB 档，items.jsonl 上 G 时原来只显示到 MB）。 */
    function fmtBytes(value) {
      const number = Number(value)
      if (!Number.isFinite(number) || number <= 0) return undefined
      if (number < 1024) return number + ' B'
      if (number < 1024 * 1024) return (number / 1024).toFixed(1) + ' KB'
      if (number < 1024 * 1024 * 1024) return (number / 1024 / 1024).toFixed(1) + ' MB'
      return (number / 1024 / 1024 / 1024).toFixed(1) + ' GB'
    }

    // 合法时间戳范围：1970-01-02 ~ 2100-01-01。越界（1e16、NaN、负数）一律当作「没有」，
    // 否则会渲染出 `NaN/NaN/NaN NaN:NaN` 这种东西（修复 12）。
    const MIN_TIMESTAMP = 86400000
    const MAX_TIMESTAMP = 4102444800000

    function fmtTime(value) {
      const number = Number(value)
      if (!Number.isFinite(number) || number < MIN_TIMESTAMP || number > MAX_TIMESTAMP) return undefined
      const date = new Date(number)
      const year = date.getFullYear()
      if (!Number.isFinite(year)) return undefined
      const pad = (n) => String(n).padStart(2, '0')
      return year + '/' + pad(date.getMonth() + 1) + '/' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    /**
     * 相对时间。修复 12：未来时间原来会被 `diff < 60000` 判成「刚刚」，
     * 时钟偏移或服务端预置时间就会骗人，这里单独说「稍后/几分钟后」。
     */
    function fmtAgo(value) {
      const number = Number(value)
      if (!Number.isFinite(number) || number <= 0) return undefined
      const diff = Date.now() - number
      if (diff < 0) {
        const ahead = -diff
        if (ahead < 60000) return '稍后'
        if (ahead < 3600000) return Math.round(ahead / 60000) + ' 分钟后'
        if (ahead < 86400000) return Math.round(ahead / 3600000) + ' 小时后'
        return Math.round(ahead / 86400000) + ' 天后'
      }
      if (diff < 60000) return '刚刚'
      if (diff < 3600000) return Math.round(diff / 60000) + ' 分钟前'
      if (diff < 86400000) return Math.round(diff / 3600000) + ' 小时前'
      return Math.round(diff / 86400000) + ' 天前'
    }

    /** 字段值 → 草稿值（输入框用字符串；数组用逗号分隔）。 */
    function toDraft(config) {
      const draft = {}
      for (const [key, value] of Object.entries(config || {})) {
        if (Array.isArray(value)) draft[key] = value.join(', ')
        else if (value === undefined || value === null) draft[key] = ''
        else draft[key] = String(value)
      }
      return draft
    }

    /**
     * 按字段类型把草稿值转换成提交值。
     *
     * 修复 6：空串对数字字段必须返回 **undefined**（= 这次不提交这个字段），不能返回 0。
     * 旧行为 `Number('') === 0` 让「把输入框清空」等价于「改成 0」，服务端再把 0 夹到
     * 最小值（如 memoryBudgetTokens 的 100）——用户什么都没填，配置却被悄悄改了。
     * 空 = 不修改是这里唯一合理的语义（int/number 字段的 0 通常本来就不合法）。
     */
    function fieldValue(field, raw) {
      if (!field) return raw
      if (field.type === 'bool') return raw === true
      if (field.type === 'int' || field.type === 'number') {
        // 纯空白的草稿值 = 不修改，跳过该字段（调用方按 undefined 过滤）。
        if (raw === undefined || raw === null) return undefined
        const text = String(raw).trim()
        if (text === '') return undefined
        const number = Number(text)
        if (!Number.isFinite(number)) return raw
        return field.type === 'int' ? Math.round(number) : number
      }
      if (field.type === 'arr') {
        if (Array.isArray(raw)) return raw
        return String(raw || '').split(',').map((item) => item.trim()).filter(Boolean)
      }
      return String(raw ?? '')
    }

    /** 页签列表：状态 / 记忆库 / 操作 + Host 上报的配置分组（顺序以后端 sections 为准）。 */
    function buildTabs(state) {
      const tabs = [
        { id: 'status', label: STR.tabs.status },
        { id: 'library', label: STR.tabs.library },
        { id: 'actions', label: STR.tabs.actions },
      ]
      const sections = state && state.sections ? state.sections : {}
      for (const [section, label] of Object.entries(sections)) {
        tabs.push({ id: 'cfg:' + section, label: (label && (label.zh || label.en)) || section, section })
      }
      return tabs
    }

    /**
     * 降级链：自动 › 手动 NPU › 内置小模型 › 纯词面。
     *
     * 修复 11：`embedPrefer: 'auto'`（有 NPU 就用）以前会让**所有卡片都未选中**，
     * 用户看不出当前到底在用什么；NPU 卡又因为被算成「已激活」而点不动。
     * 现在 auto 显式渲染一张「自动」卡并占住选中态，具体模式卡一律可选。
     */
    function buildModes(state) {
      const info = (state && state.retrieval) || null
      const mode = info && info.mode ? String(info.mode) : 'local'
      const available = (info && info.npuAvailable) || null
      const modes = []
      if (mode === 'auto') {
        modes.push({
          key: 'auto',
          name: STR.status.modeAuto,
          desc: STR.status.modeAutoDesc,
          active: true,
        })
      }
      // NPU 增强只在「dsh-npu 真的露出检索槽位」时才作为选项出现
      if (available && available.found) {
        modes.push({
          key: 'npu',
          name: STR.status.modeNpu,
          desc: [available.slot, available.model].filter(Boolean).join(' · ') || STR.status.modeNpuDesc,
          // auto 不再是「npu 卡选中」——选中态归 auto 卡，这里让 NPU 卡保持可点击。
          active: mode === 'npu',
        })
      }
      modes.push({ key: 'local', name: STR.status.modeLocal, desc: STR.status.modeLocalDesc, active: mode === 'local' })
      modes.push({ key: 'lexical', name: STR.status.modeLexical, desc: STR.status.modeLexicalDesc, active: mode === 'lexical' })
      return modes
    }

    /** 模式 → 要写入的配置补丁 */
    function modePatch(key) {
      if (key === 'lexical') return { embedEnabled: false }
      if (key === 'npu') return { embedEnabled: true, embedPrefer: 'npu' }
      // 修复 11：允许从具体模式切回「有 NPU 就用」，否则 auto 只能通过配置文件回去。
      if (key === 'auto') return { embedEnabled: true, embedPrefer: 'auto' }
      return { embedEnabled: true, embedPrefer: 'local' }
    }

    function sourceLabel(source) {
      return SOURCE_LABELS[String(source || '')] || (source ? String(source) : '—')
    }

    function typeLabel(type) {
      return TYPE_LABELS[type] || type || '—'
    }

    function memoriesOf(state) {
      const list = state && Array.isArray(state.memories) ? state.memories : []
      return list.filter((item) => item && (item.status === undefined || item.status === 'active'))
    }

    function backfillText(backfill) {
      if (!backfill) return undefined
      const head = backfill.ok === false ? '失败' : '成功'
      const parts = [head]
      if (backfill.count !== undefined) parts.push(fmtCount(backfill.count) + ' 条')
      if (backfill.dim !== undefined) parts.push(backfill.dim + ' 维')
      const time = fmtAgo(backfill.at)
      if (time) parts.push(time)
      if (backfill.error) parts.push(String(backfill.error))
      return parts.join(' · ')
    }

    /* --------------------------------------------------------------- 小组件 -- */

    function Tag(props) {
      return h('span', { className: 'cmp-tag', 'data-tone': (props && props.tone) || 'neutral' }, props && props.children)
    }

    function Btn(props) {
      const { label, kind, size, disabled, loading, loadingLabel, onClick, testid } = props || {}
      // 修复 10：loadingLabel 可配置。此前所有按钮 loading 时一律写 STR.saving，
      // 点「立即同步」会显示「保存中…」，看不出到底在跑什么。
      return h('button', {
        type: 'button',
        className: 'cmp-btn',
        'data-kind': kind || 'secondary',
        'data-size': size || undefined,
        'data-testid': testid,
        disabled: Boolean(disabled || loading),
        onClick,
      }, loading ? (loadingLabel || STR.saving) : label)
    }

    function Card(props) {
      const { title, side, children, testid } = props || {}
      return h('section', { className: 'cmp-card', 'data-testid': testid },
        h('div', { className: 'cmp-card-head' },
          h('span', null, title),
          side || null),
        h('div', { className: 'cmp-card-body' }, children))
    }

    /** 键值表：Host 没给值的行直接不渲染（不显示占位）。 */
    function Kv(props) {
      const rows = (props && Array.isArray(props.rows)) ? props.rows : []
      const nodes = []
      let index = 0
      for (const row of rows) {
        const label = row[0]
        const value = row[1]
        if (value === undefined || value === null || value === '') continue
        nodes.push(h('dt', { key: 'k' + index }, label))
        nodes.push(h('dd', { key: 'v' + index }, value))
        index += 1
      }
      if (!nodes.length) return null
      return h('dl', { className: 'cmp-kv' }, nodes)
    }

    function Stat(props) {
      const { value, label, hint } = props || {}
      return h('div', { className: 'cmp-stat' },
        h('span', { className: 'cmp-stat-value' }, value),
        h('span', { className: 'cmp-stat-label' }, label),
        hint ? h('span', { className: 'cmp-stat-hint' }, hint) : null)
    }

    function Note(props) {
      const { tone, children } = props || {}
      return h('div', { className: 'cmp-note', 'data-tone': tone || 'neutral' }, children)
    }

    /** 跨设备同步卡片：没装 dsh-sync / 无对端 / 有对端 三种状态。 */
    function SyncCard(props) {
      const { sync, busy, onSync, running } = props || {}
      const info = sync || {}
      const peers = Array.isArray(info.peers) ? info.peers : []
      const last = info.last || null
      if (!info.available) {
        return h(Empty, { title: STR.sync.unavailable, hint: STR.sync.legacyNote })
      }
      if (!peers.length) {
        return h(Empty, { title: STR.sync.noPeer, hint: STR.sync.legacyNote })
      }
      const peerText = peers.map((peer) => {
        const state = peer.online ? STR.sync.online : STR.sync.offline
        return (peer.name || peer.deviceId.slice(0, 8)) + ' · ' + state
      }).join(' · ')
      const lastText = last
        ? (last.unchanged
            ? STR.sync.unchanged
            : STR.sync.detail
                .replace('{pulled}', String(last.pulled || 0))
                .replace('{pushed}', String(last.pushed || 0))
                .replace('{adopted}', String(last.adopted || 0))
                .replace('{ms}', String(last.elapsedMs || 0)))
        : STR.sync.never
      return h('div', { className: 'cmp-sync' },
        h(Kv, {
          rows: [
            [STR.sync.peers, peerText],
            [STR.sync.last, lastText],
          ],
        }),
        h('div', { className: 'cmp-sync-actions' },
          h(Btn, {
            // 修复 10：只有正在跑同步时显示「同步中…」，忙别的操作时只是禁用。
            label: STR.sync.now,
            loadingLabel: STR.sync.running,
            size: 'sm',
            kind: 'primary',
            loading: Boolean(running),
            disabled: Boolean(busy),
            testid: 'cmp-sync-now',
            onClick: () => { if (typeof onSync === 'function') onSync() },
          }))) 
    }

    function Empty(props) {
      const { title, hint } = props || {}
      return h('div', { className: 'cmp-empty' }, h('span', null, title), hint ? h('span', null, hint) : null)
    }

    /** 区块标题：一行标题 + 一行说明，三个页签共用。 */
    function SectionHead(props) {
      const { title, desc, side } = props || {}
      return h('div', { className: 'cmp-sect-head' },
        h('div', null,
          h('div', { className: 'cmp-sect-title' }, title),
          desc ? h('p', { className: 'cmp-sect-desc' }, desc) : null),
        side || null)
    }

    function ModePicker(props) {
      const modes = (props && props.modes) || []
      const onSelect = props && props.onSelect
      const busy = Boolean(props && props.busy)
      return h('div', { className: 'cmp-mode', role: 'radiogroup', 'data-testid': 'cmp-mode' }, modes.map((mode) => h('button', {
        key: mode.key,
        type: 'button',
        role: 'radio',
        'aria-checked': mode.active ? 'true' : 'false',
        disabled: busy,
        className: 'cmp-mode-card',
        'data-state': mode.active ? 'active' : 'idle',
        'data-testid': 'cmp-mode-' + mode.key,
        // 修复 11：只拦「已经是当前模式」的那张卡。auto 生效时具体模式卡一律可点，
        // 用户能从「自动」直接切成显式的 NPU / 内置小模型 / 纯词面。
        onClick: () => { if (!mode.active && typeof onSelect === 'function') onSelect(mode.key) },
      },
      h('span', { className: 'cmp-mode-radio', 'aria-hidden': 'true' }),
      h('div', { className: 'cmp-mode-main' },
        h('div', { className: 'cmp-mode-title' }, pickStr(mode.name)),
        h('div', { className: 'cmp-mode-desc' }, pickStr(mode.desc))),
      mode.active ? h(Tag, { tone: 'ok' }, STR.status.modeActive) : null)))
    }

    function Switch(props) {
      const { checked, onChange, label, id, disabled } = props || {}
      if (NativeSwitch) {
        return h(NativeSwitch, { id, checked: Boolean(checked), onChange: (next) => onChange(Boolean(next)), 'aria-label': label, disabled: Boolean(disabled) })
      }
      return h('button', {
        type: 'button',
        id,
        className: 'cmp-switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled: Boolean(disabled),
        onClick: () => onChange(!checked),
      })
    }

    /* -------------------------------------------------------------- 配置行 -- */

    function FieldRow(props) {
      const { field, value, dirty, onChange, disabled } = props
      const label = (field.label && (field.label.zh || field.label.en)) || field.key
      const hint = (field.hint && (field.hint.zh || field.hint.en)) || ''
      const key = field.key
      const id = 'cmp-field-' + key
      const locked = Boolean(disabled)

      let control
      if (field.type === 'bool') {
        control = h(Switch, { id, checked: value === true || value === 'true', label, disabled: locked, onChange: (next) => onChange(key, next) })
      } else if (field.type === 'enum') {
        const options = Array.isArray(field.options) ? field.options : []
        control = h('span', { className: 'cmp-select-wrap' },
          h('select', {
            id,
            className: 'cmp-select',
            value: String(value ?? ''),
            'aria-label': label,
            disabled: locked,
            onChange: (event) => onChange(key, event.target.value),
          }, options.map((option) => h('option', {
            key: option.value,
            value: option.value,
          }, (option.label && (option.label.zh || option.label.en)) || option.value))))
      } else if (field.type === 'int' || field.type === 'number') {
        control = h('span', { className: 'cmp-row-ctl' },
          h('input', {
            id,
            className: 'cmp-input is-num',
            type: 'number',
            value: value ?? '',
            min: field.min,
            max: field.max,
            step: field.step,
            'aria-label': label,
            disabled: locked,
            onChange: (event) => onChange(key, event.target.value),
          }),
          field.unit ? h('span', { className: 'cmp-unit' }, field.unit) : null)
      } else {
        control = h('input', {
          id,
          className: 'cmp-input is-text',
          type: 'text',
          value: value ?? '',
          placeholder: field.type === 'arr' ? '逗号分隔' : '',
          'aria-label': label,
          disabled: locked,
          onChange: (event) => onChange(key, event.target.value),
        })
      }

      // 修复 12：`<button role="switch">` 不是 labelable 元素，`htmlFor` 指向它没有意义
      // （点 label 不会切开关，读屏也拿不到关联）。布尔行改成「点标题文字自己切」，
      // 其余类型仍用 htmlFor 关联真正的表单元素。
      const labelProps = { className: 'cmp-row-title' }
      if (field.type === 'bool') {
        labelProps.onClick = (event) => {
          if (locked) return
          // 点在开关本身时交给它自己处理，避免一次点击切两次。
          if (event && event.target && event.target !== event.currentTarget) return
          onChange(key, !(value === true || value === 'true'))
        }
        labelProps.style = { cursor: locked ? 'default' : 'pointer' }
      } else {
        labelProps.htmlFor = id
      }

      return h('div', { className: 'cmp-row' + (dirty ? ' is-dirty' : ''), 'data-testid': 'cmp-field-' + key },
        h('div', { className: 'cmp-row-main' },
          h('label', labelProps,
            label,
            dirty ? h(Tag, { tone: 'warn' }, STR.dirty) : null,
            field.applies === 'restart' ? h(Tag, { tone: 'neutral' }, STR.restart) : null),
          hint ? h('div', { className: 'cmp-row-desc' }, hint) : null),
        field.type === 'bool' ? h('div', { className: 'cmp-row-ctl' }, control) : control)
    }

    /* ---------------------------------------------------------------- 页签 -- */

    /**
     * 修复 9：取一组「可选运行态」字段（rerank / summary / profile / auth）。
     * 老 index.js 不提供 getter 时后端直接给 null，这里统一收敛成 null，
     * 调用方据此决定「整张卡片不渲染」，而不是渲染出一堆 undefined。
     */
    function sectionOf(state, key) {
      const value = state && state[key]
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    }

    /** 修复 9：精排 / 摘要 / 画像三行的文案（纯函数，便于单独验证）。 */
    function runtimeRows(state) {
      const rerank = sectionOf(state, 'rerank')
      const summary = sectionOf(state, 'summary')
      const profile = sectionOf(state, 'profile')
      const dash = pickStr(STR.status.none)
      const rows = []

      if (rerank) {
        // 「开着配置」≠「真的在工作」：enabled 关掉才算关闭，enabled 且未就绪是降级。
        const enabled = rerank.enabled !== false
        const ready = rerank.ready === true
        const head = !enabled
          ? pickStr(STR.status.rerankOff)
          : (ready ? pickStr(STR.status.rerankWorking) : pickStr(STR.status.rerankDegraded))
        const topN = Number.isFinite(rerank.topN) ? String(rerank.topN) : dash
        const budget = Number.isFinite(rerank.budgetMs) ? String(rerank.budgetMs) : dash
        const skip = rerank.lastSkip ? String(rerank.lastSkip) : dash
        rows.push([pickStr(STR.status.rerankTitle), [
          head,
          pickStr(STR.status.rerankLastSkip) + ' ' + skip,
          pickStr(STR.status.rerankTopN) + ' ' + topN + ' / ' + pickStr(STR.status.rerankBudget) + ' ' + budget + 'ms',
        ].join(' · ')])
      }

      if (summary) {
        const count = Number.isFinite(summary.count) ? summary.count : 0
        const flushed = fmtAgo(summary.lastFlushAt) || pickStr(STR.status.never)
        rows.push([pickStr(STR.status.summaryTitle),
          fmtCount(count) + ' ' + pickStr(STR.status.summaryUnit) + ' · ' + pickStr(STR.status.summaryLastFlush) + ' ' + flushed])
      }

      if (profile) {
        const auto = profile.auto !== false
        const lines = Number(profile.lines)
        const items = Number(profile.itemCount)
        let shape
        if (!auto) shape = pickStr(STR.status.profileOff)
        else if (Number.isFinite(lines) && lines > 0) {
          shape = fmtCount(lines) + ' ' + pickStr(STR.status.profileLinesUnit)
            + ' / ' + (Number.isFinite(items) && items > 0 ? fmtCount(items) + ' ' + pickStr(STR.status.profileItemsUnit) : dash)
        } else shape = pickStr(STR.status.profileGenerating)
        const at = fmtAgo(profile.at) || pickStr(STR.status.never)
        rows.push([pickStr(STR.status.profileTitle), shape + ' · ' + pickStr(STR.status.profileUpdated) + ' ' + at])
      }

      return rows
    }

    /**
     * 修复 9：身份与鉴权的键值行。
     * 后端专门加了 `authenticates: false` 这条安全声明，就是为了让用户看见
     * 「这一层不做身份认证」——所以它必须出现在页面上，而不是埋在 hint/title 里。
     */
    function authRows(state) {
      const auth = sectionOf(state, 'auth')
      if (!auth) return null
      const rows = []
      if (auth.mode) rows.push([pickStr(STR.status.authMode), String(auth.mode)])
      if (auth.modeDetail) rows.push([pickStr(STR.status.authModeDetail), String(auth.modeDetail)])
      if (auth.credential) rows.push([pickStr(STR.status.authCredential), String(auth.credential)])
      if (auth.sessionUsable !== undefined) {
        rows.push([pickStr(STR.status.authSessionUsable), auth.sessionUsable ? pickStr(STR.status.authYes) : pickStr(STR.status.authNo)])
      }
      // 关键行：authenticates === false 时必须显式写明，不做身份认证。
      const authenticates = auth.authenticates === true
      rows.push([pickStr(STR.status.authAuthenticates),
        authenticates
          ? pickStr(STR.status.authYes)
          : h('span', null, pickStr(STR.status.authNo) + '（' + pickStr(STR.status.authNoIdentity) + '）')])
      return rows
    }

    function StatusTab(props) {
      const state = props.state
      const stats = state.stats || {}
      const info = state.retrieval || null
      const vectors = (info && info.vectors) || {}
      const modes = buildModes(state)

      // 修复 12：fmtCount 对非法值返回 undefined，这里补回占位符，避免统计卡出现空白。
      const builtText = fmtCount(vectors.built)
      const totalText = fmtCount(vectors.total)
      const vectorText = builtText === undefined
        ? '—'
        : builtText + (totalText === undefined ? '' : ' / ' + totalText)

      const lastText = state.lastConsolidation
        ? [fmtAgo(state.lastConsolidation.at), '清理 ' + (state.lastConsolidation.noise ?? 0),
          '合并 ' + (state.lastConsolidation.merged ?? 0),
          '过期 ' + (state.lastConsolidation.expired ?? 0)].filter(Boolean).join(' · ')
        : undefined


      const switchText = info && info.lastSwitch
        ? [sourceLabel(String(info.lastSwitch.from || '').split('|')[0]), '→', sourceLabel(String(info.lastSwitch.to || '').split('|')[0]), fmtAgo(info.lastSwitch.at)].filter(Boolean).join(' ')
        : undefined

      const npuText = info && info.npu
        ? [info.npu.slot, info.npu.model].filter(Boolean).join(' · ') || undefined
        : undefined

      // 修复 12：logTail 里混进对象时 `join('\n')` 会渲染出 `[object Object]`，
      // 只保留字符串行（后端本来就该只写字符串）。
      const logTail = Array.isArray(state.logTail)
        ? state.logTail.filter((line) => typeof line === 'string')
        : []

      // 修复 9：精排 / 摘要 / 画像与身份鉴权两组运行态（字段缺失时整张卡片不渲染）。
      const runRows = runtimeRows(state)
      const authInfo = sectionOf(state, 'auth')
      const authInfoRows = authRows(state)

      // v3.17 健康度诊断：只报「非零」的异常，零值不占地方。
      const diag = diagAlerts(stats)

      return h('div', { 'data-testid': 'cmp-status' },
        h(SectionHead, { title: STR.status.title, desc: '当前生效的检索来源、向量覆盖情况与最近运行数据。' }),

        h('div', { className: 'cmp-stats', 'data-testid': 'cmp-stats' },
          h(Stat, { value: fmtCount(stats.active), label: STR.status.active }),
          h(Stat, { value: fmtCount(stats.total), label: STR.status.total }),
          h(Stat, { value: vectorText, label: STR.status.vectors, hint: info && info.dim ? info.dim + ' 维' : undefined }),
          h(Stat, { value: sourceLabel(info && info.source), label: STR.status.source, hint: info && info.model ? info.model : undefined })),

        // 诊断告警独立成一行，不动上面 4 张统计卡的布局与 data-testid。
        diag.length
          ? h('div', { className: 'cmp-diag', 'data-testid': 'cmp-diag' },
              diag.map((item) => h(Note, { key: item.key, tone: 'warn' }, item.text)))
          : null,

          h(Card, { title: STR.status.modes, side: null },
            h('div', { className: 'cmp-hint' }, STR.status.modesDesc),
            h(ModePicker, { modes, onSelect: props.onSelectMode, busy: props.busy })),

        h(Card, { title: STR.status.retrieval, testid: 'cmp-retrieval' },
          h(Kv, {
            rows: [
              [STR.status.source, sourceLabel(info && info.source)],
              [STR.status.model, info && info.model ? info.model : undefined],
              [STR.status.dim, info && info.dim ? String(info.dim) : undefined],
              [STR.status.vectors, vectorText === '—' ? undefined : vectorText],
              [STR.status.backfill, backfillText(info && info.lastBackfill)],
              [STR.status.switchLog, switchText],
              [STR.status.npuSlot, npuText],
            ],
          })),

        h(Card, { title: STR.status.runtime },
          h(Kv, {
            rows: [
              [STR.status.byType, Object.keys(stats.byType || {}).length
                ? Object.entries(stats.byType).map(([type, count]) => typeLabel(type) + ' ' + count).join(' · ')
                : undefined],
              [STR.status.dataDir, state.dataDir ? h('span', { className: 'cmp-mono' }, String(state.dataDir)) : undefined],
              [STR.status.seriesRoot, state.series && state.series.root ? h('span', { className: 'cmp-mono' }, String(state.series.root)) : undefined],
              [STR.status.migrated, state.series && state.series.migration ? String(state.series.migration.mergedItems) + ' 条（自 ' + String(state.series.legacyDir || '旧目录') + '）' : undefined],
              [STR.status.itemsBytes, fmtBytes(state.files && state.files.itemsBytes)],
              [STR.status.lineCount, Number(stats.lineCount) > 0 ? fmtCount(stats.lineCount) + ' 行' : undefined],
              [STR.status.lastConsolidation, lastText],
            ],
          })),

        // 修复 9 卡片 A：精排 / 摘要 / 画像的运行态。
        // 三组全缺（老后端）时整张卡片不渲染——不占地方，也不渲染 undefined。
        runRows.length
          ? h(Card, { title: pickStr(STR.status.runtimeCards), testid: 'cmp-runtime-state' },
              h(Kv, { rows: runRows }))
          : null,

        // 修复 9 卡片 B：身份与鉴权。auth 为 null 时整张卡片不渲染；
        // auth.authenticates === false 必须显式显示（后端的安全声明，不能藏起来）。
        authInfo && authInfoRows && authInfoRows.length
          ? h(Card, { title: pickStr(STR.status.authTitle), testid: 'cmp-auth' },
              h(Kv, { rows: authInfoRows }),
              authInfo.note ? h(Note, { tone: 'warn' }, String(authInfo.note)) : null)
          : null,

        h(Card, { title: STR.sync.title, testid: 'cmp-sync' },
          h(SyncCard, {
            sync: state.sync,
            busy: props.busy,
            running: props.activeOp === 'syncNow',
            onSync: props.onSync,
          })),

        h(Card, { title: STR.status.log },
          logTail.length
            ? h('pre', { className: 'cmp-pre', 'data-testid': 'cmp-log' }, logTail.slice(-30).join('\n'))
            : h(Empty, { title: STR.status.logEmpty })))
    }

    function LibraryTab(props) {
      const { state, filterType, setFilterType, query, setQuery, forget } = props
      const items = useMemo(() => memoriesOf(state), [state])
      const types = useMemo(() => {
        const set = new Set()
        for (const item of items) if (item.type) set.add(item.type)
        return Array.from(set).sort()
      }, [items])
      const filtered = useMemo(() => {
        const needle = String(query || '').trim().toLowerCase()
        return items.filter((item) => {
          if (filterType !== 'all' && item.type !== filterType) return false
          if (!needle) return true
          const hay = [item.summary, item.content, item.factKey, item.factValue, item.id, item.type]
            .filter(Boolean).join('\n').toLowerCase()
          return hay.indexOf(needle) >= 0
        })
      }, [items, filterType, query])

      const canForget = Array.isArray(state.actions) && state.actions.includes('forget')

      const filters = h('div', { className: 'cmp-filters' },
        h('span', { className: 'cmp-select-wrap' },
          h('select', {
            className: 'cmp-select',
            value: filterType,
            'aria-label': STR.library.allTypes,
            onChange: (event) => setFilterType(event.target.value),
          },
          h('option', { value: 'all' }, STR.library.allTypes),
          types.map((type) => h('option', { key: type, value: type }, typeLabel(type))))),
        h('input', {
          className: 'cmp-input is-search',
          type: 'search',
          value: query,
          placeholder: STR.library.search,
          'aria-label': STR.library.search,
          onChange: (event) => setQuery(event.target.value),
        }),
        h('span', { className: 'cmp-tag', 'data-tone': 'neutral' }, filtered.length + ' / ' + items.length + ' ' + STR.library.count))

      let body
      if (!items.length) {
        body = h(Empty, { title: STR.library.empty, hint: STR.library.emptyHint })
      } else if (!filtered.length) {
        body = h(Empty, { title: STR.library.noMatch })
      } else {
        body = filtered.map((item) => {
          // 修复 12：fmtTime 对越界时间戳返回 undefined，直接拼字符串会渲染出
          // 「生效 undefined」。先取值再决定这一项要不要写进状态链。
          const validFrom = fmtTime(item.validFrom)
          const validTo = fmtTime(item.validTo)
          const chain = [
            validFrom ? STR.library.validFrom + ' ' + validFrom : '',
            validTo ? STR.library.validTo + ' ' + validTo : '',
            item.supersededBy ? STR.library.supersededBy + ' ' + item.supersededBy : '',
          ].filter(Boolean).join(' · ')
          return h('details', { key: item.id, className: 'cmp-mem', 'data-testid': 'cmp-mem' },
          h('summary', null,
            h('div', { className: 'cmp-mem-main' },
              h('div', { className: 'cmp-mem-text' }, item.summary || item.content || '(空)'),
              h('div', { className: 'cmp-mem-meta' },
                h(Tag, { tone: 'neutral' }, typeLabel(item.type)),
                typeof item.importance === 'number' && item.importance > 0 ? h('span', null, '重要度 ' + item.importance) : null,
                item.createdAt ? h('span', null, fmtAgo(item.createdAt)) : null,
                item.hasEmbedding ? h('span', null, STR.library.vector + ' ' + (item.embeddingDim || '') + ' 维') : null))),
          h('div', { className: 'cmp-mem-body' },
            item.content && item.content !== item.summary ? h(Kv, { rows: [[STR.library.content, item.content]] }) : null,
            item.factKey ? h(Kv, { rows: [[STR.library.fact, item.factKey + ' = ' + (item.factValue || '')]] }) : null,
            h(Kv, {
              rows: [
                [STR.library.state, chain || undefined],
                ['ID', h('span', { className: 'cmp-mono' }, String(item.id || ''))],
              ],
            }),
            canForget ? h('div', { style: { marginTop: '8px' } },
              h(Btn, {
                label: STR.library.forget,
                // 修复 10：只有被点的那一条显示「遗忘中…」，其余只是禁用。
                loadingLabel: pickStr(STR.actions.runningForget),
                loading: Boolean(props.activeOp === 'forget' && props.activeTarget === item.id),
                kind: 'danger',
                size: 'sm',
                disabled: Boolean(props.busy),
                testid: 'cmp-forget-' + item.id,
                onClick: () => {
                  if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(STR.library.forgetConfirm)) return
                  forget(item.id)
                },
              })) : null))
        })
      }

      return h('div', { 'data-testid': 'cmp-library' },
        h(SectionHead, { title: STR.library.title, desc: STR.library.desc }),
        filters,
        body)
    }

    function ActionsTab(props) {
      const { state, runAction, busy, activeOp } = props
      const ops = Array.isArray(state.actions) ? state.actions : []
      const visible = ops.filter((op) => op !== 'forget')
      const head = h(SectionHead, { title: STR.actions.title, desc: STR.actions.desc })

      if (!visible.length) {
        return h('div', { 'data-testid': 'cmp-actions' }, head, h(Empty, { title: STR.config.noFields }))
      }

      return h('div', { 'data-testid': 'cmp-actions' }, head,
        h('div', { className: 'cmp-rows' }, visible.map((op) => {
          const meta = ACTION_META[op] || { label: op, hint: '', tone: 'secondary' }
          return h('div', { key: op, className: 'cmp-row' },
            h('div', { className: 'cmp-row-main' },
              h('div', { className: 'cmp-row-title' }, pickStr(meta.label)),
              meta.hint ? h('div', { className: 'cmp-row-desc' }, pickStr(meta.hint)) : null),
            h('div', { className: 'cmp-row-ctl' },
              h(Btn, {
                label: pickStr(meta.label),
                // 修复 10：只有真正在跑的那个操作显示「整理中…/重建中…」，
                // 其余按钮在 busy 期间只是禁用，文案保持不变。
                loadingLabel: pickStr(meta.running),
                kind: meta.tone,
                size: 'sm',
                disabled: Boolean(busy),
                loading: Boolean(busy && activeOp === op),
                testid: 'cmp-action-' + op,
                onClick: () => runAction(op),
              })))
        })),
        ops.includes('forget') ? h(Note, null, STR.actions.forgetHint) : null)
    }

    function ConfigTab(props) {
      const { section, sections, fields, draft, dirty, setField, busy } = props
      const label = (sections && sections[section] && (sections[section].zh || sections[section].en)) || section
      const restartCount = fields.filter((field) => field.applies === 'restart').length

      if (!fields.length) {
        return h('div', { 'data-testid': 'cmp-config-' + section }, h(Empty, { title: STR.config.noFields }))
      }

      return h('div', { 'data-testid': 'cmp-config-' + section },
        h(SectionHead, {
          title: label,
          side: restartCount ? h(Tag, { tone: 'neutral' }, restartCount + ' ' + STR.config.restartCount) : null,
        }),
        h('div', { className: 'cmp-rows' }, fields.map((field) => h(FieldRow, {
          key: field.key,
          field,
          value: draft[field.key],
          dirty: dirty.has(field.key),
          // 修复 4：写请求在飞时禁用配置控件。否则用户继续编辑，保存响应回来
          // 一覆盖就把这段编辑静默丢掉（dirty 也被清空，用户根本不知道丢了）。
          disabled: Boolean(busy),
          onChange: setField,
        }))))
    }

    /* ------------------------------------------------------------- 面板主体 -- */

    function PanelBody(props) {
      const ctx = props && props.ctx
      const [state, setState] = useState(null)
      const [draft, setDraft] = useState({})
      const [dirty, setDirty] = useState(new Set())
      const [tab, setTab] = useState('status')
      const [filterType, setFilterType] = useState('all')
      const [query, setQuery] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      // 修复 10：记住「正在跑哪个操作」，只有它显示各自的进行中文案，
      // 其余按钮在 busy 期间只是禁用。
      const [activeOp, setActiveOp] = useState('')
      const [activeTarget, setActiveTarget] = useState('')
      const dirtyRef = useRef(new Set())
      // 修复 13：保存前把「本次真正要提交的 key」快照到这里，applyState 按它精准清 dirty。
      // 修复（第三轮 P1）：必须是 **useRef**，不能是普通 let。
      // 病灶：组件体内的 `let` 每次渲染都会重置为 null；而 save 在 await 期间
      // setBusyState/setActiveOp 已触发重渲染 → applyState('write') 读到的是新渲染的 null
      // → 一个 key 都不扣 → 保存成功后仍显示「未保存」（v0.9.10 的修复在真实交互下失效）。
      const pendingSubmittedKeysRef = useRef(null)
      const busyRef = useRef(false)
      // 修复 2（竞态）：请求序号。每次 load 递增，响应回来时不是最新就直接丢弃。
      const loadSeqRef = useRef(0)
      // 修复 2（竞态）：写纪元。每次写操作成功 +1；一个 GET 只有在「它发起之后
      // 没有发生过写」时才算数。否则 5 秒轮询会把写后的新 state 用旧快照盖回去
      // （实测：遗忘成功，列表里那条又冒出来，直到下一轮轮询才纠正）。
      const writeEpochRef = useRef(0)
      const reloadPendingRef = useRef(false)
      // 最近一次成功应用的 state：轮询拿到空状态时用它保留界面。
      const stateRef = useRef(null)

      const setBusyState = (value) => {
        busyRef.current = Boolean(value)
        setBusy(Boolean(value))
      }

      /**
       * 应用一份 state。三种模式：
       *   'poll'    —— 轮询：运行态（stats / memories / retrieval / sync / logTail…）照刷；
       *                dirty 非空时不覆盖 config / fields，也不碰草稿（修复 3：
       *                以前 dirty 一非空整个轮询就停了，向量数/记忆库/同步状态全部冻结）。
       *   'write'   —— 写操作后：整份替换；dirty 已清空才重置草稿，否则保留本地编辑
       *                （修复 4：force 一把清掉 dirty 等于静默丢弃用户刚敲进去的内容）。
       *   'discard' —— 用户明确同意丢弃草稿（首屏 / 已确认的「刷新」）：强制重置。
       */
      const applyState = (next, mode) => {
        if (!next || typeof next !== 'object') return
        const hasDirty = dirtyRef.current.size > 0
        let applied = next
        if (mode === 'poll' && hasDirty) {
          const prev = stateRef.current
          // 配置与字段列表保持上一次的：草稿基于它们，换掉就等于把草稿冲走。
          if (prev) applied = { ...next, config: prev.config, fields: prev.fields }
        }
        stateRef.current = applied
        setState(applied)
        if (mode === 'poll') {
          if (!hasDirty) setDraft(toDraft(applied.config))
          return
        }
        // 修复 13：保存成功后必须**精准清掉本次已提交的 dirty key**，而不是
        // 「hasDirty 恒真 → 直接 return → dirty 永远不清」。（save 提交前会把
        // submittedKeys 快照到 pendingSubmittedKeysRef，这里按它扣减。）
        if (mode === 'write') {
          const submitted = pendingSubmittedKeysRef.current || new Set()
          const nextDirty = new Set()
          for (const key of dirtyRef.current) if (!submitted.has(key)) nextDirty.add(key)
          dirtyRef.current = nextDirty
          setDirty(nextDirty)
          // 剩余仍有未提交编辑 → 保留草稿（不把用户刚敲的内容冲掉）；否则重置草稿。
          if (nextDirty.size === 0) setDraft(toDraft(applied.config))
          pendingSubmittedKeysRef.current = null
          return
        }
        setDraft(toDraft(applied.config))
        dirtyRef.current = new Set()
        setDirty(new Set())
      }

      const load = async (mode) => {
        const seq = ++loadSeqRef.current
        const epoch = writeEpochRef.current
        try {
          const next = await api('state')
          // 修复 2：已经被更新的 GET 超越 → 丢弃（否则两个并发 GET 中慢的那个会覆盖新的）。
          if (seq !== loadSeqRef.current) return
          if (epoch !== writeEpochRef.current) {
            // 飞行期间有过写成功：这份数据可能已经旧了。丢弃，并尽快补一次（防抖）。
            if (!reloadPendingRef.current && typeof setTimeout === 'function') {
              reloadPendingRef.current = true
              setTimeout(() => { reloadPendingRef.current = false; load('poll') }, 300)
            }
            return
          }
          applyState(next, mode)
          setError('')
        } catch (err) {
          if (seq !== loadSeqRef.current) return
          const message = String((err && err.message) || err)
          // 修复 8：轮询拿到空状态时保留上一份数据，只提示，不清空界面。
          if (err && err.code === 'panel/empty-state' && stateRef.current) {
            setError(pickStr(STR.errors.emptyStateKept))
            return
          }
          setError(message)
        }
      }

      useEffect(() => {
        load('discard')
        const timer = setInterval(() => {
          // 修复 3：dirty 期间不再整体停摆 —— 运行态继续刷新（applyState('poll')
          // 保留 config/fields、不动草稿），否则页面看起来像卡死了。
          // 写请求在飞时跳过这一轮，避免与 POST 抢同一个 state。
          if (busyRef.current) return
          load('poll')
        }, POLL_MS)
        return () => clearInterval(timer)
      }, [])

      const setField = (key, value) => {
        setDraft((prev) => ({ ...prev, [key]: value }))
        const next = new Set(dirtyRef.current)
        next.add(key)
        dirtyRef.current = next
        setDirty(next)
      }

      const save = async () => {
        if (!state || !dirtyRef.current.size) return
        setBusyState(true)
        setActiveOp('save')
        setNotice('')
        try {
          const fields = Array.isArray(state.fields) ? state.fields : []
          const byKey = new Map(fields.map((field) => [field.key, field]))
          const patch = {}
          // 修复 14：空数字框的字段（fieldValue 返回 undefined）这次不提交，但它的
          // dirty 标记必须清掉，否则用户永远无法摆脱「未保存」状态（以前直接 return，
          // dirtyRef 里仍留着这个 key，连请求都没发）。
          const skipped = []
          // 修复 6：空输入框 → undefined（= 这次不提交这个字段）。
          // 以前 `Number('') === 0` 会把「清空」当成「改成 0」，服务端再夹到最小值，
          // 用户什么都没填却被悄悄改了配置。
          for (const key of dirtyRef.current) {
            const value = fieldValue(byKey.get(key), draft[key])
            if (value === undefined) { skipped.push(key); continue }
            patch[key] = value
          }
          if (!Object.keys(patch).length) {
            const rest = new Set(dirtyRef.current)
            for (const key of skipped) rest.delete(key)
            dirtyRef.current = rest
            setDirty(rest)
            if (rest.size === 0) setDraft(toDraft((stateRef.current || state).config))
            setNotice(skipped.length ? '没有需要保存的修改（已清空的字段保持原值）' : '没有需要保存的修改')
            setError('')
            return
          }
          // 修复 13：提交前快照「本次真正提交的 key」，applyState 只清这些、保留剩余 dirty。
          pendingSubmittedKeysRef.current = new Set(Object.keys(patch))
          const result = await api('patch', { patch })
          writeEpochRef.current += 1
          applyState(result && result.state, 'write')
          const kept = dirtyRef.current.size > 0
          const ignored = result && result.ignored && result.ignored.length ? '（忽略：' + result.ignored.join(', ') + '）' : ''
          setNotice('已保存' + ignored + (kept ? '；' + pickStr(STR.config.keepDirty) : ''))
          setError('')
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setBusyState(false)
          setActiveOp('')
          setActiveTarget('')
        }
      }

      const runAction = async (op, payload) => {
        // 危险操作（reset / forget）在服务端要二次确认，否则返回 428。
        // 前端这一侧也要真的问一句——只把 confirm 写死等于没有闸门：
        //   · forget：调用方（记忆库的「遗忘」按钮）已经 window.confirm 过，这里直接带 confirm:true；
        //   · reset ：这里补一次 window.confirm，用户取消就什么都不发。
        const body = { op, payload }
        if (op === 'forget') {
          body.confirm = true
        } else if (op === 'reset') {
          if (
            typeof window !== 'undefined' &&
            typeof window.confirm === 'function' &&
            !window.confirm(STR.actions.resetHint)
          ) {
            return
          }
          body.confirm = 'RESET'
        }
        const meta = ACTION_META[op] || { label: op }
        setBusyState(true)
        setActiveOp(op)
        setActiveTarget(payload && payload.id ? String(payload.id) : '')
        setNotice('')
        try {
          const result = await api('action', body)
          writeEpochRef.current += 1
          // 修复 1（最严重）：action 的**业务结果**在 `result.result` 里。
          // 后端约定 `{ok:true, value:{op, result, state}}`，而 `result.result` 自己还有
          // 一个 `ok` —— `{ok:false}` 明确表示「这个操作没做成」：
          //   · forget 缺 id 或记忆不存在 → {ok:false, error:'缺少 id'}
          //   · 未装 dsh-sync 时 syncNow     → {ok:false}
          //   · backfill 失败               → {ok:false, ...}
          // 以前只读 result.state 就无条件提示「已完成」，等于把失败当成功报喜，
          // 用户以为清掉了、同步了、重建了，实际什么都没发生。
          const outcome = result ? result.result : null
          applyState(result && result.state, 'write')
          const kept = dirtyRef.current.size > 0
          if (outcome && outcome.ok === false) {
            const rawReason = typeof outcome.error === 'string'
              ? outcome.error
              : (outcome.error && outcome.error.message) || outcome.message || ''
            const reason = String(rawReason || (op === 'syncNow' ? pickStr(STR.sync.failed) : '') || pickStr(STR.actions.failed))
            setError(pickStr(meta.label || op) + '：' + reason)
            return
          }
          // 空结果（result.result 为 undefined / null）视为成功：兼容不返回业务体的旧后端。
          setNotice(pickStr(meta.label || op) + ' · ' + STR.actions.done + (kept ? '；' + pickStr(STR.config.keepDirty) : ''))
          setError('')
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setBusyState(false)
          setActiveOp('')
          setActiveTarget('')
        }
      }

      const selectMode = async (key) => {
        setBusyState(true)
        setActiveOp('mode')
        setNotice('')
        try {
          const result = await api('patch', { patch: modePatch(key) })
          writeEpochRef.current += 1
          applyState(result && result.state, 'write')
          const kept = dirtyRef.current.size > 0
          setNotice(STR.status.modeSwitched + (kept ? '；' + pickStr(STR.config.keepDirty) : ''))
          setError('')
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setBusyState(false)
          setActiveOp('')
        }
      }

      // 修复 5：「刷新」走的是丢弃草稿的路径，dirty 非空时必须先确认，
      // 否则用户辛苦改的几项被一次误点清掉、没有任何提示。
      const refresh = () => {
        if (dirtyRef.current.size > 0) {
          if (
            typeof window !== 'undefined' &&
            typeof window.confirm === 'function' &&
            !window.confirm(pickStr(STR.refreshConfirm))
          ) return
        }
        load('discard')
      }

      const forget = (id) => runAction('forget', { id })
      const back = () => {
        try {
          if (ctx && ctx.layout && typeof ctx.layout.selectPanel === 'function') {
            ctx.layout.selectPanel(null)
            return
          }
        } catch (ignored) { /* 忽略 */ }
        try { if (typeof window !== 'undefined' && window.history) window.history.back() } catch (ignored) { /* 忽略 */ }
      }

      if (!state) {
        return h('div', { className: 'cmp-page', 'data-testid': 'cmp-page' },
          h('button', { type: 'button', className: 'cmp-back', onClick: back }, '← ' + STR.back),
          error ? h(Note, { tone: 'err' }, error) : h(Note, null, STR.loading),
          // 修复 8：首屏失败必须给重试入口，否则界面永远停在「正在读取…」。
          error
            ? h('div', { style: { marginTop: '10px' } },
                h(Btn, { label: pickStr(STR.retry), size: 'sm', testid: 'cmp-retry', onClick: () => load('discard') }))
            : null)
      }

      const tabs = buildTabs(state)
      const activeTab = tabs.some((item) => item.id === tab) ? tab : 'status'
      const activeEntry = tabs.find((item) => item.id === activeTab) || tabs[0]
      const fields = Array.isArray(state.fields) ? state.fields : []
      const sections = state.sections || {}

      let body
      if (activeTab === 'status') body = h(StatusTab, { state, onSelectMode: selectMode, onSync: () => runAction('syncNow'), busy, activeOp })
      else if (activeTab === 'library') {
        body = h(LibraryTab, {
          state,
          filterType,
          setFilterType,
          query,
          setQuery,
          forget,
          busy,
          activeOp,
          activeTarget,
        })
      } else if (activeTab === 'actions') body = h(ActionsTab, { state, runAction, busy, activeOp })
      else if (activeEntry.section) body = h(ConfigTab, {
        section: activeEntry.section,
        sections,
        fields: fields.filter((field) => field.section === activeEntry.section && !field.hidden),
        draft,
        dirty,
        busy,
        setField,
      })
      else body = h(Empty, { title: STR.config.noFields })

      const onTabKey = (event) => {
        const index = tabs.findIndex((item) => item.id === activeTab)
        let next = index
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
        else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
        else if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = tabs.length - 1
        else return
        event.preventDefault()
        setTab(tabs[next].id)
      }

      return h('div', { className: 'cmp-page', 'data-testid': 'cmp-page' },
        h('button', { type: 'button', className: 'cmp-back', onClick: back }, '← ' + STR.back),

        h('header', { className: 'cmp-head' },
          h('div', { className: 'cmp-head-main' },
            h('span', { className: 'cmp-mark' }, h(MemoryIcon, { size: 16 })),
            h('div', null,
              h('h1', { className: 'cmp-title' }, STR.title),
              h('p', { className: 'cmp-sub' },
                h('span', null, STR.subtitle),
                h(Tag, { tone: 'neutral' }, 'v' + VERSION),
                h(Tag, { tone: 'neutral' }, 'Host ' + String(state.version || '?')),
                // 修复 3：dirty 期间运行态仍在刷新，这一点必须让用户看见，
                // 否则「改了配置后数字不动」会被当成面板坏了。
                dirty.size ? h(Tag, { tone: 'warn', 'data-testid': 'cmp-dirty-hint' }, pickStr(STR.dirtyPolling)) : null))),
          h('div', null, h(Btn, {
            // 修复 5：dirty 时刷新按钮带视觉标记（会丢草稿）。
            label: dirty.size ? STR.refresh + ' · ' + pickStr(STR.refreshDirty) : STR.refresh,
            size: 'sm',
            disabled: busy,
            testid: 'cmp-refresh',
            onClick: refresh,
          }))),

        h('nav', {
          className: 'cmp-tabs',
          role: 'tablist',
          'aria-label': STR.title,
          onKeyDown: onTabKey,
        }, tabs.map((item) => h('button', {
          key: item.id,
          type: 'button',
          role: 'tab',
          id: 'cmp-tab-' + item.id,
          className: 'cmp-tab',
          'aria-selected': activeTab === item.id ? 'true' : 'false',
          // 修复 12：只有激活页签的 tabpanel 真实存在（id 带 activeTab），
          // 非激活页签写 aria-controls 会指向不存在的元素，读屏软件会报错。
          'aria-controls': activeTab === item.id ? 'cmp-panel-' + item.id : undefined,
          tabIndex: activeTab === item.id ? 0 : -1,
          'data-testid': 'cmp-tab-' + item.id,
          onClick: () => setTab(item.id),
        }, item.label))),

        error ? h(Note, { tone: 'err' }, error) : null,
        notice ? h(Note, { tone: 'ok' }, notice) : null,

        h('div', {
          className: 'cmp-body',
          id: 'cmp-panel-' + activeTab,
          role: 'tabpanel',
          'aria-labelledby': 'cmp-tab-' + activeTab,
        }, body),

        h('footer', { className: 'cmp-footer' },
          h('span', null, STR.footer.left),
          h('div', { className: 'cmp-footer-actions' },
            dirty.size ? h(Tag, { tone: 'warn' }, dirty.size + ' ' + STR.dirty) : null,
            h(Btn, {
              // 修复 10：只有真的在保存时才显示「保存中…」；忙别的操作时只是禁用。
              label: STR.save,
              loadingLabel: STR.saving,
              kind: 'primary',
              size: 'sm',
              loading: Boolean(busy && activeOp === 'save'),
              disabled: busy || dirty.size === 0,
              testid: 'cmp-save',
              onClick: save,
            }))))
    }

    function Panel(props) {
      return h(PanelBody, { ctx: props && props.ctx })
    }

    /* ------------------------------------------------------------------ 图标 -- */

    function MemoryIcon(props) {
      const size = (props && props.size) || 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'data-dsh-plugin': 'dsh-plugin-companion-memory',
        'data-dsh-part': 'sidebar-icon',
        'aria-hidden': 'true',
      },
      h('path', { d: 'M9.5 4.5c-2.8 0-5 1.7-5 4.2 0 1.2.6 2.2 1.5 2.9-.9.7-1.5 1.7-1.5 2.9 0 2.5 2.2 4.2 5 4.2.7 0 1.4-.1 2-.4.6.3 1.3.4 2 .4 2.8 0 5-1.7 5-4.2 0-1.2-.6-2.2-1.5-2.9.9-.7 1.5-1.7 1.5-2.9 0-2.5-2.2-4.2-5-4.2-.7 0-1.4.1-2 .4-.6-.3-1.3-.4-2-.4Z' }),
      h('path', { d: 'M9 9.5h6M9 13h6M9 16.5h3' }))
    }

    /* ------------------------------------------------------------------ 挂载 -- */

    const inject = ['slots', 'layout']

    function apply(ctx) {
      ensureStyle()
      const registerAll = () => {
        const stopPanel = ctx.slots.register({ name: 'main', key: PANEL_ID, inject: () => ({ ctx }) }, Panel)
        let stopIcon
        try {
          stopIcon = ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 41, label: () => STR.title }, MemoryIcon)
        } catch (error) {
          stopPanel()
          throw error
        }
        return () => {
          try { stopIcon() } catch (ignored) { /* 忽略 */ }
          try { stopPanel() } catch (ignored) { /* 忽略 */ }
        }
      }
      ctx.effect(() => {
        if (typeof ctx.slots.inject === 'function') {
          return ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => registerAll()))
        }
        return registerAll()
      }, 'companion-memory-panel: sidebar entry + main panel')
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'dsh-plugin-companion-memory'
    exports.version = VERSION
    exports.theme = 'auto'

    // 测试内省面（不影响运行时）：纯函数与 CSS 供 test/client-smoke.mjs 断言。
    exports.__ui = {
      VERSION, ROUTE, POLL_MS, CSS, STR,
      TYPE_LABELS, SOURCE_LABELS, ACTION_META,
      fmtCount, fmtBytes, fmtTime, fmtAgo, diagAlerts,
      toDraft, fieldValue, buildTabs, buildModes, modePatch, sourceLabel, typeLabel, memoriesOf, backfillText,
      pickStr, sectionOf, runtimeRows, authRows, REQUEST_TIMEOUT_MS,
    }

    return module.exports
  },
})
