# follow-me（提灯 / Lantern）— 用户意图代言算法库 / User Intent Proxy Algorithm Library

> **纯预测 + 代言算法**：分析用户 QA 对话 → 构建用户思维模型 → **LLM 模拟用户思维预测反应** → 门禁决策（该收口/该追问/该暴露）→ 目标达成评估。**不捆绑宿主**，供任意 agent/CLI/服务集成。
>
> **Pure prediction + advocacy algorithms**: analyze user QA conversations → build a user thinking model → **LLM simulates the user's thinking to predict reactions** → gate decisions (should-stop / should-question / should-expose) → goal-achievement evaluation. **Host-agnostic** — integrate from any agent/CLI/service.
>
> **Wish coding（许愿式编程）**：用户只许愿，系统代办追问、细化、审计、验收——把人类心智开销压到最低。

---

## 1. 项目定位 / Positioning

**中文**：follow-me 是一个"用户意图代言算法库"。它从用户的历史会话中学习"用户是什么样的人、怎么思考、会怎么反应"，然后在 AI 交付内容时**代替用户**判断：这个交付用户会满意吗？该放行还是该追问？该问什么？它让 AI 在用户不在场时也能按用户的真实意图工作（支撑长流程 / YOLO 自主连续工作）。

**English**: follow-me is a *user intent proxy* algorithm library. It learns "who the user is, how they think, how they would react" from their historical conversations, then **stands in for the user** when AI delivers work: would the user accept this? Should we pass, question, or expose? It enables AI to work according to the user's real intent even when the user is absent (supporting long-running / YOLO autonomous workflows).

**核心价值 / Core value**：AI 交付 → 门禁判断（方向可靠 94.4%）→ 自主决策（该停/该问/该暴露）→ 目标推进（达成率 69.8）。

---

## 2. 设计目标与哲学 / Design Goals & Philosophy

### 2.1 目标 / Goals

| 目标 | 说明 | 达成状态 |
| --- | --- | --- |
| **用户代言门禁** | AI 交付时判断"是否符合用户意图"：方向可靠判断、不确定时介入 | ✅ mis 5.6%（方向可靠 94.4%）+ fail-closed |
| **降低心智负担** | 用户只许愿，系统代替追问细化/审计/验收 | ✅ 意图声明/暴露/验收 CLI + 自主度旋钮 |
| **支撑长流程 / YOLO** | 用户不在场时自主连续工作 | ✅ 长流程实证（睡觉期间自主迭代 20+ 轮） |

**English**:

| Goal | Description | Status |
| --- | --- | --- |
| **User proxy gate** | Judge "does this delivery match user intent": reliable direction, intervene when uncertain | ✅ mis 5.6% (direction reliability 94.4%) + fail-closed |
| **Reduce cognitive load** | User only wishes; system handles questioning/refinement/audit/acceptance | ✅ intent-declaration/exposure/acceptance CLI + autonomy knob |
| **Long-running / YOLO** | Work autonomously while user is away | ✅ proven (20+ autonomous iteration rounds overnight) |

### 2.2 哲学 / Philosophy（可审计原则 / Auditable Principles）

**① 数据驱动维度 / Data-driven dimensions**：用户维度从用户语料**聚类**发现（统计词云聚类 + LLM 语义归纳 20 维），层级从维度共现图涌现——**不预设维度**（"维度得根据真实数据推导"）。V-dimensions are *clustered from user corpus* (statistical word-cloud clustering + LLM semantic induction), hierarchy emerges from a co-occurrence graph — **no preset dimensions**.

**② 数学评分，杜绝模式匹配 / Math-based scoring, no pattern matching**：追问必要性 = **EIG 信息论**（熵减 = 切半候选答案空间的能力）；痛点 = **PMI 统计关联**（与用户关切维度的共现）；回答质量 = 信息量/相关性/真实性；目标达成率 = 用户意图下推进度。硬编码正则/词表仅作冷启动种子，主体是统计与信息论。Necessity = **EIG** (entropy reduction = ability to split the candidate answer space); pain points = **PMI** (co-occurrence with user concern dimensions); answer quality = information/relevance/authenticity; goal achievement = progress under the user's intent. Hard-coded regex/word lists are cold-start seeds only.

**③ 缺口回路对齐 / Gap-loop alignment**：不对齐不是失败，是训练信号——**预测 → 暴露缺口 → 用户选择 → 更新模型**，用户 in-loop 自然对齐，会话信息越多越准。Alignment is not a pre-designed goal; it is a runtime negative-feedback loop — predict → expose gap → user choice → update model. The user in-loop aligns naturally; more conversation = more accurate.

**④ 诚实测量 / Honest measurement**：测量可信先于指标好看——锚点校准（8 锚点硬参照）、双评 κ、3-judge 多数决、train-only 画像（评估会话对模型完全陌生）。**历史教训**：v11/v16 同配置宽松 judge 差 30 分（测量噪声），指标波动主因是 judge 宽松度漂移而非模型变化。Measurement trustworthiness precedes good-looking metrics: anchor calibration (8 hard references), double-judge κ, 3-judge majority, train-only profiles (evaluation sessions fully unseen). **Lesson**: the same config scored 74.8 vs ~45 across loose judge rounds — most early "improvements" were noise.

**⑤ per-user 管线 / Per-user pipeline**：每个用户从**自己的**语料学习自己的模型（画像/维度/跳跃档案/反应统计）——发布到社区后各用户自动个性化，不写死任何用户模式。Every user learns their own model from their own corpus — fully personalized after release; no user's patterns are hard-coded.

**⑥ 失败安全 / Fail-safe**：**fail-closed**——无法预测 → 默认介入；缺口检测失败 → 默认介入；不确定 → 问用户而非硬猜放行。信息缺失类反应（发错项目/全新信息）不可预测，靠暴露兜底。**Fail-closed** — cannot predict → intervene; gap detection fails → intervene; uncertain → ask the user rather than guess-and-pass. Information-gap reactions (wrong project / brand-new info) are unpredictable and handled by exposure.

---

## 3. 架构 / Architecture

```
用户历史会话 (sessions JSONL)
  │ ① 数据清洗（GIGO：steering/注入/自动化/空回复/坏行剔除，消息级去重）
  ▼
用户模型 / User Model
  ├─ 8 层画像（语言风格→目的→约束→思考逻辑→价值观→身份→假设→元模式）
  ├─ 语义维度（数据驱动聚类 20+）+ 维度共现图层级（hub/mid/surface）
  ├─ 批判档案（用户痛点：测试覆盖/审计缺失/验收标准…）
  ├─ 跳跃推理链（元层跳转/话题跳跃/行为切换/冒烟测试反馈）
  └─ 反应统计（accept/guidance/adversarial 率、领域分布、acceptPrior）
  ▼
预测器 / Predictor（LLM 模拟用户思维）
  ├─ 画像维度激活 → 信息量评估 → 思维模拟三步推理
  ├─ 元层跳转优先（method-critique/process-challenge/tool/new-directive/design-philosophy）
  ├─ 话题跳跃 + 候选（"会跳向 X，最可能为 A/B"）
  ├─ 停机判断（该收口）+ 收口模式（接受+追加指令，非纯接受）
  └─ 痛点方向 + 具体点候选（批判档案 + relatedHistory）
  ▼
代言门禁 / Proxy Gate
  ├─ action: stop（收口）/ question（追问痛点）/ expose（暴露让用户选）
  ├─ requireExposure（低置信强制暴露 + 探针 10% + 介入地板）
  └─ fail-closed（不确定 → 介入）
  ▼
测量 / Measurement（4 维评分）
  match（话题对齐）· followup（追问质量）· answer（回答可靠）· goalAchievement（目标达成率）
```

---

## 4. 快速开始 / Quick Start

```bash
npm install follow-me
```

```js
const { buildProfile, predictReaction, gateDecision, goalAchievement } = require('follow-me');

// 1. 构建用户模型（per-user，从用户历史会话学习）
// 1. Build the user model (per-user, from the user's historical sessions)
const profile = buildProfile('/path/to/user/sessions');

// 2. 预测用户对交付的反应（LLM 模拟用户思维）
// 2. Predict the user's reaction to a delivery (LLM simulates the user's thinking)
const reaction = predictReaction({
  producer: '完成重构，128/128 测试全绿',
  profile,
  llm: true,   // 返回 llmInput 行 → 宿主送 LLM 模拟 → 回读
});

// 3. 代言门禁决策（该停/该问/该暴露）
// 3. Proxy gate decision (stop / question / expose)
const gate = gateDecision({ producer: '完成重构，128/128 测试全绿', profile });

// 4. 目标达成评估（追问/收口对用户目标的推进度）
// 4. Goal-achievement evaluation (how much a question/close advances the user's goal)
const ga = goalAchievement({
  producer: '完成重构',
  predictedIntent: reaction.predictedIntent,
  reply: '测试覆盖够了吗？补 E2E',
  llm: true,   // 返回 judge-input 行 → 宿主送 LLM judge → 回读
});
```

CLI 便捷入口 / CLI shortcut: `npx follow-me demo`（运行自检 / runs the self-check suite）。

---

## 5. API 参考 / API Reference

### `predictReaction(input)` → 预测用户反应 / Predict user reaction

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `producer` | string | 当前代理产出文本（current agent delivery text） |
| `sessionContext` | string | 会话历史（此前轮次，reference only） |
| `profile` | object | `buildProfile()` 产物（省略=冷启动 / cold start） |
| `ctx` | object | `{advSeen, guidSeen, stage}` 会话内状态 |
| `llm` | boolean | true 时附加 `llmInput`（predict-input 行，送 LLM 模拟思维） |

返回 / Returns：`{intentCategory, confidence, predictedIntent, requireExposure, infoScore, painPointCandidates, llmInput?}`
类别 / Categories：`accept / minor-change / major-change / reject / guidance`（追问/引导）。

### `gateDecision(input)` → 代言门禁决策 / Proxy gate decision

输入同上 + `autonomyLevel`。返回 / Returns：

```
{
  shouldStop,            // 该收口（完整可验收 + 无未决关切）/ should close
  action: 'stop'|'question'|'expose',
  question,              // 应追问的痛点方向（批判档案/候选）/ question direction
  painPointCandidates,   // 候选（方向+最可能具体点）/ candidates
  exposeOptions,         // 暴露选项（二选一+逃生口）/ expose options
  requireExposure,       // 低置信强制暴露 / 探针（每任务≥1）/ forced exposure
  metaJump, behaviorSwitch,
}
```

### `goalAchievement(input)` → 目标达成评估 / Goal-achievement evaluation

两种模式 / Two modes：

- **数学评分**（默认 / default）：EIG 必要性 × 痛点 PMI × 回答质量 → `{score, verdict: advancing|partial|not-advancing, math}`
- **LLM judge**（`llm: true`）：返回 judge-input 行（宿主送 LLM 评 matchScore/followupScore/answerExpectationScore/goalAchievementScore 四维）

### `buildProfile(sessionsDir, opts)` → 用户模型构建 / User model build

```
{ summaryText, reactionStats, taste, acceptPrior,
  dimensions, profile8L, dimLayers, nb, cleaning }
opts: { includeUnobservable=true, trainOnlyCutoffTs?, seedSignals? }
```

---

## 6. 效果指标（诚实版 / Honest Metrics, v27）

```
方向错误率 mis 5.6%（方向可靠度 94.4%）· Direction error 5.6% (reliability 94.4%)
目标达成率 69.8 · Goal-achievement 69.8
意图一致性均值 66.6（4 维多数决）· Consistency mean 66.6 (4-dim majority)
consistent 25% · n=72（验证组 12 会话）
```

**测量协议标注 / Measurement protocol**：anchors-v2（8 锚点硬参照）+ 3-judge 多数决（2-judge 一致率 88%）+ train-only 画像（验证会话对模型陌生）+ 评分公式修正（非追问预测不结构性压分）。

**98% 思维匹配率** = 数据充分后的长期目标（roadmap），v0.1 达到方向可靠 94.4%——**98% thinking-match is a long-term goal after sufficient data; v0.1 reaches 94.4% direction reliability**.

---

## 7. 测量协议（可审计性 / Auditability）

> 审计者可以按此协议独立复核任何指标。

1. **训练-验证分离 / Train-validation split**：`buildProfile(train)`——画像/链/统计只用切分点之前的会话（train-only），验证组会话对模型完全陌生。同源偏差曾使分数虚高约 2.6 分。
2. **锚点校准 / Anchor calibration**：8 锚点硬参照（A1 逐字≈85 / A2 方向对话题偏≈62 / A3 方向错≈38 / …），judge 每次打分先对照锚点；verdict 机械映射（>80 consistent / 50-80 partially / <50 misaligned）。
3. **双评 κ 历史 / Double-judge κ history**：自由裁量 κ=-0.01（失效）→ 8 锚点+verdict 硬化 κ=0.24（部分可靠）→ **3-judge 多数决 100% 收敛**（每样本有明确多数，边界带分数精度残余）。
4. **3-judge 多数决 / Majority protocol**：每样本 2 独立 judge（一致率 84-96%），分歧样本第 3 judge 打破平局；verdict=多数决，consistency=保守低值。
5. **评分公式 / Scoring formula（4 维）**：`consistency = 0.45·match + 0.25·followup + 0.15·answer + 0.15·goalAchievement`；非追问预测 `0.75·match + 0.25·goal`。

---

## 8. 迭代历史与决策链 / Iteration History & Decision Chain

> 审计者可追溯每个关键决策（详见 VERIFICATION.md §7-12 与 git 历史）。

| 版本 | 关键决策 / Key decision | 结果 / Result |
| --- | --- | --- |
| v9-v10 | 数据清洗（GIGO）、judge 输入污染修复 | 单模板 → 真实语义预测 |
| v11-v13 | **测量稳定化**：同配置差 30 分 → 锚点协议 | 真实基线 58.6/21.3% |
| v14-v16 | 微调负收益确认 → 回退基线 | 平台期信号 |
| v18 | **扩训练数据**（524→979 clean，保留 unobservable） | 58.6 → 69.5（+11 分） |
| v22 | 话题跳跃建模（mis 归因：跳向全新主题 8/12） | mis 14.8 → 10.2% |
| v23 | 跳跃候选话题 | mis 10.2 → 6.7% |
| v24 | train-only 诚实基线 + 冒烟测试反馈建模 | 65.5/8.6%（诚实） |
| v25-v26 | **追问有效度**：停机判断 + 收口模式（接受+追加） | 66.7/6.3% |
| v27 | **方向+候选推广**（痛点方向+最可能具体点） | **mis 5.6% / 目标达成率 69.8** |

---

## 9. 诚实边界 / Honest Limitations

- **信息缺失类不可预测**：发错项目/全新信息/新指令——预测器不硬猜，靠 `requireExposure` 暴露兜底（fail-closed）。Information-gap reactions are unpredictable; exposure handles them (fail-closed).
- **验证组仅 12 会话**（n=72）：评估代表性有限，指标有 ±2-3 分不确定性。Validation set is only 12 sessions — limited representativeness.
- **单用户验证**：per-user 管线设计，跨用户泛化待社区数据。Single-user validation; cross-user generalization needs community data.
- **中文为主**：语料为中文会话，词云/正则种子偏中文；英文语料需自建档案。Corpus is Chinese; English users should rebuild profiles.
- **LLM 模式依赖宿主**（`llm: true`）：judge/predict 协议文件见 `docs/judge-template.md`，宿主负责 LLM 调用。LLM modes require host-provided LLM calls.
- **98% 思维匹配率**：数据充分后的长期 roadmap，非 v0.1 承诺。98% thinking-match is a long-term roadmap goal, not a v0.1 promise.

---

## 10. 许可证 / 贡献 / 文档索引 / License · Contributing · Docs

- **License**：MIT（LICENSE）
- **文档 / Docs**：
  - `DESIGN.md` — 设计文档（四层意图模型/缺口回路/分层架构）
  - `REQUIREMENTS.md` — 需求 v0.2（FR-01..21/多角色审计裁决/YAGNI）
  - `VERIFICATION.md` — 审计链（测量稳定化/扩数据/追问有效度/诚实指标）
  - `IMPLEMENTATION.md` — 实现记录（模块/自检/迭代轮）
  - `docs/judge-template.md` — LLM judge 协议（锚点/三维+目标达成）
- **贡献 / Contributing**：提交 PR 前运行 `node demo.js`（全自检）+ 报告指标变更时附带测量协议标注（锚点版本/judge 数/train-only）。
- **示例 / Examples**：`examples/basic-host.js`（宿主 4 事件集成）/ `examples/` 更多。

---

MIT © Nuctori
