# follow-me（提灯 / Lantern）— 用户意图代言算法库

> **纯预测 + 代言算法**：分析用户 QA 对话 → 构建用户思维模型 → **LLM 模拟用户思维预测反应** → 门禁决策（该收口/该追问/该暴露）→ 目标达成评估。**不捆绑宿主**，供任意 agent/CLI/服务集成。
>
> **Wish coding（许愿式编程）**：用户只许愿，系统代办追问、细化、审计、验收——把人类心智开销压到最低。

---

## 1. 项目定位

follow-me 是一个"用户意图代言算法库"。它从用户的历史会话中学习"用户是什么样的人、怎么思考、会怎么反应"，然后在 AI 交付内容时**代替用户**判断：这个交付用户会满意吗？该放行还是该追问？该问什么？它让 AI 在用户不在场时也能按用户的真实意图工作（支撑长流程 / YOLO 自主连续工作）。

**核心价值**：AI 交付 → 门禁判断（方向可靠 94.4%，LLM 模拟路径——见 §6）→ 自主决策（该停/该问/该暴露）→ 目标推进（达成率 69.8）。

---

## 2. 设计目标与哲学

### 2.1 目标

| 目标 | 说明 | 达成状态 |
| --- | --- | --- |
| **用户代言门禁** | AI 交付时判断"是否符合用户意图"：方向可靠判断、不确定时介入 | ✅ mis 5.6%（方向可靠 94.4%，LLM 路径）+ fail-closed |
| **降低心智负担** | 用户只许愿，系统代替追问细化/审计/验收 | ✅ 意图声明/暴露/验收 CLI + 自主度旋钮 + **自主度自动调节 = f(缺口率) + 缺口率收敛趋势（v28）** |
| **支撑长流程 / YOLO** | 用户不在场时自主连续工作 | ✅ 长流程实证（睡觉期间自主迭代 20+ 轮）+ 运行时回路闭合（用户选择 → 模型更新 → 缺口减少） |

### 2.2 哲学（可审计原则）

**① 数据驱动维度**：用户维度从用户语料**聚类**发现（统计词云聚类 + LLM 语义归纳 20 维），层级从维度共现图涌现——**不预设维度**（"维度得根据真实数据推导"）。

**② 数学评分，杜绝模式匹配**：追问必要性 = **EIG 信息论**（熵减 = 切半候选答案空间的能力）；痛点 = **PMI 统计关联**（与用户关切维度的共现）；回答质量 = 信息量/相关性/真实性；目标达成率 = 用户意图下推进度。硬编码正则/词表仅作冷启动种子，主体是统计与信息论。

**③ 缺口回路对齐**：不对齐不是失败，是训练信号——**预测 → 暴露缺口 → 用户选择 → 更新模型**，用户 in-loop 自然对齐，会话信息越多越准。

**④ 诚实测量**：测量可信先于指标好看——锚点校准（8 锚点硬参照）、双评 κ、3-judge 多数决、train-only 画像（评估会话对模型完全陌生）。**历史教训**：v11/v16 同配置宽松 judge 差 30 分（测量噪声），指标波动主因是 judge 宽松度漂移而非模型变化。

**⑤ per-user 管线**：每个用户从**自己的**语料学习自己的模型（画像/维度/跳跃档案/反应统计）——发布到社区后各用户自动个性化，不写死任何用户模式。

**⑥ 失败安全**：**fail-closed**——无法预测 → 默认介入；缺口检测失败 → 默认介入；不确定 → 问用户而非硬猜放行。信息缺失类反应（发错项目/全新信息）不可预测，靠暴露兜底。

---

## 3. 架构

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

## 4. 快速开始

```bash
npm install follow-me
```

```js
const { buildProfile, predictReaction, gateDecision, goalAchievement } = require('follow-me');

// 1. 构建用户模型（per-user，从用户历史会话学习）
const profile = buildProfile('/path/to/user/sessions');

// 2. 预测用户对交付的反应（LLM 模拟用户思维）
const reaction = predictReaction({
  producer: '完成重构，128/128 测试全绿',
  profile,
  llm: true,   // 返回 llmInput 行 → 宿主送 LLM 模拟 → 回读
});

// 3. 代言门禁决策（该停/该问/该暴露）
const gate = gateDecision({ producer: '完成重构，128/128 测试全绿', profile });

// 4. 目标达成评估（追问/收口对用户目标的推进度）
const ga = goalAchievement({
  producer: '完成重构',
  predictedIntent: reaction.predictedIntent,
  reply: '测试覆盖够了吗？补 E2E',
  llm: true,   // 返回 judge-input 行 → 宿主送 LLM judge → 回读
});
```

CLI 便捷入口：`npx follow-me demo`（运行自检）。

---

## 5. API 参考

### `predictReaction(input)` → 预测用户反应

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `producer` | string | 当前代理产出文本 |
| `sessionContext` | string | 会话历史（此前轮次，reference only） |
| `profile` | object | `buildProfile()` 产物（省略=冷启动） |
| `ctx` | object | `{advSeen, guidSeen, stage}` 会话内状态 |
| `llm` | boolean | true 时附加 `llmInput`（predict-input 行，送 LLM 模拟思维） |

返回：`{intentCategory, confidence, predictedIntent, requireExposure, infoScore, painPointCandidates, llmInput?}`
类别：`accept / minor-change / major-change / reject / guidance`（追问/引导）。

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

- **数学评分**（默认）：EIG 必要性（per-user EIG 表，来自 `profile.eigTable`）× 痛点共现 × 回答质量 → `{score, verdict: advancing|partial|not-advancing, math}`。无 EIG 表（冷启动）时 necessity = 0——诚实为 0，不硬猜。
- **LLM judge**（`llm: true`）：返回 judge-input 行（宿主送 LLM 评 matchScore/followupScore/answerExpectationScore/goalAchievementScore 四维）

### `buildProfile(sessionsDir, opts)` → 用户模型构建

```
{ summaryText, reactionStats, taste, acceptPrior,
  dimensions, profile8L, dimLayers, nb, eigTable, cleaning }
opts: { includeUnobservable=true, trainOnlyCutoffTs?,
        dimensionsFile?, profile8LFile?, dimGraphFile?, critiqueFile? }
```

`nb`（朴素贝叶斯分类器）、`eigTable`（追问必要性表）、`taste`、`dimensions` 全部**从该用户自身会话学习**——未显式经 `opts.*File` 传入时不加载任何预设档案。

---

## 6. 效果指标（诚实版，v27）

> **两条路径必须分列**：头条指标来自 **LLM 模拟路径**（宿主 LLM + per-user 档案）；库自身的**确定性路径**（无 LLM）精度见 6.2，不得引用 94.4%。

### 6.1 LLM 模拟路径（外部 LLM 模拟用户思维 + per-user 档案）

```
方向错误率 mis 5.6%（方向可靠度 94.4%）
目标达成率 69.8
意图一致性均值 66.6（4 维多数决）
consistent 25% · n=72（验证组 12 会话）
```

**测量协议标注**：anchors-v2（8 锚点硬参照）+ 3-judge 多数决（2-judge 一致率 84%，Fleiss κ=0.31——"多数决 100% 收敛"指 verdict 收敛，非 judge 完全一致）+ train-only 画像（验证会话对模型陌生）+ 评分公式修正（非追问预测不结构性压分）+ 测量不确定性 **±2.4 分（mean）/ ±5.4pp（mis）**。

### 6.2 确定性路径（库自身 `predictReaction`，无 LLM）

冷启动关键词打分 + per-user 朴素贝叶斯（`buildProfile` 从用户自身语料训练：2-gram/会话状态特征、χ² 词表选择）。回测（walk-forward）主门 advGuid 形式通过，但 **accept 退化**：passAcc=0、恒猜追问、accuracy 靠验证组追问占比（VERIFICATION.md §4 R-1/R-2）。确定性路径是 fail-closed 门禁的快速通道，精度受限于统计特征承载的信息量，跨用户泛化待社区数据。

### 6.3 诚实定位

- 94.4% 依赖宿主 LLM 调用 + per-user 档案（维度/8 层画像/批判档案）；`llm:false` 时库不产生该精度。
- **98% 思维匹配率** = 数据充分后的长期 roadmap，非 v0.1 承诺。

---

## 7. 测量协议（可审计性）

> 审计者可以按此协议独立复核任何指标。

1. **训练-验证分离**：`buildProfile(train)`——画像/链/统计只用切分点之前的会话（train-only），验证组会话对模型完全陌生。同源偏差曾使分数虚高约 2.6 分。
2. **锚点校准**：8 锚点硬参照（A1 逐字≈85 / A2 方向对话题偏≈62 / A3 方向错≈38 / …），judge 每次打分先对照锚点；verdict 机械映射（>80 consistent / 50-80 partially / <50 misaligned）。
3. **双评 κ 历史**：自由裁量 κ=-0.01（失效）→ 8 锚点+verdict 硬化 κ=0.24（部分可靠）→ **3-judge 多数决 100% 收敛**（每样本有明确多数，边界带分数精度残余；最终 Fleiss κ=0.31——弱到中等一致，"收敛"指 verdict 而非 judge 完全一致）。
4. **3-judge 多数决**：每样本 2 独立 judge（一致率 84-96%），分歧样本第 3 judge 打破平局；verdict=多数决，consistency=保守低值。
5. **评分公式（4 维）**：`consistency = 0.45·match + 0.25·followup + 0.15·answer + 0.15·goalAchievement`；非追问预测 `0.75·match + 0.25·goal`。

---

## 8. 迭代历史与决策链

> 审计者可追溯每个关键决策（详见 VERIFICATION.md §7-12 与 git 历史）。

| 版本 | 关键决策 | 结果 |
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
| v28 | **回路闭合**：自主度自动调节=f(缺口率，滞回 3×<0.2 升档/1×>0.4 降档) + per-user EIG 表 + 无参重训 | 特性版；指标仍为 v27 测量值（§6），待 v29 实证 |

---

## 9. 诚实边界

- **信息缺失类不可预测**：发错项目/全新信息/新指令——预测器不硬猜，靠 `requireExposure` 暴露兜底（fail-closed）。
- **验证组仅 12 会话**（n=72）：评估代表性有限，指标有 ±2-3 分不确定性。
- **单用户验证**：per-user 管线设计，跨用户泛化待社区数据。
- **中文为主**：语料为中文会话，词云/正则种子偏中文；英文语料需自建档案。
- **LLM 模式依赖宿主**（`llm: true`）：judge/predict 协议文件见 `docs/judge-template.md`，宿主负责 LLM 调用。94.4% 方向可靠度即在该路径上测得。
- **确定性路径（无 LLM）**：关键词冷启动 + per-user 朴素贝叶斯。fail-closed 但方向弱（回测 accept 退化、passAcc=0）——定位为门禁快速通道，非高精度预测器。
- **98% 思维匹配率**：数据充分后的长期 roadmap，非 v0.1 承诺。

---

## 10. 许可证 · 贡献 · 文档索引

- **License**：MITNC-1.0（LICENSE）
- **文档**：
  - `DESIGN.md` — 设计文档（四层意图模型/缺口回路/分层架构）
  - `REQUIREMENTS.md` — 需求 v0.2（FR-01..21/多角色审计裁决/YAGNI）
  - `VERIFICATION.md` — 审计链（测量稳定化/扩数据/追问有效度/诚实指标）
  - `IMPLEMENTATION.md` — 实现记录（模块/自检/迭代轮）
  - `docs/judge-template.md` — LLM judge 协议（锚点/三维+目标达成）
- **贡献**：提交 PR 前运行 `node demo.js`（全自检）+ 报告指标变更时附带测量协议标注（锚点版本/judge 数/train-only）。
- **示例**：`examples/basic-host.js`（宿主 4 事件集成）/ `examples/` 更多。
- **English docs**: [README.md](README.md)

---

MITNC-1.0 © Nuctori
