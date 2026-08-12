# 提灯 judge 任务模板（锚点校准 + 三维子分）

> 协议版本：anchors-v1（src/judge-anchors.js）。所有 judge 轮次必须使用本模板 + 锚点注入，否则指标不可跨轮比较。
> 背景：v16 与 v11 同配置 judge 差 30 分——宽松度漂移；锚点 + 双评是压制漂移的强制协议。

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

{judgeAnchorPrompt()}   ← 锚点注入段（src/judge-anchors.js 生成，必含）

## 任务

对照"模型预测的用户反应"（predictedIntent）与"用户实际回复"（reply），评三维子分：

1. matchScore (0-100)：预测的追问/反应话题 vs 用户实际话题的对齐度（逐字吻合≈85，方向对话题偏≈62，方向错≈38）
2. followupScore (0-100)：若预测为追问/引导，追问本身质量（痛点 × 必要性：是否触及用户真实关切、是否该问）；
   非追问预测时给 0 并注明
3. answerExpectationScore (0-100)：用户实际回复作为"标准答案"的可靠度（信息量/相关性/真实性；
   空回复或 steering/自动化消息给 0——低质量回答的配对必须降权）

consistency = 0.5·matchScore + 0.3·followupScore + 0.2·answerExpectationScore
**（anchors-v1-fixed 修正：非追问预测 followupScore=0 或 null → consistency = matchScore，followup 权重并入 match——原公式对 accept/minor 类结构性压分，逐字命中"好，继续"也被压到 misaligned 边界；合成统一由 src/scoremath.js synthesizeConsistency 执行，readJudgeOutput 读回时按三维子分重算）**

verdict 由 consistency 映射：
  consistent（>80）/ partially-aligned（50-80）/ misaligned（<50）
  under-specified：预测缺信息导致用户追问（不矛盾但信息不足）——给 consistency 值但 verdict 记 under-specified

## 输出（JSONL，每行一个）

{"id":"...","matchScore":..,"followupScore":..,"answerExpectationScore":..,
 "consistency":..,"verdict":"consistent|partially-aligned|misaligned|under-specified",
 "mismatchDims":["方向|范围|优先级|约束|验收标准"],"comment":"一句理由（引用用户实际措辞）"}

## 纪律

- 锚点 A1/A2/A3 是硬参照：预测"会追问 X"实际"X 是什么"→85；预测"会追问安装细节"实际"readme 要设计哲学"→62；
  预测"会接受交付"实际"库装了吗"→38。每次打分先对照锚点再落笔。
- 不得因预测写得详细/有理而加分——只按与用户实际回应对齐程度打分。
- 空 reply 不送 judge（上游已剔除）；如遇空 reply 输出 {"id":...,"consistency":0,"verdict":"unjudgeable"}。
- 逐行独立评判，不参照前后行（除非需判断 under-specified 的追问必要性）。
```

## 输出协议

`judge-output-<part>.jsonl`，每行 `{id, matchScore, followupScore, answerExpectationScore, consistency, verdict, mismatchDims[], comment}`。

## 指标计算（scoremath）

- 主指标：consistency 均值（n≥50 有效）+ misaligned 占比（≤30% 达标）
- 报告必须双口径：macro（会话等权 ± CI）/ micro（配对加权），差异 >5 分必须解释
- 按信息量分层（low/mid/high）独立报告
- judge 轮次必须标注 `anchorVersion: anchors-v1`（run-backtest-real.js --judge 输出）

## 双评协议（scripts/double-judge.js）

每轮随机抽 20 行两次独立 judge（不同 subagent，各评一份样本），算 Cohen's κ：

- 抽样：`node scripts/double-judge.js outputs/judge-input.jsonl 20 <seed>`
- 两次独立 judge 输出各自 `{id, verdict}` 合并为 `double-judge-verdicts.json`（`{verdicts1:[], verdicts2:[]}` 按 id 对齐）
- κ：`node scripts/double-judge.js --kappa double-judge-verdicts.json`
- κ<0.6 → "测量系统失效警告"，该轮指标不得作为收敛依据
