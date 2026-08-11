# FIX-PLAN.md — 提灯测量系统修复 + v8 评估执行计划

> 依据：BASELINE.md §4/§6 + diagnostics/diag-math.md + diag-eval.md + diag-prod.md（只读诊断，未改源码）。
> 范围约束：**只实现诊断内已给出的修正，不引入诊断之外的新设计**。每项均标注诊断出处。
> 基线（已实测复核，2026-08 快照）：compositeMean=0.479 / matched=103（虚高，含 3 无 judge 行）/ noJudge=3 / answerQuality.empty=30 / necessityMean=0.084 / v8 predict-output 102 行（缺 a260b62c）/ judge-output-v7 101 行 / v3 基线 79.6/8.4%（IMPLEMENTATION.md:478）。
> 关键顺序：**先修测量（P0-1..P1-2），再跑 v8 judge（P0-3）**——坏尺子不能量新结果（BASELINE §6）。

---

## 一、本轮修复计划（按优先级）

### P0-1. EIG 数学重定义（diag-math §1，P0）

**问题**：`eigScore`（src/scoremath.js:56-91）把"实质回应率 p 的二分类熵"当 EIG——问题文本不参与计算（参数 `_questionText` 未用）；RAG 历史 p→1 使取值集合退化为 {0, 0.92}（无梯度）；无历史默认 p=0.5→EIG=1 方向存疑。实测 33 条 guidance 中 30 条 eig=0，necessityMean=0.084，necessity 维度无判别力。

**修复方案**（diag-math §1「可计算实现」1-5，照单执行）：

1. **新增 `learnQuestionEIG(pairs, opts)`（src/scoremath.js）**：
   - 答案类空间 Y = `labelUserReply` 输出类 {accept, minor-change, major-change, reject, missing-info, no-response}（复用 src/extractor.js:143；**no-response 必须保留为答案类**——diag-math §2a 明示空回应是区分追问类型的信息）。
   - 追问类型 t(q) = 排序去重 `extractKeywords(q)` 的 join("|")；无关键词 → `"generic"`。学习侧与评分侧共用同一 type 空间。
   - 条件分布：对每个 pair，`y = labelUserReply(pair.reply)`（unobservable → no-response），`t = t(pair.topic)`；`P(y|t) = count(t,y)+α / (count(t)+α·K)`，Laplace α=1；边际 `P(y)` 用经验计数（无平滑）。
   - EIG_norm(t) = (H(P(y)) − H(P(y|t))) / H(P(y))，H 为 Shannon 熵（log2）；负值 clamp 到 0。
   - 返回表结构 `{n, marginal: {y:count}, types: {typeKey: {y:count}}}`（存计数不存预计算 EIG，可审计可重算）。
2. **重写 `eigScore(questionText, opts)`（src/scoremath.js:56-91）**：改为查表——`t = t(questionText)`，查 `opts.eigTable.types[t]` 算 EIG_norm；**表缺失/类型未见 → EIG=0（不推荐追问）**（替换 p=0.5→1 默认，diag-math §1-4）。返回 `{eig, basis}`；保留 `eig∈[0,1]` 契约，`p` 字段删除（不再有意义）。
3. **学习接线（src/backtest.js runBacktest train 段 ~:481）**：`learnNaiveBayes(train)` 旁调用 `learnQuestionEIG(train)`，表写入 `outputs/question-eig-table.json`（原子写 temp+rename，复用 store.js 模式）。仅 train 段学习（防泄漏，与 nb 一致）。
4. **评分接线（run-backtest-real.js --score，~:171）**：读 `outputs/question-eig-table.json`（不存在不报错 → 冷启动全 EIG=0），传入 `evaluatePredictions(merged, {concerns, eigTable})`；`evaluatePredictions`（scoremath.js:241）内 `eigScore(qText, {eigTable})` 替换 `eigScore(qText, historyOf(r))`。
5. **demo.js:1080-1104 自检按新定义重写**（diag-math §5 随改）：合成 20 个带标签 pairs 调 `learnQuestionEIG`，断言：① 确定型 type（某 type 回答恒 accept）EIG_norm=1；② 与边际同分布 type EIG_norm=0；③ 冷启动（无表）`eigScore` 返回 0；④ EIG_norm∈[0,1] 且负值 clamp。painPoint 断言（:1096-1102）不动。

**实现位置**：src/scoremath.js（新增 learnQuestionEIG + 重写 eigScore + evaluatePredictions 签名）、src/backtest.js（train 段）、run-backtest-real.js（--score 读表）、demo.js（自检段）。
**预计工作量**：3-4 小时。
**验证方式**：`node demo.js` 评分数学段 PASS；`node run-backtest-real.js` 默认模式产出 question-eig-table.json（n=82=train 数）；`node run-backtest-real.js --score` 报告 necessity 取值集合 ≥3 个不同值且 necessityMean ≥ 0.15（基线 0.084）。

---

### P0-2. answerQuality 空值处理 + match 空值 0 分修复 + 版本字段（diag-math §2a P0、BASELINE §4①/§6-2）

**问题**：① 30/103 行 reply 空（27 条 judge-input-v7 真空 + 3 行无 judge 输入）quality=0 仍按 weight=0.4 计入聚合 → mean 0.358 vs 非空 0.506、weightedGuidanceMean 被压（diag-math §2a）；② scoremath.js:249 `Number.isFinite(Number(r.consistency))` 把 `null`/`""` 变 0 → 3 行无 judge 输出以 match=0 计入，matched=103 虚高（BASELINE §4①）；③ --score 报告无版本字段，v7/v8 产物混并不可识别（BASELINE §4①③）。

**修复方案**：

1. **空 reply → weight=0 且剔除出全部聚合**（diag-math §2a）：
   - scoremath.js evaluatePredictions（:254-255）：`weight = aq.flags.includes("empty") ? 0 : Math.round((0.4 + 0.6 * aq.quality) * 100) / 100`；输出行加 `excluded: weight === 0` 标记。
   - run-backtest-real.js --score：`compositeMean`、`weightedGuidanceMean`、`byInfoLevel` 三个聚合分母排除 `weight === 0` 行；`empty` 计数保留为数据质量统计；新增对账字段 `{included, excludedEmpty, excludedNoJudge}`。
   - **剔除仅限评分聚合**；EIG 学习的回答分布保留 no-response 类（见 P0-1，diag-math §2a 明示）。
2. **match 空值修复**（BASELINE §6-2①，scoremath.js:249 1 行）：`const match = typeof r.consistency === "number" && Number.isFinite(r.consistency) ? r.consistency / 100 : null;`——缺失 judge 行 match=null 且从 matched/均值排除（`match===null` 分支现可真正触发，guidance 行 fallback 到 value）。
3. **报告版本字段**（BASELINE §6-2③）：score-report 新增 `inputs: {predictInput, predictFiles[], judgeFiles[], judgeInputFile}`（实际路径）与派生的 `versions: {pred: "v7"|"v8"|"mixed", judge: "v7"|"v8"|"mixed"}`（按文件名匹配）。v8 轮产出须存为 `score-report-v8.json`（与 v7 默认产物区分，diag-eval §5 明示 0.479 不可引用为 v8 指标）。

**实现位置**：src/scoremath.js:249/:254-255、run-backtest-real.js:171-219。
**预计工作量**：1 小时。
**验证方式**：--score 报告 `matched` 不再含无 judge 行（= 100 或与 noJudge 对账）；`compositeMean(排除空行) > compositeMean(含空行)`；`excludedEmpty=30`（当前快照）且 `included + excludedEmpty + excludedNoJudge = total`；报告含 inputs/versions 字段。

---

### P0-3. 评估分层报告（diag-eval §1.3-2/3/5 + BASELINE §4②）

**问题**：103 行仅覆盖 12 会话、top3 占 66%——单一 micro 均值被长会话主导；unobservable 无单列；画像-评估同源偏差无可见性（diag-eval §1.1-1.2）。

**修复方案**（可见性先行；train-only 重建推迟，见 §二-3）：

1. **按会话分层**（diag-eval §1.3-3）：--score 报告新增 `bySession: {sessionId: {n, compositeMean}}`，**n≥5 才报均值**，n<5 只报计数。
2. **双口径**（diag-eval §1.3-2）：`microMean` = 现 pair 加权 compositeMean；`macroMean` = 12 会话等权均值（n≥5 的会话）；新增 `macroMicroDelta`，**delta > 5 分（0.05）时报告须带解释字段**（如"top 会话主导"）。
3. **unobservable 单列**（diag-eval §1.3-5）：报告 `unobservableCount`（weight=0 行数）与 `observableRate`（1 − unobservable/total）两个数；judge 门统计只算可观测行。
4. **byInfoLevel 排除空行**：现有 low/mid/high 分层（run-backtest-real.js:179-187）改为排除 weight=0 行后重算（diag-math §2a：空行剔除出全部聚合）。

**实现位置**：run-backtest-real.js --score 报告段（:179-219）。
**预计工作量**：1.5 小时。
**验证方式**：报告含 bySession（n≥5 会话数 ≥8）、macroMicroDelta（>0.05 有解释）、unobservableCount/observableRate、byInfoLevel 各层 n 与 excluded 对账一致。

---

### P0-4. v8 完整评估执行（diag-eval §3 + BASELINE §6-1 + IMPLEMENTATION.md:491）

**问题**：predict-output-v8-part1/2.jsonl 已就绪（102 行，guidance 54.9% / accept 2.9%，questionHint 76/102），**judge-output-v8 不存在**；当前 judge 评的是 v7 预测（63.1/31.6% vs v3 79.6/8.4%），v8 校准修复（questionHint 抑制）未经门验证；judge-input-v7 27/101 空 reply 行仍被打分（无真值评分，diag-eval §1.1）。

**执行步骤**（前置：P0-1/2/3、P1-1/2 合入且 demo PASS）：

1. **生成 judge-input-v8**：改 run-backtest-real.js --judge 模式——`emitJudgeInput` 跳过 reply 为空的行（diag-eval §2.2-2c：空 reply 不送 judge，标记 unjudgeable 计入 unobservable），打印跳过计数；产物复制为 `outputs/judge-input-v8.jsonl` + 被跳过行清单 `outputs/judge-unjudgeable-v8.jsonl`（id 清单）。
2. **快照一致性检查**（diag-eval §5 残余风险）：比对 judge-input-v8 与 predict-output-v8 的 id 重叠数；**重叠 < 90 视为会话目录已漂移，停止并上报**（不盲跑 judge）。
3. **LLM judge 轮**：按 FR-21 协议（IMPLEMENTATION.md:245-258，单维 consistency 0-100 + verdict + mismatchDims，与 judge-output-v7 同 rubric）对 judge-input-v8 逐行评判，分 2 批输出 `outputs/judge-output-v8-part1/2.jsonl`。成本 ≈100 次评分。
4. **v8 评分**：`node run-backtest-real.js --score --po outputs/predict-output-v8-part1.jsonl,outputs/predict-output-v8-part2.jsonl --jo outputs/judge-output-v8-part1.jsonl,outputs/judge-output-v8-part2.jsonl` → 报告存 `outputs/score-report-v8.json`（含 P0-2 版本字段 + P0-3 分层）。
5. **门判定 + v3 对比**：`readJudgeOutput(judge-output-v8)` 出均值/misalignedRate/mainGate（n≥50、mean≥70、misaligned≤30%）；v8∩v3 重叠子集（judge-output-v3-part1/2 按 id 交集）对比表：均值/misaligned 及 **delta vs 79.6/8.4% 目标**（IMPLEMENTATION.md:491）；判断 v8 是否回到目标水平并保留分布平衡（guidance 54.9% vs 真实 missing-info 78.1% 的差距要如实报告，不掩盖）。
6. **evaluateGates 复跑**：`run-backtest-real.js` 默认模式 + readJudgeOutput 输出门状态（passed/failed/suspended）。

**实现位置**：run-backtest-real.js（--judge 空行跳过）、outputs/ 产物、readJudgeOutput（backtest.js:851，不改）。
**预计工作量**：代码 0.5 小时 + LLM judge 轮 1-2 小时。
**验证方式**：judge-output-v8 行数 = judge-input-v8 行数；readJudgeOutput 输出三指标；score-report-v8.json 含 v8 版本字段、bySession、macro/micro；v3 重叠对比表落盘（可放报告内或独立小节）。

---

### P1-1. steering 词表收窄（diag-math §2b，P1）

**问题**：STEERING_RE（scoremath.js:218-219）含裸内容词 `subagent|子代理|编排指令|orchestrat|背景任务|后台任务` → 4 个 steering flag 中 3 个误判（75% FPR）：`d70e0226`/`79506c3c`/`be7d150f` 是真实用户问 pi-subagents 能否编排（产品主场景），权重被砍半（diag-math §2b 实测表）。与 P0-2 联动：被误判回复还在 eigScore 里计入"实质回应"→p→1（旧定义；新定义下影响条件分布计数）。

**修复方案**（diag-math §2b 修正，照单执行）：

- STEERING_RE 改为**指令框架证据**：`你的任务是|以下是你的任务|请执行|请完成|等待你的输出|task completed|progress update|UPDATE:|Task: |Mid-run steering|You are a delegated`（结构签名）。
- 删除裸内容词 `subagent|子代理|编排指令|orchestrat|背景任务|后台任务`（可要求与框架词同现，但最小改动 = 直接删除）。
- 保留 demo.js:1109-1114 的 steering 自检（其文本"这是你的任务提示…完成后输出"仍命中框架词，断言不变）。

**实现位置**：src/scoremath.js:218-219（1 处正则）。
**预计工作量**：0.3 小时。
**验证方式**：demo.js answerQuality 段 PASS；对 `d70e0226`/`79506c3c`/`be7d150f` 三条 reply 实跑 `answerQuality` 不再含 steering flag（node 单行验证）；`362d01e0`（真注入）仍含 steering flag。

---

### P1-2. 执行顺序与回归门

1. P1-1（正则，0.3h）→ P0-1（EIG，3-4h）→ P0-2（空值+match+版本，1h）→ P0-3（分层，1.5h）→ P0-4（judge 轮 + 评分 + 对比）。
2. 每步合入后跑：`node demo.js`（exit 0）、`node --check` 改动文件、`node run-backtest-real.js`（默认模式不崩且产出 question-eig-table.json）。
3. 全部完成后跑 P0-4 全链路。

---

## 二、明确不做（推迟项 + 理由）

| # | 推迟项 | 诊断出处 | 理由 |
| --- | --- | --- | --- |
| 1 | judge 三维协议（matchScore/followupScore/answerExpectationScore）+ 锚点 + 双评 κ | diag-eval §2.2 P1 | 本轮目标是**用现协议完成 v8 评估**（答案：v8 校准是否回到 79.6/8.4%）。协议升级须与数据同时变更才能归因；先拿 v8 基线，协议随下一评估轮定。 |
| 2 | questionHint 改软先验 + precision 门 | diag-eval §3.2 P0 | 预测器变更 → 必须重跑 LLM 预测轮（成本 + 产物失效）。本轮 v8 评估恰恰要测 questionHint 现状效果；软先验属下一预测迭代（diag-eval §4 修正项之间互斥，不能同轮验证）。 |
| 3 | 画像/链/statsig train-only 重建 + 同源 delta 量化 | diag-eval §1.2/§1.3-1 P0 | 需同时重跑 predict+judge 两轮且使 predict-output-v8 作废。本轮先修测量 + 完成 v8 基线；重建属下一轮测量协议修正（BASELINE §6-3 的分层可见性已由 P0-3 提供）。 |
| 4 | 组合权重改造（answerQuality 改纯样本门、floor 0.4 删除） | diag-math §3 P2 | diag-math §3 自述前提是"先修 §1 让 value 有真实量纲"——P0-1 落地后 value 量纲变化，需先观测再定权重形态；且权重公式属评分协议，随 #1（judge 三维）一轮定，避免协议漂移两次。P0-2 已覆盖其 P0 部分（空行剔除）。 |
| 5 | 置信度 ECE/χ² GOF 断言 | diag-eval §3.3 P1 | 依赖 judge 协议升级（#1），随其推迟。 |
| 6 | infoScore 维度校验（high 层倒挂） | diag-eval §1.3 P2 | 独立低优先，不阻塞四项；P0-3 的 byInfoLevel 排除空行已部分缓解倒挂噪声。 |
| 7 | 发布资产（README/package.json/examples/online-host.js/LICENSE/.gitignore/仓库卫生） | diag-prod §4/§5 blocker | 属发布轮交付物，非测量修复；不阻塞 P0-1..P0-4。diag-prod 判定"无实现级 blocker"。 |
| 8 | Q-03..Q-15 技术债 + FR-05 三子项 + FR-14 + 在线路径 R-5 接线 | BASELINE §3/§5、diag-prod §3.3 | 已在 QUALITY.md/BASELINE 记录在案，随效果门迭代/交互形态落地（BASELINE §6-5）；本轮不混入。 |
| 9 | 采样扩大（top3 66% 偏倚） | BASELINE §4②、diag-eval §1.1 | 数据层面问题，需新会话数据；本轮只做可见性（P0-3 分层报告），不伪造平衡。 |

---

## 三、修复后的验收标准（数字）

| # | 验收项 | 数字标准 | 验证命令 |
| --- | --- | --- | --- |
| A1 | demo.js 全绿 | exit 0，评分数学/answerQuality 段按新定义断言（EIG 确定型=1、同分布=0、冷启动=0） | `node demo.js` |
| A2 | 语法健康 | 改动文件 `node --check` 全过 | `node --check src/scoremath.js src/backtest.js run-backtest-real.js demo.js` |
| A3 | EIG 表落盘 | `outputs/question-eig-table.json` 存在，n=82（train 数，splitRatio 0.8） | `node run-backtest-real.js` + 读文件 |
| A4 | EIG 维度复活 | --score 报告 necessity 取值集合 ≥3 个不同值（基线 {0,0.92}）；necessityMean ≥ 0.15（基线 0.084）；冷启动无表时 eigScore=0 | `node run-backtest-real.js --score` |
| A5 | answerQuality 空值剔除 | 报告 `excludedEmpty=30`（当前快照）且 `included+excludedEmpty+excludedNoJudge=total`；`compositeMean(排除后) > compositeMean(含空行)`；`matched` 与 noJudge 对账（matched=100） | --score 报告 |
| A6 | steering 误判清零 | `d70e0226`/`79506c3c`/`be7d150f` 三条 reply 无 steering flag；`362d01e0` 仍命中 | node 单行实跑 |
| A7 | 分层报告 | 报告含 bySession（n≥5 会话数 ≥8）、macroMicroDelta（>0.05 带解释）、unobservableCount/observableRate、byInfoLevel 排除空行 | --score 报告 |
| A8 | 版本标注 | score-report-v8.json 含 inputs（实际路径）+ versions（pred/judge = "v8"）；与 score-report.json（v7 默认）不混 | 文件对比 |
| A9 | v8 judge 完整执行 | judge-output-v8-part1/2.jsonl 行数 = judge-input-v8 行数（空 reply 已排除）；judge-unjudgeable-v8.jsonl 为被跳过 id 清单；readJudgeOutput 输出 mean/misalignedRate/mainGate 三值 | `node run-backtest-real.js --judge` + 读产物 |
| A10 | v8 vs v3 重叠对比 | v8∩v3 重叠子集对比表落盘：均值/misaligned + delta vs 79.6/8.4%；报告明确判定"回到/未回到目标水平"并给出门状态（passed/failed/suspended） | --score --po v8 --jo v8 + 对比脚本 |

**门判定约定**（沿用 NFR-02）：n≥50 且 mean≥70 且 misaligned≤30% → passed；n<50 → suspended；否则 failed。v8 若未达门，报告须如实记录"校准修复未回基线"而非调整门槛。

---

## 四、残余风险

- **会话目录漂移**：P0-4 步骤 2 若重叠 <90 须停止上报；预测产物是历史快照，无法重生成同 id 集（diag-eval §5）。
- **标签器失真**：学习侧答案类来自正则 labelUserReply，minor/major 桶可能系统失真（diag-eval §5）——影响 EIG 条件分布质量，但不阻塞本轮（necessity 量纲复活即达标）。
- **judge 宽松度未校准**（R-3）：本轮沿用单维协议，均值绝对值受 judge 宽松影响；对比口径（v8 vs v3 同协议重叠子集）相对可信。
- **EIG 表样本量小**：82 条 train 配对 × 6 类 → 条件分布稀疏，Laplace α=1 平滑；表随数据增长自动变密（每次默认模式重训）。
