# 提灯预测链路实现审查：训练-预测特征链路同构性 / 信息丢失 / bug 定位（impl-check）

- 审查范围：`src/predictor.js`、`src/classifier.js`、`src/backtest.js`、`src/extractor.js`、`src/store.js`、`src/index.js`、`src/gapdetect.js`、`src/contracts.js`
- 复核命令：`node demo.js`（12 节全 PASS，exit 0）；`node run-backtest-real.js`（1918 配对，复现 IMPLEMENTATION.md 定稿数字）；针对性数值脚本（见各条证据）
- 数据：C:/Users/Nuctori/.pi/agent/sessions，1918 配对，walk-forward 80/20 → train 1534 / test 384 / observed 284

## 核心问题回答：训练-预测特征链路是否同构、有无接错

**同构：是，无接错。** 证据：

- 训练侧 `learnNaiveBayes` 用 `extractPairFeatures(p.topic)`（classifier.js:78,139）；预测侧 `classify` 用 `extractPairFeatures(topic)`（classifier.js:184）——**同一函数、同一字段、同一源**（均来自 extractor 产出的 `p.topic`，backtest.js:139 原样透传）。
- 特征只含 topic，**不含 reply**：标签（用户回复→`labelUserReply`）只作监督目标，无特征泄漏。
- vocab 真实填充：`vocabSize=497`（≤500 cap），`logP`/`prior`/`concreteLogProb` 均从训练组构建（backtest.js:96 仅 train 切片，验证组只读，walk-forward 无泄漏 ✅）。
- 特征名两侧一致（同函数生成 `len:*/has-code/has-number/type:*/2-gram`），无"训练用 A 名、预测用 B 名"错配。

**但有三处"接错/没接上"（见 F-2/F-3/F-5），其中最关键的一条：**

> **分类器只在离线回测内生效；生产运行时（index.js）的 `predict` 从不传 `nb`，且模型不持久化、无在线训练回路——回测学到的参数没有被生产预测使用。**

---

## 发现清单（file:line + 严重度 + 修复建议）

### F-1（Medium，潜在 API 断裂）classifier.js:242-249 — 重复 module.exports，第二个覆盖第一个

```js
module.exports = { extractFeatures, extractPairFeatures, learnNaiveBayes, classify, LABEL_TO_BUCKET, BUCKET_OF, DEFAULT_TAU, POST_MIN }; // 231-240
module.exports = { extractFeatures, learnNaiveBayes, classify, LABEL_TO_BUCKET, BUCKET_OF, DEFAULT_TAU };                                  // 242-249
```

- 生效导出**缺少 `extractPairFeatures` 和 `POST_MIN`**（实测 `typeof require('./src/classifier').extractPairFeatures === 'undefined'`）。
- 当前无外部消费者崩溃（learn/classify 模块内自用），但 `diagnostics/stat-check.js:103-105` 已被迫镜像该函数并注释"第二个覆盖第一个"——实锤。
- 死代码 `extractFeatures`（32-38 行，旧 2-gram）仍被导出，无人使用。
- 修复：删除 242-249 行重复块（或合并两个对象）；顺带删 `extractFeatures` 死函数。

### F-2（High，架构断链）index.js:68 + predictor.js:87-99 — 在线路径永不使用分类器

- `index.js:68`：`predict({ topic, store, evidenceCount, now })` —— 无 `nb` 参数 → 永远走关键词打分路径（predictor.js:100-134）。
- classifier 模型**无任何持久化**（store.js 只持久化 taste/facts，无 NB 参数文件），在线**无训练/反馈回路**（index.js 的 `ingest` 只更新 taste store）。
- `IMPLEMENTATION.md` fix2 明确写"在线路径（无 nb）不变"——是文档化的范围决策，但意味着 **NFR-02 对抗/引导学习只是回测测量装置，效果门提升无法到达生产预测**。真实使用中"对抗/引导准确率低"无法通过已实现的机制改善。
- 修复建议：把 NB 参数纳入持久化（model.json 增加 `classifier` 段），在线 checkpoint 用 `learnNaiveBayes` 增量重训 + `predict` 传 `nb`；或在文档中显式声明"分类器仅回测用"并降级 NFR-02 目标。

### F-3（High，校准缺陷）classifier.js:124-131, 146-153 — Laplace 平滑分母 N_b+1 未按 vocab 归一化，未见过 gram 概率失真

- `logP[b][g] = log((df+1)/(N_b+1))`：对 vocab 求和不等于 1（非合法概率分布）。注释"LLR 用 odds 语义"（124 行）与现状不符——fix2 已改为 logPost+softmax+先验（174-180 行），但分母没跟着改。
- 数值验证（真实桶大小）：一个在 accept 出现 3 次、adversarial 从未出现的 gram，模型算出的条件概率 adv(1/181=0.0055) > accept(4/965=0.0041)，**每 gram 给对抗 +0.29 log 单位，方向与数据相反**；小桶 N=10 时差距放大到每 gram 3.1 log 单位（22.7x）。标准归一化 (df+1)/(N_b+V) 则方向正确。
- 决策面含文档长度依赖的桶大小项 `|G|·log(N_b+1)`：长文档（|G| 大）时该项以数十 log 单位压制逐特征证据，决策由桶大小而非内容主导。
- 实测影响：384 个测试样本中 **59 个决策在 N+1 vs N+V 之间翻转**。讽刺的是当前 N+1 形式在本数据集 guidAcc=0.240 > 标准 0.130（失真与"罕见技术内容→追问标签"偶然正相关，掩盖了缺陷）。
- 修复建议：分母改 `N_b + vocabSize`（或 Dirichlet 后验均值），并重调 `DEFAULT_TAU=1.5`/`POST_MIN=0.3`（门槛是按当前失真面调出来的）；勿在未重调门槛时直接改。

### F-4（Low，文档漂移）classifier.js:1-7 / predictor.js:84 / IMPLEMENTATION.md:147

- classifier.js 顶部文档仍写"决策 = LLR，max(advLLR,guidLLR)≥tau"——实际是 logPost+softmax+相对先验提升门槛（fix3）。
- predictor.js:84 写"默认 DEFAULT_TAU=0.5"——实际 `classifier.js:25` 是 **1.5**。
- IMPLEMENTATION.md:147 写"posteriors 字段改为 {advLLR, guidLLR}"——实际 classify 返回软最大后验 `{accept,adversarial,guidance}`（228 行）。
- 修复：三处注释对齐代码。

### F-5（Medium，特征增强名不副实）classifier.js:104-122 + extractor.js:180 — fix3 合成特征大半没进 vocab

实测（train=1534, dfCut=floor(0.9×1534)=1380）：

| 特征 | df | 结果 | 原因 |
| --- | --- | --- | --- |
| has-number | 1401 | 出局 | > dfCut，被 dfMax 高频过滤 |
| len:long | 0 | 出局 | 真实数据 0/1918 topic >300 字符——extractor.js:180 `text.slice(0,200)` 截断使其永不可达 |
| type:方案/设计/实现/分析/报告/计划/回答/修复/重构/架构/建议（11/12） | 3-140 | 出局 | odds-ratio 与 df 双排序均不入前 250（disc/freq 各半，union≤500） |
| len:short / len:mid / has-code / type:代码 | — | 存活 | — |

- 即"第 3 轮特征增强"中约 80% 的合成特征从未进入模型（vocab≈497 几乎全是 2-gram）。`len:mid` 恰好卡线存活（df=1360<1380），是全局判别力第一的特征（stat-check chi2=475.5）。
- 修复建议：截断从 200 放开到 300+（或 len 特征改用截断前长度）；dfMax 过滤改为"桶内 df 上限"而非全桶 df；type:* 特征提高优先级或改为特征加权而非硬截断。

### F-6（Medium，标签噪声）extractor.js:117-132 — labelUserReply 正则优先级把对抗/追问混标

- `MISSING_RE` 最先匹配："不行，为什么这么复杂？"→ missing-info（实际是 reject）；"不要重构，怎么改？"→ missing-info。
- `ACCEPT_RE` 含单字"好/对"："好，但这里要改"→ accept（实际是 minor-change）；"对，继续做 X"（新指令而非反应）→ accept。
- 训练与评估共用同一标签器 → 回测自洽但偏离真值；模型学的是"预测标签器的正则输出"，非真实用户反应。
- 修复建议：MISSING_RE 降优先级或要求"纯疑问句"（无否定词）；ACCEPT_RE 去掉单字"好/对"或要求前无转折词。

### F-7（Medium，契约漂移）contracts.js:22 vs classifier.js:222 — Predict 契约 4 类 vs 分类器可输出第 5 类

- 契约文档 `expectedChoice ∈ accept|minor-change|major-change|reject`，但 classifier 可输出 `missing-info`（221-223 行）。`checkPrediction`（contracts.js:69）只查字段存在不查枚举 → 静默通过。
- 回测内 isGap 按字符串比对能工作，但下游（gapdetect/审计/CLI）看到 5 类时行为未定义。
- 修复：契约枚举加 `missing-info`，或在 predictor 输出层把 missing-info 映射为 accept+低置信（保守）。

### F-8（Medium，口径不一致）gapdetect.js:59-62 vs backtest.js:146 — 同一事件的在线/回测语义相反

- 回测：`expectedChoice === 'missing-info'` 且实际标签 missing-info → **命中**（isGap 相等）。
- 在线：实际标签 missing-info → 一律记 `type:'unknown'` 缺口（59-62 行），即使预测正确也是缺口。
- 即 NFR-02 主门奖励的能力，运行时把正确预测当缺口计。修复：gapdetect 对 `actual==='missing-info' && actual===expected` 记 match（或保持 unknown 但回测也按 unknown 计）。

### F-9（Low，边缘健壮性）classifier.js:105 / 219

- `prob(b,g)` 分母 `bucketN[b]`：某桶 0 样本 → 0/0=NaN 进排序比较器（disc 顺序不确定）；logP 空桶全 0 + prior=0→1e-9，结果退化为其他桶。真实数据三桶均非空，仅构造/冷数据边缘触发。
- 对抗桶内具体类（211-219 行）同样用 N+1 分母，concreteN 更小 → 小类（major/minor）未见过 gram 通胀更严重。
- 修复：分母加 `Math.max(bucketN[b],1)`；具体类 LLR 同样改 N+V。

### F-10（Note）backtest.js:97-121 — "定期重建模拟"不重训分类器

- 重建循环只重建 taste store；`nb = learnNaiveBayes(train)`（96 行）一次性训练，验证期模型冻结。对 80/20 评估方法学正确（防泄漏），但"重建"语义不含分类器滚动更新——与 FR-19"定期重建"的模型再学习意图有落差。
- 修复：若目标含"模型随窗口滚动"，需在重建点用窗口内数据重训 nb（注意防泄漏设计）。

---

## 正面确认（无问题项）

- 阈值比较方向、类别独立门槛：**正确**（classifier.js:210-227——adv 需 `advLR≥tau ∧ advP≥0.3 ∧ advLR≥guidLR`，guid 需 `guidLR≥tau ∧ guidP≥0.3 ∧ guidLR>advLR`，否则 accept 兜底；平局归对抗，保守方向）。
- 标签映射链路：**一致**——`labelUserReply` 输出 5 类 + unobservable → `LABEL_TO_BUCKET`（9-16 行）→ 三桶；`isGap` 字符串精确比对，与 classify 输出空间完全对齐（accept/reject/minor-change/major-change/missing-info）。
- 冷启动与门槛：nb 路径置信 clip 0.1-0.9、冷启动强制 0.3（predictor.js:98-99）→ requireExposure 语义保持。
- 回测防泄漏：train/test 时间序切分（backtest.js:79,83-84），分类器只学 train（96 行），验证组只读 ✅。
- 复现性：`node run-backtest-real.js` 精确复现 IMPLEMENTATION.md 定稿（advAcc=0.000/n=46、guidAcc=0.240/n=100、passAcc=0.761/n=238、acc=0.637、主门 0.164 FAIL）；`node demo.js` 12 节全 PASS。

## 结论

预测链路的**训练-预测特征链路同构、无接错**（learn/classify 同函数同字段，vocab 真实填充）。真实回测对抗/引导准确率低的成因按影响排序：

1. 标签/特征信息本身弱且时间漂移严重（stat-check.md 已证：验证组 log-odds 平衡准确率 0.456，top-50 判别 gram 在验证组基本消失）——能力边界，非本轮实现缺陷；
2. **运行时未接入分类器**（F-2）——机制上"修了也到不了生产"；
3. **Laplace 归一化失真**（F-3）污染决策面（59/384 决策与标准形式不同），且当前 guidAcc 部分来自该失真的偶然正相关；
4. **fix3 合成特征大半没进 vocab**（F-5）——"特征增强"实际未生效；
5. 标签器正则优先级噪声（F-6）注入训练与评估。

无 blocker（无崩溃/无回归，demo 全绿，回测数字诚实可复现）；F-2/F-3/F-5 为下一步迭代的优先修复项。
