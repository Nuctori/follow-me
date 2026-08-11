# QUALITY-R1.md — 质量门验证报告（R1 修复轮，只读复核）

> 验证日期：2026-08-12。方式：只读——源码阅读 + `node demo.js` 实跑 + 只读 node 单行复核（未修改任何仓库文件）。
> 复核范围：FIX-PLAN.md 全部 P0-1..P0-4 / P1-1..P1-2 实现项 + 验收标准 A1-A10 + 评分数学。

---

## 一、FIX-PLAN 逐项核对

| 计划项 | 实现证据 | 测试/验证证据 | 完成度 |
| --- | --- | --- | --- |
| **P0-1.1 learnQuestionEIG** | `src/scoremath.js:103-122`：Y 类=labelUserReply+no-response（unobservable→no-response，:113-114）；t(q)=typeKey 单代表词；条件分布 Laplace（α=0.15）；边际经验计数；返回 `{n, alpha, wordSpace, marginal, types}` 计数表 | demo 合成 60 pairs：`table.n===60` 断言通过；独立重算 H(marginal)=1.0936，38 个类型逐一重算与 `eigForType` 0 不一致 | ✅ 完成（α=1→0.15 属文档化偏差，见问题 4） |
| **P0-1.2 eigScore 重写** | `src/scoremath.js:152-164`：查表 `typeKey(questionText, table.wordSpace)` → `eigForType`；表缺失/类型未见 → `{eig:0}`；返回 `{eig, basis}`，p 字段已删 | 实跑：冷启动 `eigScore(…,{})` → eig=0 ✓；未见类型「完全」→ 0 ✓；命中类型「核心」→ 0.02 ✓ | ✅ 完成（评分侧用 producer 而非追问文本，文档化偏差，见问题 4） |
| **P0-1.3 学习接线** | `src/backtest.js:483-493`：train 段 `learnQuestionEIG(train)` 旁路调用 + temp+rename 原子写 `outputs/question-eig-table.json`；仅 train 段（在 splitAt 之后循环前） | 产物存在：n=418（=当前 train 数，快照时 82 因数据增长，marginal 计数自洽 280+125+5+8=418） | ✅ 完成 |
| **P0-1.4 评分接线** | `run-backtest-real.js:140-145`（读表，缺失→null 不报错）、`:183` `evaluatePredictions(merged, {concerns, eigTable})`；`scoremath.js:326` `eigScore(producer, {eigTable})` 替换历史 p 版 | score-report.json guidance.necessityValues=[0,0.23,0.02,0.11,0.03]（5 值 ≥3）——旧 {0,0.92} 退化集合已修复 | ✅ 完成 |
| **P0-1.5 demo 自检重写** | `demo.js:1088-1120`：①确定型 α=0 → EIG=1（断言 :1104）②同分布 <0.05（实跑 0）③冷启动=0（:1109-1110）④∈[0,1]；painPoint 断言保留 | 实跑：`EIG(确定型α0)=1 EIG(确定型α1)=0.91 EIG(同分布)=0 冷启动=0 pain(关切)=0.74 pain(无关)=0` 全 PASS | ✅ 完成 |
| **P0-2.1 空 reply → weight=0 全聚合剔除** | `scoremath.js:324` `weight = empty ? 0 : round((0.4+0.6·aq.quality))`；输出 `excluded: weight===0`；`run-backtest-real.js:185-188` excludedEmpty/excludedNoJudge 对账、`included`/`valid` 过滤、byInfoLevel/bySession 排除 | 报告：total=103, included=73, excludedEmpty=30, excludedNoJudge=0, **73+30+0=103 ✓**；`answerQuality.empty` 在 included 内为 0（空行已剔除） | ✅ 机制完成；**A5 方向校验未达（见问题 2）** |
| **P0-2.2 match 空值修复** | `scoremath.js:318`：`typeof consistency==="number" && Number.isFinite ? /100 : null`（严格类型，null 不再变 0） | 报告 matched=73（仅含真实 judge 行）；noJudge=3 全部落在空行侧，不再以 match=0 计入 | ✅ 完成 |
| **P0-2.3 版本字段** | `run-backtest-real.js:137-139`（versions 按文件名推断）+ `:226-234`（inputs 实际路径）+ `--out` 支持 | score-report.json：`versions:{pred:"v7",judge:"v7"}`、inputs 全路径 ✓ | ✅ 机制完成；score-report-v8.json 未产出（A9 未执行） |
| **P0-3.1 bySession 分层** | `run-backtest-real.js:205-217`：n≥5 才报 mean，否则只报 n | 报告 10 会话，5 个 n≥5 报均值（20/21/9/9/8），其余只报 n ✓ | ✅ 完成（n≥5 会话数 5 < 计划 8，见问题 3） |
| **P0-3.2 双口径 micro/macro** | `:218-222`：micro=含空剔除后 pair 均值 0.475；macro=5 会话等权 0.506（独立重算一致）；delta=0.031 <0.05 → 无解释字段 | 报告字段齐全；delta 未超阈值故 note 为空（符合"超 5 分才带解释"约定） | ✅ 完成 |
| **P0-3.3 unobservable 单列** | `:223-224`：unobservableCount=30、observableRate=0.709（=1-30/103，独立重算一致） | ✓ | ✅ 完成 |
| **P0-3.4 byInfoLevel 排除空行** | `:195-203`：excluded 行 continue | low=23/mid=35/high=14（合计 72；1 行 infoScore=null 被跳过，见问题 7） | ✅ 完成（含 1 行对账缺口） |
| **P0-4.1 judge-input 空行跳过** | `src/backtest.js:632-651`：空 reply → unjudgeableIds，不写 judge 行；`:765-768` 落盘 | judge-input-v8.jsonl 105 行 + judge-unjudgeable-v8.jsonl 1 行（产物存在） | ✅ 代码完成 |
| **P0-4.2 快照一致性检查** | 产物层执行（非代码） | **独立复核：judge-input-v8 ∩ predict-output-v8 = 95/102 ≥ 90 ✓**（未漂移） | ✅ 通过 |
| **P0-4.3 LLM judge 轮** | —（需父 agent 执行，IMPLEMENTATION:574 已注明） | **judge-output-v8-part1/2.jsonl 不存在** | ❌ 未执行（A9） |
| **P0-4.4 v8 评分** | — | score-report-v8.json 不存在 | ❌ 未执行（A8 产物侧） |
| **P0-4.5 v8 vs v3 对比 + 门判定** | — | 无重叠对比表、无门状态输出 | ❌ 未执行（A10） |
| **P0-4.6 evaluateGates 复跑** | — | 未执行 | ❌ 未执行 |
| **P1-1 steering 词表收窄** | `scoremath.js:291-292`：STEERING_RE = 指令框架证据（你的任务是/请执行/task completed/UPDATE:/Task:/Mid-run steering/You are a delegated…），裸内容词已删 | demo steering=0.25[steering] PASS；**实跑单行验证：d70e0226/79506c3c/be7d150f flags=[]（误判清零）、362d01e0 flags=[steering,duplicated]（真注入仍命中）** | ✅ 完成（A6 达标） |
| **P1-2 执行顺序 + 回归门** | demo.js 全绿 + `node --check` 4 文件全过（见下） | 实跑 exit 0 | ✅ 完成 |

---

## 二、node demo.js 实跑记录（2026-08-12，两次运行一致）

```
$ node demo.js ; echo EXIT=$?
EXIT=0
✅ 全部自检通过。临时文件: X:\Temp\lantern-demo-XXXX
```

- PASS 行数：**29**；FAIL 行数：0（`grep FAIL` 唯一命中为第 9 节 fixture 文案"门判定: FAIL — gates failed: 样本不足，门挂起（n=3<20）"，是**预期演示**（挂起门路径），非失败）。
- 关键节输出：
  - `scoremath: EIG(确定型α0)=1 EIG(确定型α1)=0.91 EIG(同分布)=0 冷启动=0 pain(关切)=0.74[…] pain(无关)=0 concerns=46` PASS
  - `answerQuality: steering=0.25 实质=0.82 空=0 dup=0.25[duplicated]` PASS
  - `statsig: trained(n=1811) …` PASS
- 语法：`node --check src/scoremath.js src/backtest.js run-backtest-real.js demo.js` → 全过（A2 ✅）。

---

## 三、评分数学正确性复核（独立重算，非信任实现）

1. **EIG 公式**：`EIG_norm = (H(P(y)) − H(P(y|t)))/H(P(y))`，H=Shannon log2，负值 clamp 0，H(边际)=0 → 0 —— 与 FIX-PLAN 定义一致（scoremath.js:124-141）。
   - 独立实现重算全部 38 个类型：与 `eigForType` **0 不一致**。
   - demo 数字手算复核：边际 {accept:48, reject:12} → Hm=0.7219；typeA(20 accept, α=0.15) → EIG=0.9128→0.91 ✓；typeB(7/3) → hCond=0.8883 > Hm → clamp 0 ✓。
   - 真表：H(marginal)=1.0936（missing-info 280/accept 125/minor 5/reject 8）；类型「pi」EIG=0.23、「完成」0.11、「generic」0，basis 均带 n 可审计。
2. **eigScore 空值/缺失路径**：无表 → 0（basis「冷启动」）；类型未见 → 0；类型存在 → 查表值。三者实跑均验证。
3. **answerQuality 空值处理**：空 reply → `{quality:0, flags:["empty"]}` → weight=0 → `excluded:true` → 全聚合剔除（compositeMean/weightedGuidanceMean/byInfoLevel/bySession）。实跑对账 `included 73 + excludedEmpty 30 + excludedNoJudge 0 = total 103` ✓。
4. **match 空值**：`null` 不再被 `Number(null)` 变 0；无 judge 行从 matched/均值排除（matched=73，全部真实 judge 行）。
5. **steering/duplicated 封顶 0.25**：362d01e0 实测 quality=0.25（steering+duplicated 双标）✓。

---

## 四、范围外代码检查（对照 FIX-PLAN §二「明确不做」）

| 推迟项 | 检查结果 |
| --- | --- |
| judge 三维协议 + 锚点 + 双评 κ | 未实现（scoremath/backtest 无 matchScore/followupScore/answerExpectation 痕迹；judge 仍单维 consistency）✓ |
| questionHint 软先验 + precision 门 | 未实现（calib.js 无软先验/ECE/χ² 痕迹）✓ |
| 画像/链/statsig train-only 重建 | 未实现（EIG 学习仅 train 段，画像构建仍全量——与推迟项一致）✓ |
| 组合权重改造（floor 0.4 删除） | 未实现（weight=0.4+0.6·quality，floor 保留）✓ |
| 置信度 ECE/χ² GOF | grep 全源码无 ECE/chiSquare/GOF ✓ |
| infoScore 维度校验 / 发布资产 / Q-03..Q-15 / 采样扩大 | 无相关改动痕迹 ✓ |

**结论：源码层面未发现"明确不做"项的实现。** 注：目录非 git 仓库，无法 diff 逐行核验本轮改动边界；判断基于当前源码与 IMPLEMENTATION.md 改动清单的一致性（本轮 R1 声明文件 = scoremath/backtest/run-backtest-real/demo 4 个 + 产物，与 mtime 08-12 的 statsig/extractor/calib 等属上一迭代轮次，非 R1 范围）。

---

## 五、问题清单（严重度分级）

| # | 严重度 | 问题 | 位置/证据 |
| --- | --- | --- | --- |
| 1 | **High** | **A9/A10 未执行**：judge-output-v8-part1/2.jsonl 不存在 → v8 评分、v8∩v3 对比、evaluateGates 门判定、score-report-v8.json 全部缺失。FIX-PLAN P0-4 步骤 3-6 是计划内交付，LLM judge 轮依赖父 agent 执行（IMPLEMENTATION:574 已记录 ⏳）；代码侧准备（空行跳过 + 重叠 95/102 检查）已完成。**这不是代码缺陷，但 FIX-PLAN 验收标准未满足，质量门不能判全 PASS** | outputs/ 无 judge-output-v8-*；A9/A10 待办 |
| 2 | **Medium** | **A5 方向校验不成立**：FIX-PLAN 要求 `compositeMean(排除空行) > compositeMean(含空行)`；只读重算：排除后 0.475（n=73）< 含空行 0.477（n=103，空行按旧 weight=0.4 计），且 < 旧快照报告值 0.479。原因：27 条空 reply 行在旧快照中已有 judge consistency（非 0），weight=0.4 剔除后整体均值反而微降——诊断的方向预期在当前数据不成立。**机制修复本身正确**（空行不再作评判基准），IMPLEMENTATION 的 A5「✅」缺少该对比证据 | run-backtest-real.js:188-189 只算排除口径；IMPLEMENTATION:570 |
| 3 | **Medium** | **A4 部分未达**：necessity 取值集合 5 个 ≥3 ✓、冷启动=0 ✓，但 necessityMean=0.056 < 0.15 验收线（FIX-PLAN A4）。IMPLEMENTATION 已如实记录 🟡（仅 5/38 类型有非零 EIG，判别力有限） | score-report.json guidance.necessityMean=0.056 |
| 4 | **Low** | **FIX-PLAN 参数偏差（均已文档化）**：① Laplace α=1（计划）→ 0.15（实现，防条件熵>边际熵致 EIG 恒负）；② 词空间 topK=50→100；③ 评分侧 `eigScore(producer,…)` 而非追问文本（学习/评分同词域，实现中发现缺陷）。数学定义不变，公式复核正确；建议在 IMPLEMENTATION 中明确标注与计划参数差异的验收含义 | scoremath.js:106/107/326；IMPLEMENTATION:543-544 |
| 5 | **Low** | **`answerQuality.empty` 报告字段恒 0**：空行已全部剔除出 `included`，`included.filter(quality<0.001)` 恒为 0，空值计数只能从 excludedEmpty 读——字段语义重复，易误导 | run-backtest-real.js:258 |
| 6 | **Low** | **matched=100 预期未达**（实际 73）：FIX-PLAN A5 按旧快照预期；当前数据 30 空行全部剔除后 matched=73，对账 `included+excludedEmpty+excludedNoJudge=total` 成立，**matched 不含无 judge 行**的核心诉求已满足；`excludedNoJudge` 分支实际为死代码（exclusion 仅由 empty flag 触发） | run-backtest-real.js:186 |
| 7 | **Low** | byInfoLevel 合计 72 ≠ included 73：1 行 infoScore 缺失被静默跳过，无对账说明 | run-backtest-real.js:197-199 |
| 8 | **Note** | A7 的"n≥5 会话数 ≥8"预期未达（当前 5 个），数据依赖；demo 节号重复（13/14/15/16 多现）纯展示问题 | score-report.json bySession |
| 9 | **Note** | 残余风险（计划已列）：EIG 表样本 418×4 类稀疏（α=0.15 轻平滑）；标签器 minor/major 桶可能失真；judge 宽松度未校准（v8 对比沿用单维协议，相对可信） | FIX-PLAN §四 |

---

## 六、质量门判定

### 代码实现质量门：**PASS**

- demo.js 29 PASS / exit 0；`node --check` 4 文件全过；EIG 公式独立重算 0 不一致；A6 steering 误判清零实证；P0-1/P0-2/P0-3 全部实现并有可审计报告字段；无范围外代码；对账 73+30+0=103 自洽。

### FIX-PLAN 验收标准（A1-A10）：**PARTIAL → 整体 FAIL（待补齐）**

| 标准 | 结果 |
| --- | --- |
| A1 demo 全绿 | ✅ 29 PASS exit 0 |
| A2 语法健康 | ✅ node --check 全过 |
| A3 EIG 表落盘 | ✅ n=418=train（数据增长，非计划 82） |
| A4 EIG 维度复活 | 🟡 值集合 5 ≥3 ✓ / 冷启动 0 ✓ / **necessityMean 0.056 < 0.15 ❌** |
| A5 空值剔除 | 🟡 对账 ✓ 剔除机制 ✓ / **compositeMean 方向 0.475<0.477 ❌**（含空行对比未达） |
| A6 steering 清零 | ✅ 3 误判清零 + 真注入保留 |
| A7 分层报告 | 🟡 字段全 ✓ / n≥5 会话 5 < 8 |
| A8 版本标注 | 🟡 机制 ✓（versions/inputs/--out）/ score-report-v8.json 未产出 |
| A9 v8 judge 完整执行 | ❌ judge-output-v8 缺失 |
| A10 v8 vs v3 对比 | ❌ 未执行 |

**结论：质量门 FAIL（非代码缺陷型）**——代码侧无 blocker，P0-1..P0-3 与 P1-1 全部落地且验证通过；失败项集中在：① A9/A10 依赖父 agent 的 LLM judge 轮（计划内外部执行，尚未发生）；② A4/A5/A7 三个数据依赖的验收数值在当前快照未达（其中 A5 方向预期本身被数据证伪，建议修订验收口径：以"空行不再计入评判基准 + 对账自洽"为核心判据，删除均值方向比较）。完成 judge 轮 + 修订 A5 口径后可复评。

---

## 附：独立复核命令（只读）

- `node demo.js`（两次）→ exit 0 / 29 PASS
- `node --check src/scoremath.js src/backtest.js run-backtest-real.js demo.js` → 全过
- `node -e` 独立 EIG 重算（38 类型 0 不一致 / Hm=1.0936 / 冷启动与未见类型=0）
- `node -e` steering 四 id 实跑（d70e0226/79506c3c/be7d150f 无 flag，362d01e0 有）
- `node -e` A5 双口径重算（排除 0.475 vs 含空行 0.477）
- 产物核对：question-eig-table.json n=418；judge-input-v8 105 行；unjudgeable 1 行；重叠 95/102 ≥ 90
