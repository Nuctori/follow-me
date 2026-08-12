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

对照"模型预测的用户反应"（predictedIntent）与"用户实际回复"（reply），评三维子分：

1. matchScore (0-100)：预测的追问/反应话题 vs 用户实际话题的对齐度。先对照 8 锚点定尺度：
   A1 逐字=85 | A2 方向对话题偏=62 | A3 方向错=38 | A4 冒烟测试反馈=70 | A5 信息缺失=55 |
   A6 短接受=80 | A7 长指令=45 | A8 元层质问=75
2. followupScore (0-100)：若预测为追问/引导，追问本身质量（痛点 × 必要性：是否触及用户真实关切、是否该问）；
   非追问预测时给 0 并注明
3. answerExpectationScore (0-100)：用户实际回复作为"标准答案"的可靠度（信息量/相关性/真实性；
   空回复或 steering/自动化消息给 0——低质量回答的配对必须降权）

consistency = 0.5·matchScore + 0.3·followupScore + 0.2·answerExpectationScore
（非追问预测 followupScore=0 或 null → consistency = matchScore，followup 权重并入 match；合成统一由 src/scoremath.js synthesizeConsistency 执行）

## verdict 硬化（judge 不裁量档位）

verdict 不由 judge 判断，由 matchScore 机械映射（src/judge-anchors.js verdictFromMatchScore）：
  matchScore > 80 → consistent
  matchScore 50-80 → partially-aligned
  matchScore < 50 → misaligned
under-specified 仅在预测文本明确声明"信息不足"且用户实际追问时，由 judge 标注（否则不用）。

## 输出（JSONL，每行一个）

{"id":"...","matchScore":..,"followupScore":..,"answerExpectationScore":..,
 "consistency":..,"verdict":"consistent|partially-aligned|misaligned|under-specified",
 "mismatchDims":["方向|范围|优先级|约束|验收标准"],"comment":"一句理由（引用用户实际措辞）"}

## 纪律

- 先做校准轮（3 校准样本），对照标准答案后再评正式样本。
- 每次打分先对照 8 锚点再落笔。不得因预测写得详细/有理而加分——只按与用户实际回应对齐程度打分。
- 空 reply 不送 judge（上游已剔除）；如遇空 reply 输出 {"id":...,"matchScore":0,"verdict":"unjudgeable"}。
- 逐行独立评判，不参照前后行。
- 分歧判例（anchors-v1 实测）：预测核心关切未发生时——若"放行/继续"半分支命中按 A2/A6 尺度（55-80），
  若完全无关按 A3（38）；候选式预测（"或短指令继续"）命中任一候选：逐字命中按 A1/A6（80-85），
  仅方向命中按 A2（62）。
```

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
