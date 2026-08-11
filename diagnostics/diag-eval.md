# diag-eval.md — 提灯评估协议诊断（v2，重跑版）

数据源：run-backtest-real.js、outputs/predict-input.jsonl（103 对/12 会话）、judge-input-v7.jsonl（101）、judge-output-v7-part1/2.jsonl（101）、predict-output-v8-part1/2.jsonl（102）、predict-output-v7-part1/2.jsonl（101）、score-report.json。

## 0. 一句话结论

当前指标体系测错了对象（judge 评 v7 非 v8）、测错了样本（26.7% 无真值 + 会话同源），v8 的 guidance 主导分布（54.9%）是 questionHint 硬约束与 acceptPrior 上限的人为产物，不是用户真实反应分布（accept 真实 20.5% vs 预测 2.9%）。先修协议，再谈 v8 成绩。

## 1. 采样代表性

### 1.1 验证组构成 [实测]

- 103 对 / 12 会话；top3 = 66.0%（codeaudit 31 + root 21 + follow_me 16），top5 = 84.5%，top10 = 98.1%。
- judge-input-v7 27/101 行 reply 为空（生成时快照过期）：仍被 judge 打分（平均 73.3，17/27 consistent），属无真值评分，应从分母剔除。

### 1.2 画像-评估同源偏差（核心缺陷）

- buildUserProfile 用全部配对（含验证组）：reactionStats → acceptPrior 分母含验证标签（幅度小）；profile8L/语义维度/跳转档案全部吞入验证会话文本（幅度大）。
- sessionChain 注入被测会话自己的链（backtest.js:647）：链由整份会话文件抽象，段内含被预测配对之后的回复 → **段内未来泄漏**。
- 量化 [实测]：follow_me 会话 judge 均值 83.7 vs 全局 62.1（非空行 87.1 vs 54.1）——最高分会话恰是画像/链吸收其内容的那一个。

### 1.3 诚实分层报告修正

1. 画像/链/统计模型全部 train-only 重建，量化同源偏差消除前后 delta。
2. 双口径：macro（12 会话等权 ± Wilson CI）与 micro（配对加权），差异 >5 分必须解释。
3. 按会话报告（n≥5 才报均值）。
4. 按信息量分层 + 标注未校验（[实测] 倒挂：high 层 53.4/mis 53%）。
5. unobservable 单列：报"可观测命中率"与"unobservable 占比"两个数。

## 2. judge 协议

### 2.1 现状 [实测]

- 单维 consistency + verdict；mismatchDims 82/101 为空；无锚点/无校准/无双评。
- 门：mean 62.1 < 70 ✗；misaligned 33.7% > 30% ✗ → **FAILED**；剔除空行后更差（58.0/36.5%）。

### 2.2 修正

1. **judge 三维**：{matchScore, followupScore(追问质量), answerExpectationScore}，consistency = 0.5·match+0.3·followup+0.2·answer，三子分全填。
2. **宽松偏差控制**：(a) 锚点注入 3 示例（55/70/85）；(b) 双评 20 行报 Cohen's κ，κ<0.6 判测量系统失效；(c) 空 reply 行不送 judge（标记 unjudgeable 计入 unobservable）。
3. **judge 输入切换到 v8 预测**（当前 judge-input 是 v7 时代产物，版本漂移）。

## 3. v8 预测质量

### 3.1 分布校准（预测 vs 真实）[实测]

| 预测类别 | 预测占比(102) | 真实占比(73 有标签) | 校准比 | 判定 |
| --- | --- | --- | --- | --- |
| guidance | 54.9% | missing-info 78.1% | 0.70 | 低估 |
| accept | 2.9% | 20.5% | 0.14 | **7× 低估** |
| minor-change | 36.3% | 0%（正则标签器偏差） | ∞ | 高估 |
| major-change | 5.9% | 0% | ∞ | 高估 |

- 机械比对：acc 50.7%（37/73）、passAcc 0/15、advGuidAcc 63.8%。真实 accept 15 行全部被预测为 minor(11)/guidance(4)。
- accept 预测仅 3 次：2 次空 reply 不可验，1 次可验为假阳（问题句判 accept）。

### 3.2 questionHint 过度触发 [实测]

- 触发率 84/103 = 81.6%；对真实追问 precision 76.7% ≈ 基率 78.4% → 信息增益 ≈ 0。
- 21.7% 的 hint 行真实是 accept → "不得预测 accept"硬约束堵死 1/5 真 accept。
- 根因：hint = detectQuestion(sessionContext)+detectQuestion(producer 前 80 字)，sessionContext 是上一轮用户回复（多为问句）→ 滞后信号。
- 修正：hint 仅从当前轮可观测信号提取；硬约束改软先验（hint 时 accept 置信上限 0.3）；报 hint precision/recall 门（precision < 0.85 不算数）。

### 3.3 置信度校准

- conf [0.35,0.6] 压缩（accept 上限被 acceptPrior+0.2 锁死），分带命中 29%/51%/57% 弱单调未校准。
- 协议：边际分布 χ² GOF（p<0.05 未校准）；可靠性图 + ECE>0.1 判未校准；类别级 P/R（accept recall=0 即为门禁证据）。

## 4. 修正清单（按优先级）

| # | 修正 | 证据 |
| --- | --- | --- |
| P0 | judge 输入/评分切换到 v8 + 重生成 judge-input | §2.3 |
| P0 | 空 reply 行不送 judge，unobservable 单列 | §1.1 |
| P0 | 画像/链/statsig train-only 重建，量化同源 delta | §1.2 |
| P0 | questionHint 改软先验 + precision 门 | §3.2 |
| P1 | judge 三维 + 锚点 + 双评 κ | §2.2 |
| P1 | 分层报告双口径（会话/信息量 + CI） | §1.3 |
| P1 | 置信度放开 + ECE/χ² 断言 | §3.3 |
| P2 | infoScore 维度校验（high 层倒挂） | §1.3 |

## 5. 残余风险

- 73 行"有标签"集标签来自正则启发式，minor/major 桶可能系统失真；建议 30 行人工复核标签器。
- v8 预测 102 行覆盖 103（缺 a260b62c）；重跑须用同一快照。
- score-report.json 是 v7 默认文件产物，0.479 不可引用为 v8 指标。
