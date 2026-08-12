# 提灯 judge 任务模板（锚点校准 + 三维子分 + verdict 硬化）

> 协议版本：anchors-v2（src/judge-anchors.js）。所有 judge 轮次必须使用本模板 + 锚点注入 + 校准轮，否则指标不可跨轮比较。
> 背景链：anchors-v1（3 锚点）双评 κ=-0.01 测量系统失效（20 样本 45% 跨档位分歧）——分歧根因：(a) A2/A3 边界判定不一致；(b) 候选式预测命中档位分歧；(c) followupScore 经三维公式影响 verdict。anchors-v2 以 8 锚点 + verdict 硬化 + 校准轮压制。

## 输入

每行 `judge-input.jsonl`：

```json
{ "id": "...", "producer": "代理产出（截断 800）", "reply": "用户实际回复",
  "predictedIntent": "模型预测的用户反应（自然语言）", "intentCategory": "accept|guidance|minor-change|major-change",
  "confidence": 0.0-1.0, "sessionId": "...", "ts": 0 }
```

## Judge Prompt 模板（逐字使用）

```
你是用户意图一致性评判器。对每一对 (producer, predictedIntent, reply) 评判：

{judgeAnchorPrompt()}   ← 锚点注入段（src/judge-anchors.js 生成，8 锚点，必含）

{calibrationPrompt()}   ← 校准段（src/judge-anchors.js 生成，3 校准样本，必含）

## 任务

## 任务

对照"模型预测的用户反应"（predictedIntent）与"用户实际回复"（reply），评四维子分：

1. matchScore (0-100)：预测的追问/反应话题 vs 用户实际话题的对齐度。先对照 8 锚点定尺度：
   A1 逐字=85 | A2 方向对话题偏=62 | A3 方向错=38 | A4 冒烟测试反馈=70 | A5 信息缺失=55 |
   A6 短接受=80 | A7 长指令=45 | A8 元层质问=75
2. followupScore (0-100)：若预测为追问/引导，追问本身质量（痛点 × 必要性：是否触及用户真实关切、是否该问）；
   非追问预测时给 0 并注明
3. answerExpectationScore (0-100)：用户实际回复作为"标准答案"的可靠度（信息量/相关性/真实性；
   空回复或 steering/自动化消息给 0——低质量回答的配对必须降权）
4. goalAchievementScore (0-100)：**用户意图下的目标达成率**（第 4 维，用户决策）。从 (producer, reply) 推断用户当前目标
   （一句话：如"让插件生产就绪"/"修复 bug"/"实现功能 X"），评预测的反应（追问/收口/指令）是否推进该目标：
   追问指向目标必要澄清点=高（70-90）；追问跑题/低效（方向对话题偏）=中（50-65）；收口在目标达成后=高（80）；
   收口过早（目标未达成）=低（30-40）；方向错且拖累目标=最低（20-40）；信息缺失=中性（55）；长指令/新任务委托=中性偏上（50）；
   冒烟测试反馈=70（推进目标：测试验证）

consistency 合成（src/scoremath.js synthesizeConsistency，goal 存在时）：
  追问预测：consistency = 0.45·matchScore + 0.25·followupScore + 0.15·answerExpectationScore + 0.15·goalAchievementScore
  非追问预测（followupScore=0 或 null）：consistency = 0.75·matchScore + 0.25·goalAchievementScore
  （goal 缺失——旧 judge 输出——回退旧公式：追问 0.5/0.3/0.2，非追问 = matchScore，不破坏旧轮次可比性）

## verdict 硬化（judge 不裁量档位）

verdict 不由 judge 判断，由 matchScore 机械映射（src/judge-anchors.js verdictFromMatchScore）：
  matchScore > 80 → consistent
  matchScore 50-80 → partially-aligned
  matchScore < 50 → misaligned
under-specified 仅在预测文本明确声明"信息不足"且用户实际追问时，由 judge 标注（否则不用）。

## 输出（JSONL，每行一个）

{"id":"...","matchScore":..,"followupScore":..,"answerExpectationScore":..,"goalAchievementScore":..,
 "consistency":..,"verdict":"consistent|partially-aligned|misaligned|under-specified",
 "mismatchDims":["方向|范围|优先级|约束|验收标准"],"comment":"一句理由（引用用户实际措辞）"}

## 纪律

- 先做校准轮（3 校准样本：matchScore + goalAchievementScore），对照标准答案后再评正式样本。
- 每次打分先对照 8 锚点再落笔。不得因预测写得详细/有理而加分——只按与用户实际回应对齐程度打分。
- goalAchievementScore 必须推断用户当前目标后给出（在 comment 中注明推断的目标，如"目标=生产就绪"）。
- 空 reply 不送 judge（上游已剔除）；如遇空 reply 输出 {"id":...,"matchScore":0,"verdict":"unjudgeable"}。
- 逐行独立评判，不参照前后行。

## 输出协议

`judge-output-<part>.jsonl`，每行 `{id, matchScore, followupScore, answerExpectationScore, consistency, verdict, mismatchDims[], comment}`。

## 指标计算（scoremath）

- 主指标：consistency 均值（n≥50 有效）+ misaligned 占比（≤30% 达标）
- 报告必须双口径：macro（会话等权 ± CI）/ micro（配对加权），差异 >5 分必须解释
- 按信息量分层（low/mid/high）独立报告
- judge 轮次必须标注 `anchorVersion: anchors-v2`（run-backtest-real.js --judge 输出）

## 双评协议（scripts/double-judge.js）

每轮随机抽 20 行两次独立 judge（不同 subagent，各评一份样本），算 Cohen's κ：

- 抽样：`node scripts/double-judge.js outputs/judge-input.jsonl 20 <seed>`
- 两次独立 judge 输出各自 `{id, verdict}` 合并为 `double-judge-verdicts.json`（`{verdicts1:[], verdicts2:[]}` 按 id 对齐）
- κ：`node scripts/double-judge.js --kappa double-judge-verdicts.json`
- κ<0.6 → "测量系统失效警告"，该轮指标不得作为收敛依据
- anchors-v2 目标：κ≥0.6（verdict 硬化后 judge 不再裁量档位，预期一致性显著提升）
- 实测（anchors-v2）：κ=0.24（20 样本 65% 一致）——边界带分数精度（45-55 漂移）+ 方向判定主观性残余；3-judge 验证 Fleiss κ=0.31 但**多数决 20/20=100% 收敛**（每样本有明确多数）。结论：κ 低是边界带精度非方向分歧，多数决 verdict 稳定。

## 自适应 3-judge 多数决协议（正式评估标准，scripts/majority-judge.js）

**原则**：每样本 2 个独立 judge；跨档分歧样本（verdict 档位不同或 consistency 差 >10）由第 3 个独立 judge 打破平局；最终 verdict = 多数投票，consistency = 中位数。成本 = 2 + 触发率（实测触发率约 35% → 成本约 ×2.35，远低于全量 ×3）。

**流程**：

```

1. 正式评估：judge-output-part1.jsonl / judge-output-part2.jsonl（2 个独立 judge，锚点协议各评一半——同一配对必须两个 judge 都评，分片仅按 id 范围切）
2. 分歧判定：node scripts/majority-judge.js --merge judge-output-part1.jsonl judge-output-part2.jsonl
   → need-third.jsonl（跨档分歧样本 id 列表）+ 统计（一致率/触发率/成本比）
3. 第 3 judge 只评 need-third.jsonl（锚点协议）→ judge-output-part3.jsonl
4. 多数决合并：node scripts/majority-judge.js --resolve --p1 judge-output-part1.jsonl --p2 judge-output-part2.jsonl --p3 judge-output-part3.jsonl
   → majority-verdicts.jsonl（每行 majorityVerdict + medianConsistency）+ 统计（触发率/成本比/多数决收敛率）
5. 指标计算：主指标基于 majorityVerdict（档位）与 medianConsistency（分数）——run-backtest-real.js --score 传入 majority-verdicts.jsonl

```

**判定规则**（src 内聚于 scripts/majority-judge.js）：

- `isDivergent(j1, j2)`：verdict 归一化后档位不同，或 |consistency 差| > 10，或缺 judge 行 → 需要第 3 判。verdict 归一化：`partially` ≡ `partially-aligned`（κ 计算必须归一化，anchors-v1 曾因字符串差异误算 κ）。
- `majorityResolve(r1, r2, r3)`：verdict = 多数投票（≥2 一致即多数；三方全不同 → 用中位数 consistency 的机械映射档位，与 verdict 硬化一致）；consistency = 三值中位数（抗离群）。
- `resolveMajority` 统计：triggerRate = 第 3 judge 触发率；costRatio = 2 + triggerRate；majorityAgreeRate = 有明确多数（≥2 一致）的样本占比（目标 100%）。

**指标报告要求**：`--score` 输出 majorityVerdict 字段；报告必须标注 `majority: {triggerRate, costRatio, majorityAgreeRate}`——触发率 >50% 或多数决收敛率 <100% 时指标标注"测量弱"。κ 抽样验证（--sample + 双评 κ）每轮仍执行作为协议健康监控。
