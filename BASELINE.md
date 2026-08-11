# BASELINE.md — 提灯项目现状快照（2026-08-12 盘点）

> 只读盘点，产出依据：IMPLEMENTATION.md（528 行）、VERIFICATION.md、QUALITY.md、REQUIREMENTS.md、src/ 19 文件、outputs/ 产物、`node run-backtest-real.js --score` 复跑、`node demo.js` 复跑。
> 注：根目录不存在 plan.md；progress.md 仅存在于 `.pi-subagents/artifacts/progress/104d380a/`（研究子任务产物，非项目计划）。

## 0. 执行记录

```
node demo.js                  → 全部自检 PASS，exit 0（含 scoremath/answerQuality/statsig/chainify 段）
node run-backtest-real.js --score → compositeMean 0.479（见 §1），报告写入 outputs/score-report.json
```

## 1. 三维评分报告（--score 复跑，v7 评分协议）

| 指标 | 值 | 备注 |
| --- | --- | --- |
| total / matched | 103 / 103 | matched 虚高：3 行无 judge 输出仍被计入（见 §4-①） |
| noPredict / noJudge | 3 / 3 | **版本错配**：输入为 v8（103 行），默认合并 v7 预测/judge（101 行） |
| compositeMean | 0.479 | 排除 3 行缺失 judge 后为 0.493 |
| guidance n | 33 | necessityMean 0.084 / painMean 0.469 / valueMean 0.043 / painHitRate 0.97 |
| answerQuality | mean 0.358（含 30 空行）；仅非空 0.506 | low 4 / mid 69 / high 0 / empty 30 / downWeighted 100/103 |
| byInfoLevel | low n=33 mean 0.502 / mid n=51 mean 0.47 / high n=17 mean 0.461 | 信息量分层未见单调性 |

**解读**：composite 主要由 judge match 驱动；necessity 维度退化（33 条 guidance 中 30 条 eig=0，见 §4-②）；answerQuality 被 30 条空 reply（数据缺失）拖低，100/103 行 weight<0.8 → 第 3 维几乎全员降权。

## 2. 已实现模块清单（src/ 19 文件）

v0.1 核心（9 文件，QUALITY.md 审计范围）：

| 文件 | 职责 |
| --- | --- |
| src/contracts.js | FR-01/02 数据契约（Signal/Prediction/GapEvent/Choice/AuditResult + check* 校验） |
| src/store.js | FR-08/16/19 intent-store：原子写（temp+fsync+rename）、证据指纹幂等、500 条淘汰、定期重建保留事实层 |
| src/extractor.js | FR-01/17/18/20 事件信号提取、噪声分类（ε）、SessionCursor、QA 配对 4 类别标签 |
| src/predictor.js | FR-04/09 4 类别预测 + 置信传播（0.5+0.1×hit 近似）+ 冷启动 prior 0.3 |
| src/gapdetect.js | FR-05/07/10 三口径指标、10% 探针、介入地板、超时计缺口、事件流 JSONL |
| src/autonomy.js | FR-12 手动旋钮 + 滞回规则（3 连低升/1 高降） |
| src/backtest.js | FR-20/NFR-02 回测主控（965 行，最大文件）：collectQAPairs / buildUserProfile / runBacktest / evaluateGates / judge/predict 产物读取 + 8L/结构化画像加载 |
| src/cli.js | FR-03/05/11 三处提示（意图声明、暴露卡片、验收清单） |
| src/index.js | FR-01/06/13 Lantern 入口：4 事件消费、被动接受弱证据/主动推翻强证据、验收拒绝重置、FR-15 未决暴露守卫（Q-02 已修） |

v0.2 效果门迭代新增（10 文件）：

| 文件 | 职责 |
| --- | --- |
| src/classifier.js | 对抗/引导学习：朴素贝叶斯（χ² 判别力 vocab、tau 门槛、会话状态特征） |
| src/calib.js | 批判-发散思维建模：acceptPrior 估计、thinkingProfile、directCmd/question 判定（statsig 驱动） |
| src/statsig.js | 统计信号模型：questionProb/commandProb/confirmProb 从用户语料统计（词表=特征定义） |
| src/dimensions.js | FR-23 启发式维度：词频共现聚类 |
| src/dimgraph.js | 共现图 + 层级推断（hub/mid/surface）+ 沿图传播 |
| src/infodim.js | 信息量维度 computeInfoScore（low/mid/high 分层，byInfoLevel 依据） |
| src/rag.js | 相关历史检索 retrieveRelated（top-k，relatedHistory 注入） |
| src/jumpchain.js | 跳跃推理链 matchKeywords 命中（发散跳跃预测） |
| src/chainify.js | 会话→链抽象管线（QA 链→话题链→意图链→思维链，per-user） |
| src/scoremath.js | EIG+PMI 数学评分 + answerQuality 第 3 维（本次盘点重点，见 §4） |

## 3. 已知问题清单（Q-01..Q-15 状态）

- **已修（质量门修复轮 1，有回归断言）**：Q-01（acceptanceRejectRate NaN，gapdetect.js:90）、Q-02（FR-15 守卫，index.js:30/86/96/113 `_pendingExposures`）。
- **遗留 Q-03..Q-15：只记录未进循环**（VERIFICATION.md §1：按 §8.2 分级响应），代码抽查与 QUALITY.md 记录一致：

| # | 严重度 | 状态（本次抽查） | 证据 |
| --- | --- | --- | --- |
| Q-03 | medium | 仍在：mismatch 回流写 topic 派生键，basisKeys 不更新 | index.js:100 `taste.${topic.slice(0,10)}` |
| Q-04 | medium | 仍在：置信门空转，负信号压不到 <0.5 | predictor.js:130 |
| Q-05 | medium | 仍在：SessionCursor 未接线 | index.js:28 `this.cursor = null` |
| Q-06 | medium | 仍在：FR-05 三子项全缺 | cli.js:32-49 恒 4 选项（无 <0.5 自由输入分支） |
| Q-07 | medium | 仍在：不确认无最低自主度兜底 | index.js:61-74 无 unconfirmed 分支 |
| Q-08 | low | 未复验（回测 last10 分母固定 10） | backtest.js:112 |
| Q-09 | low | 未复验（ε 无消费者） | — |
| Q-10 | low | 未复验（cursor 无 fsync） | — |
| Q-11 | low | 仍在：discount 死代码 | extractor.js:30-31（赋值后无引用） |
| Q-12 | low | 仍在：预测 id 含 Math.random，重放不确定 | predictor.js:145 |
| Q-13 | low | 未复验（version 不校验） | — |
| Q-14 | low | 仍在：`accepted !== false` 漏传静默通过 | index.js:120 |
| Q-15 | low | 未复验（重建模拟按条数截断） | backtest.js:79 |

## 4. 缺口评估

### ① 评分数学缺陷（scoremath.js + run-backtest-real.js --score）

- **match 空值被静默当作 0 分**（scoremath.js:249）：`Number.isFinite(Number(r.consistency))` —— `Number(null)=0`、`Number("")=0`。3 行无 judge 输出的行以 match=0 计入 compositeMean（0.479 vs 排除后 0.493），报告 `matched:103` 虚高。`match===null` 分支（guidance 时 composite=value）实际永不触发。
- **EIG 定义名不副实且退化**（scoremath.js:56-91）：公式是"实质回应率 p 的二分类熵"，不是期望信息增益（H(先验)−E[H(后验)]）。语义上 p=0（用户从不实质回应）与 p=1（总是实质回应）都得到 eig=0 → "都不必问"；只有 p≈0.5 的随机应答才有必要性。实测 33 条 guidance 中 30 条 eig=0，necessityMean 0.084 几乎全零——necessity 维度实际是噪声，composite 由 match 独大。另：无历史默认 p=0.5→eig=1（"无证据→最该问"），与文档"答案可预测→不必问"逻辑同源但方向存疑。
- **answerQuality 空值污染均值**（run-backtest-real.js:199 + scoremath.js:194）：30/103 行 reply 为空（judge-input-v7 中 27 条 reply 缺失 + 3 条无 judge 输入），quality=0 计入均值 → mean 0.358 vs 仅非空 0.506；且 weight 下限 0.4 使 100/103 行降权。空值应单独报告或从均值排除。
- **版本混合未标注**：--score 默认合并 v8 predict-input（103 行，questionHint 84/4 directCmd）× v7 预测/judge（101 行），noPredict=3/noJudge=3，报告无版本字段。IMPLEMENTATION.md 记录的"v7 评分 0.535"与此处 0.479 差异即来源。

### ② 采样代表性（top3 会话 65%）

- 当前 103 行输入仅覆盖 **12 个会话**，top3 会话占比 **66%**（31+21+16，与决策记录 65% 一致），top5 达 84%。指标被少数长会话主导。
- 画像-评估同源偏差：画像/思维链提取自同一批用户语料，含评估样本所在会话（follow_me 会话分数虚高 83.7 vs 技术会话 57.8）。
- 缓解已部分落地：byInfoLevel 分层存在；按会话分层报告未落地。

### ③ v8 预测待完整评估（效果门主链中断处）

- predict-output-v8-part1/2.jsonl 已生成（102 行，与 v7 差异 **95/102**，类别分布 guidance 54/minor 37/major 6/accept 3，confidence 均值 0.45，92/102 ≤0.5）；**judge-output-v8 不存在** → v8 judge 轮未跑。
- IMPLEMENTATION.md 明示目标：judge v8 → 重叠子集对比 v3（目标回到 79.6/8.4% 且保留分布平衡）。
- VERIFICATION.md §7 记录的 judge-input-v2 丢失 reply 字段问题在 v7 已修复（judge-input-v7 含 reply），但 v8 judge 需沿用新协议。

## 5. 未决需求项

- **FR-05 三子项**：① <0.5 置信直接自由输入分支（Q-06a，缺 1 处分支）；② 澄清轮次预算 ≤2 轮/任务 + 停止判据（Q-06b）；③ contradiction 缺口类型（Q-06c）。全部未实现，随交互形态落地。
- **FR-14 回退机制**：❌ 明确范围外（VERIFICATION.md §1：§6 未列入），需求仍挂起，需用户裁决是否进范围。
- **在线路径 R-5**（VERIFICATION.md R-5, medium）：分类器持久化+重训接线存在（index.js:29 `this.nb = this.store.classifier()`、retrainClassifier 52-59），但未端到端真实验证；SessionCursor 未接线（Q-05）使增量消费/重放路径整体未验证。宿主侧驱动，提灯侧接口已备。

## 6. 下一步瓶颈排序（先修什么）

1. **跑 judge v8 轮**（效果门主链，产物已就绪）——输入/预测/画像全就绪，只缺 LLM 评判执行 + 重叠子集对比 v3。成本≈100 次评分，收益=验证 v8 校准修复（questionHint 76/102 注入）是否回到 79.6/8.4% 水平。**最低成本最高信息量**。
2. **修评分测量系统**（跑 judge 前 1 行修复 + 报告标注）——① scoremath.js:249 `Number.isFinite(Number(r.consistency))` 改为 `r.consistency != null` 判定，缺失 judge 行排除出 matched/均值；② answerQuality 均值排除空行单独报告；③ --score 报告加版本字段（input/pred/judge 版本）。否则 v8 judge 结果同样被空值/错配污染。
3. **按会话分层报告**（配合 judge v8 输出）——解决 65% 采样偏倚的可见性，重叠子集对比 v3 已做、会话级分层补上。
4. **necessity 维度重定义**（效果门数据充分后）——EIG 语义或换成真信息增益；当前 30/33 eig=0 的维度无判别力。
5. **需求层裁决项**（不阻塞 1-4）：FR-05 三子项、FR-14、在线路径 R-5 是否需要进下一迭代范围；Q-03 信用分配随 FR-08 效果门一并。

**一句话现状**：测量系统（v0.1 核心 + 回测 + judge 协议）健康可复现，效果门 v8 校准修复已产预测待 judge 验证；评分数学存在 3 处测量缺陷（match 空值 0 分、EIG 退化、answerQuality 空值污染），采样 12 会话 top3 占 66% 代表性弱——先修测量再跑 v8 judge，避免用坏尺子量新结果。
