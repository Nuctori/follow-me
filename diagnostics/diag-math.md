# 提灯评分数学诊断报告（只读诊断，未改任何源码）

日期：2026-08-11（v7 数据集）
数据：`src/scoremath.js`、`outputs/score-report.json`、`outputs/predict-input.jsonl`（103 行）、`outputs/judge-input-v7.jsonl`（101 行）、`outputs/judge-output-v7-part1/2.jsonl`（101 行）、`outputs/predict-output-v7-part1/2.jsonl`。
复现脚本：node 只读计算（eigScore/answerQuality 实跑 + 分布统计），结果见下文各节。

---

## 1. EIG 必要性定义错误 —— 严重（P0）

### 现状

`src/scoremath.js:56-91` `eigScore(_questionText, historyText)`：

- 第一个参数命名 `_questionText`——**问题文本完全未参与计算**。
- 计算量是 `p = P(用户对此类追问有实质回应)`（`substance/n`，`:77-80`），EIG = 二分类熵 `H(p) = -p·log2(p) - (1-p)·log2(1-p)`（`:81-82`）。
- 无历史时默认 `p=0.5 → EIG=1.0`（`:79`，注释"信息量最大，值得问"）——把"不知道用户会不会回应"当成"值得问"，与候选答案空间无关。

**实测（103 行 predict-input 全部有 relatedHistory）：**

| 指标 | 值 |
| --- | --- |
| EIG 取值集合 | **{0, 0.92} 两个值**（无梯度） |
| EIG 均值 | 0.071（score-report 中 necessityMean=0.084） |
| 典型 basis | "相关回复 3 条，实质回应 3 条，p=100%" |
| corr(value, match)（guidance 33 行） | **-0.146**（无正相关） |

根因：RAG 历史里用户几乎总是实质回应（`p→1`）→ `H(p)→0`。对任意候选问题，只要上下文相同，EIG 相同——**对问题本身零区分度**。`IMPLEMENTATION.md:501` 还把该行为写成"数学自洽"（"答案可预测不必问"），实为把统计偏差当特征。

### 正确数学（UoT / EIG+DPO 框架）

追问必要性 = 追问对**候选答案空间**的切半能力：

```
候选答案空间 C = 用户下一步可能的回答/意图（K 个候选）
先验：H_prior = H(C)（如均匀 = log2 K）
问题 q 把 C 切成子集族 {C_r}（每个可能回答 r 对应一个子集）
EIG(q) = H_prior − E_r[H(C_r)]        （询问后平均熵下降 = 期望信息增益）
最优问题把 C 切成等半：E[H_posterior] = log2(K/2) → EIG = 1 bit
归一化：EIG_norm = (H_prior − E[H_posterior]) / H_prior ∈ [0,1]，等半 → 1
阈值：EIG_norm ≥ 0.8 才值得追问
```

退化自检（与当前 bug 对照）：若"回答总是'有回应'"（p=1），先验与后验同为确定分布，EIG=0——当前实现恰好在这里得到 0，但理由全错（它是把 H(p) 当 EIG），且对真正有区分度的问题（能把候选切成两半的问题）也一律给 0。

### 可计算实现（从语料学"追问类型→回答分布"）

1. **答案类空间 Y**：复用 `src/extractor.js:143` `labelUserReply` 的输出类 `{accept, minor-change, major-change, reject, missing-info(追问), no-response}`。实测 101 行分布：missing-info 58 / unobservable(空) 27 / accept 15 / reject 1。
2. **追问类型 t**：问题文本聚类/特征（现有 `extractKeywords` + 问句式特征即可，勿再引入模式匹配词表作为权重来源——沿用 statsig 思路）。
3. **条件分布**：`P(y|t) = count(类型 t 的问题 → 回答 y) / count(类型 t)`（Laplace 平滑防稀疏）。
4. **EIG**：`EIG_norm(t) = (H(P(y)) − H(P(y|t))) / H(P(y))`；冷启动无语料时 **EIG=0（不推荐追问）**，替换现在的 `p=0.5→EIG=1` 默认。
5. **necessity(question q) = EIG_norm(t(q))**，阈值 0.8。

**实现位置（文件:函数级）：**

- `src/scoremath.js`：重写 `eigScore` 为查表（`type → EIG_norm`），新增 `learnQuestionEIG(pairs, opts)` 从带 label 的 QA 配对学习类型→回答分布（语料现成：`collectQAPairs` 产出的 `pairs[].label`）。
- `src/backtest.js` `runBacktest`（train 段，`~:481` 附近）：训练期调 `learnQuestionEIG`，表写入 `outputs/`（如 `question-eig-table.json`）。
- `run-backtest-real.js --score`：读表后 `evaluatePredictions` 直接用。
- `demo.js:1080-1104` 现有自检编码了错误定义（"切半问题 p 居中"实为实质回应比例 0.75），需随定义更新。

---

## 2. answerQuality 校准 —— 严重（P0）+ 中（P1）

### 2a. empty 30 个 reply 计入而非剔除 —— P0

**现状**（`src/scoremath.js:254-255`、`run-backtest-real.js:203`）：

```
weight = 0.4 + 0.6 · aq.quality
empty → quality=0 → weight=0.4  →  guidance composite = raw × 0.4（仍计入）
```

**实测**：quality<0.001 共 30 行 = 27 个真空回复（judge-input）+ 3 行 judge-input 缺失（id `d5374d49`/`14984a23`/`a260b62c`，reply 取空串）。其中 **10 行是 guidance 预测**，match 0.92~0.95 的高分预测被 0.4 压缩成 composite 0.22~0.23（例：`91d22966` match=0.95 → composite=0.23）。weightedGuidanceMean 0.232（剔除空行后 0.260）。

**修正**：

- empty / no-reply → **weight = 0 并剔除出全部聚合**（compositeMean、weightedGuidanceMean、byInfoLevel），保留 empty 计数仅为数据质量统计。
- 注意：剔除仅限**评分聚合**；EIG 学习的回答分布必须保留 no-response 作为答案类（空回应是区分追问类型的信息，见 §1）。

### 2b. steering/复制粘贴检测误判正常回复 —— P1

**现状**（`src/scoremath.js:218-219`）`STEERING_RE` 含内容词：`subagent|子代理|编排指令|orchestrat|背景任务|后台任务`。

**实测（101 行）**：4 个 steering flag 中 **3 个是误判（75% FPR）**：

| id | reply | judge | 误判 |
| --- | --- | --- | --- |
| `d70e0226` | "我已经内置了pi-subagents了，这东西能编排工作流？" | consistency=84 | 正常追问，quality 被打到 0.25，weight 0.55 |
| `79506c3c` | "我的想法是，将任意 DAG、循环和可视化，做一个依赖subagent的最小核心？" | 60 | 正常想法分享 |
| `be7d150f` | "开个subagent并行交叉审计下…" | — | 正常指令 |
| `362d01e0` | "Mid-run steering from the parent orchestrator:\n\nWhat are you blocked on?…" | — | 真阳性（编排器注入） |

即：**3 个真实用户问题只因包含话题词 "subagent/编排" 被当成自动化注入**——恰好是用户问 pi-subagents 能否编排的场景（产品主场景），权重砍半。`dup>0.8` 字符级重复率阈值实际不过严（101 行中 0 个正常回复误判，唯一 duplicated 正是注入消息）。

**修正**：

- steering 判定需**指令框架证据**：`你的任务是|以下是你的任务|请执行|请完成|等待你的输出|task completed|progress update|UPDATE:`，或结构签名（消息以 `Task:` / `Mid-run steering` / `You are a delegated` 开头）。
- 从 STEERING_RE 删除裸内容词 `subagent|子代理|编排指令|orchestrat|背景任务|后台任务`（或要求与框架词同现）。
- `answerQuality` 的 steering 误判与 §1 联动：被误判的回复还会在 eigScore 里被计入"实质回应"→ p→1，双重失真。

---

## 3. 三维组合权重合理性 —— 中（P2）

**现状**（`src/scoremath.js:260-261`，注释 `:239`）：

```
value = necessity × pain
composite = (0.6·match + 0.4·value) × (0.4 + 0.6·answerQuality)
```

**实测问题**：

1. **value 维是死重**：necessityMean 0.084 → valueMean 0.043 → `0.4·value` 对 composite 贡献 ≤0.02，composite ≈ `0.6·match × weight`。三维实为"0.6·match × 质量门"。
2. **weight 公式 floor=0.4 系统性压缩**：aq.mean=0.358 → weight.mean≈0.615；report `downWeightedCount=100`（103 行中 100 行被降权）。guidance composite 被整体压 ~36%（0.232 vs 未加权 ~0.36）。
3. **语义错位**：answerQuality 是"该配对能否作为有效评估样本"的数据质量信号，却被当乘性权重压预测分；empty（无用户回应）时预测结果本就无意义，应剔除而非计入 40%。

**建议**：

- 先修 §1 让 value 有真实量纲，再保留 `0.6·match + 0.4·value` 线性混合；`necessity` 用 EIG_norm 后 value 会自然有区分度。
- answerQuality 改为**样本有效性门**：`empty/steering → weight=0（剔除）；正常 → weight=1`，不再乘 `(0.4+0.6·aq)`。若仍需软降权，floor 改为 0（`weight = aq.quality`），保留 `0.4` floor 无数学依据。

---

## 4. 附带发现（低）

- `src/scoremath.js:57-58`、`183-184`：注释重复行（无害，清洁时顺手删）。
- `src/backtest.js:94-95`：`walk(sessionsDir, 0)` 调用两次（幂等去重兜底，无害）。
- `src/scoremath.js:65` `REPLY_RE` 含裸 `回复|回应[:：]`：若 producer 文本自身含"回复："字样可能被误当用户回复边界（现数据集中 `用户当时回应:` 前缀优先匹配，未触发，属残余风险）。
- `score-report.json` 的 `empty:30` 含 3 个 judge-input 缺失行（非真空回复），统计口径建议区分。

## 5. 优先级汇总

| 优先级 | 项 | 位置 |
| --- | --- | --- |
| P0 | EIG 定义重写（H_prior − E[H_posterior]，切半，阈值 0.8）+ 语料学习模块 | scoremath.js eigScore / 新增 learnQuestionEIG；backtest.js train 段 |
| P0 | empty/no-reply weight=0 并剔除聚合（30 行） | scoremath.js:254-255；run-backtest-real.js:198-206 |
| P1 | steering 词表收窄（3/4 误判） | scoremath.js:218-219 |
| P2 | 组合权重：answerQuality 改样本门，value 维复活 | scoremath.js:260-261 |
| 随改 | demo.js:1080-1104 自检按新定义更新 | demo.js |
