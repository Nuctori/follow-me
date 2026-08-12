# follow-me（提灯 / Lantern）— 用户意图代言算法库

> 纯预测 + 代言算法：分析用户 QA 对话 → 构建用户思维模型 → **LLM 模拟用户思维预测反应** → 门禁决策（该收口/该追问/该暴露）→ 目标达成评估。**不捆绑宿主**，供任意 agent/CLI/服务集成（wish coding：用户许愿，系统代办）。

## 快速开始

```bash
npm install follow-me
```

```js
const { buildProfile, predictReaction, gateDecision, goalAchievement } = require('follow-me');

// 1. 构建用户模型（per-user 管线，从历史会话学习）
const profile = buildProfile('/path/to/user/sessions');

// 2. 预测用户反应（LLM 模拟用户思维）
const reaction = predictReaction({
  producer: '完成重构，128/128 测试全绿',
  profile,
  llm: true,          // 返回 llmInput 行 → 送 LLM 模拟 → 回读
});

// 3. 代言门禁决策（该停/该问/该暴露）
const gate = gateDecision({ producer: '完成重构，128/128 测试全绿', profile });

// 4. 目标达成评估（追问/收口对用户目标的推进度）
const ga = goalAchievement({
  producer: '完成重构',
  predictedIntent: reaction.predictedIntent,
  reply: '测试覆盖够了吗？补 E2E',
  llm: true,          // 返回 judge-input 行 → 送 LLM judge → 回读
});
```

## API 参考

### `predictReaction(input)` → 预测用户反应

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `producer` | string | 当前代理产出文本 |
| `sessionContext` | string | 会话历史（此前轮次） |
| `profile` | object | `buildProfile()` 产物（省略=冷启动） |
| `ctx` | object | `{advSeen, guidSeen, stage}` 会话内状态 |
| `llm` | boolean | true 时附加 `llmInput`（predict-input 行，送 LLM 模拟思维） |

返回 `{intentCategory, confidence, predictedIntent, requireExposure, infoScore, painPointCandidates, llmInput?}`
类别：`accept / minor-change / major-change / reject / guidance`。

### `gateDecision(input)` → 代言门禁决策

输入同上 + `autonomyLevel`。返回：

```
{
  shouldStop,            // 该收口（完整可验收 + 无未决关切）
  action: 'stop'|'question'|'expose',
  question,              // 应追问的痛点方向（批判档案/候选）
  painPointCandidates,   // 候选（方向+最可能具体点）
  exposeOptions,         // 暴露选项（二选一+逃生口）
  requireExposure,       // 低置信强制暴露 / 探针（每任务≥1）
  metaJump, behaviorSwitch,
}
```

### `goalAchievement(input)` → 目标达成评估

两种模式：

- **数学评分**（默认）：EIG 必要性 × 痛点 PMI × 回答质量 → `{score, verdict: advancing|partial|not-advancing, math}`
- **LLM judge**（`llm: true`）：返回 judge-input 行（宿主送 LLM 评 matchScore/followupScore/answerExpectationScore/goalAchievementScore）

### `buildProfile(sessionsDir, opts)` → 用户模型构建

```
{ summaryText, reactionStats, taste, acceptPrior,
  dimensions, profile8L, dimLayers, nb, cleaning }
opts: { includeUnobservable=true, trainOnlyCutoffTs?, seedSignals? }
```

## 算法架构

```
会话 JSONL → 数据清洗（GIGO：steering/注入/重复剔除）
  → 8 层用户画像（语言风格→目的→约束→思考逻辑→价值观→身份→假设→元模式）
  → 语义维度（数据驱动聚类）+ 维度共现图层级（hub/mid/surface）
  → 批判档案（用户痛点）+ 跳跃推理链（元层跳转/话题跳跃/行为切换）
  → LLM 模拟用户思维（predictReaction）
  → 门禁决策（停机判断/追问方向/暴露兜底）
  → 目标达成评估（4 维：match/followup/answer/goalAchievement）
```

测量协议：anchors-v1 锚点校准 + 3-judge 多数决 + EIG/PMI 数学评分（杜绝模式匹配）。

## 效果指标（v27，3-judge 多数决）

```
方向错误率 mis 5.6%（方向可靠度 94.4%）· 目标达成率 69.8
意图一致性均值 66.6 · consistent 25%
评估协议：train-only 画像 + 锚点校准 + 3-judge 多数决（2-judge 一致率 88%）
```

## 集成示例（宿主 4 事件）

```js
const { Lantern } = require('follow-me');
const lantern = new Lantern({ dataDir: './data' });
lantern.emit({ type: 'task-start', goal: '重构模块', acceptance: ['测试全绿'], confirmed: true });
const cp = lantern.emit({ type: 'checkpoint', topic: '完成重构，128/128' });   // → 预测+暴露
lantern.emit({ type: 'user-choice', prediction: cp.prediction, label: 'minor-change' });
lantern.emit({ type: 'deliverable-done', accepted: true, acceptanceItems: ['测试全绿'] });
```

完整示例见 `examples/basic-host.js`。CLI 便捷入口：`npx follow-me demo`。

## 诚实边界

- 信息缺失类反应（发错项目/全新信息）不可预测——靠 `requireExposure` 暴露兜底（fail-closed，不确定时问用户而非硬猜）
- 98% 思维匹配率为数据充分后的长期目标；v0.1 达到方向可靠度 94.4%
- 单用户验证（per-user 管线），多用户泛化待社区数据
- LLM 模式（`llm: true`）需要宿主提供 LLM 调用（judge/predict 协议文件见 `docs/judge-template.md`）

## License

MIT
