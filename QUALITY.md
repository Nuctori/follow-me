# QUALITY.md — v0.1 质量门审计报告（§8 协议 · 静态审计轮）

> 审计方式：只读。对照 REQUIREMENTS.md v0.2（§3 FR / §6 最小闭环 / §8 循环协议）、DESIGN.md §9（已知坑）、IMPLEMENTATION.md，逐文件核对 src/ 全部 9 文件，并实跑 `node demo.js` 复核自检与回测数字。
> 日期：2025-08-11 · 审计范围：质量门（FR 覆盖矩阵 + YAGNI + 已知坑 + 自检脚本），效果门不在本报告范围（见 §5 残余风险）。

## 0. 执行记录

```
== 1. 契约校验（FR-02） ==  PASS
== 2. store 原子写 + 证据幂等（FR-08/FR-16） ==  PASS
== 3. L0 生效门槛：独立证据 ≥2（C-10 裁决） ==  PASS
== 4. 冷启动 prior（FR-09） ==  PASS
== 5. 缺口检测 + 探针 + 介入地板（FR-07/FR-10） ==  PASS
== 6. 自主度滞回规则（FR-12） ==  PASS
== 7. 定期重建：事实层保留（FR-19） ==  PASS
== 8. 模拟用户回路（FR-01/FR-03/FR-05/FR-11） ==  PASS
   指标: {"exposureGapRate":1,"probeGapRate":0,"acceptanceRejectRate":null,"exposureTotal":1,"probeTotal":1,"timeouts":0}
== 9. 离线回测（FR-20/NFR-02） ==  PASS
   回测: total=42 train=33 test=9 observed=9
   acc=1 baseline=0.667 wilsonLower=0.701 last10=0.9
   gates: aboveBaseline=true last10AtLeast60=true → 门判定 PASS
== 10. QA 配对标签映射（FR-20） ==  PASS
✅ 全部自检通过。exit 0
```

独立复核（非自检自证）：

- `acceptanceRejectRate` 在任意 deliverable-done 后为 **NaN**（JSON 序列化为 null）——自检未断言该项，假绿。
- 冷启动后（证据 ≥10）置信度恒 ≥0.5 → `requireExposure` 恒 false（无关键词 topic 与强 reject topic 均为 0.5/false）。
- 未回收暴露（checkpoint 产出后无 user-choice）直接 `deliverable-done` → 正常返回，无任何拦截（FR-15 守卫缺失）。
- mismatch 回流后 basis 条目 value 不变，新增 topic 派生键（FR-08 信用分配未接通）。

## 1. FR 覆盖矩阵（最小闭环范围，FR-01..20）

图例：✅ 实现且证据确凿 · 🟡 部分实现（列差距） · ❌ 未实现

| FR | 需求要点 | 实现证据（文件:行） | 判定 | 差距说明 |
| --- | --- | --- | --- | --- |
| FR-01 系统边界+宿主事件 | 4 事件消费、提灯=意图代言层 | src/index.js:33-40（emit 4 事件 switch）、src/contracts.js:52（HOST_EVENTS） | ✅ | 重放一致性依赖 Math.random 预测 id（见 Q-12） |
| FR-02 组件契约 | 5 类契约 + 纯函数 + store.commit | src/contracts.js:7-82（typedef + check* 校验） | ✅ | — |
| FR-03 意图声明确认 | 声明全文+确认/修改；不确认→最低自主度+首轮暴露 | src/cli.js:14-29（intentDeclaration）、src/index.js:50-63（confirmed→证据回流） | 🟡 | 不确认时无最低自主度兜底（Q-07）；确认/修改两动作在 CLI 文案有、宿主侧无状态区分 |
| FR-04 预测+置信传播 | 4 类别、乘法链、<0.5 强制暴露 | src/predictor.js:14-19（KEYWORD_MAP）、37-78（predict）、76（0.5 门）、src/predictor.js:81-83（isGap） | 🟡 | 置信 = 0.5+0.1×hit 线性近似（已文档声明裁剪）；冷启动后门空转（Q-04）；乘法链未实现 |
| FR-05 暴露交互+澄清轮次 | 逃生口、上下文卡片、≤2 轮预算、超时计缺口、反馈可见性 | src/cli.js:32-49（exposurePrompt：4 选项+逃生口+卡片+反馈可见性）、src/cli.js:72-82（promptUser 超时→null）、src/gapdetect.js:54-58（timeout→gap） | 🟡 | <0.5 直给自由输入分支缺失（Q-06a）；澄清轮次预算/停止判据缺失（Q-06b）；contradiction 类型缺失（Q-06c） |
| FR-06 证据分级 | 三态、被动接受=弱、噪声折扣、沉默通过零权重 | src/index.js:87-90（match 仅计数不入模型）、src/index.js:81-86（override=强证据）、src/extractor.js:10-19（噪声分类） | 🟡 | context 折扣 discount 变量为死代码（Q-11）；clicked-recommendation 态无消费者（设计内，未加回） |
| FR-07 强制探针 | 10% 探针、介入地板、暴露数下限 | src/gapdetect.js:74-78（shouldProbe：floor+10%）、src/autonomy.js:45-55（exposureFloor hold） | ✅ | — |
| FR-08 缺口回流+信用分配 | basisKeys 绑定、幂等、双写、负证据 | src/predictor.js:44-54（basisKeys 收集）、src/store.js:14-17/88-107（指纹幂等）、src/store.js:135-159（rebuild） | 🟡 | 回流不更新 basis 条目（Q-03）；负证据路径/版本回滚未实现（§6 未列入，记录） |
| FR-09 冷启动+门槛 | prior、证据 <10 冷启动、≥2 生效、unknown 不写入 | src/predictor.js:9-10（prior 0.3/N=10）、src/store.js:119-126（activeTaste≥2）、src/gapdetect.js:59-62（unknown） | ✅ | unknown 降置信语义无载体（v0.1 不存 confidence，C-01 裁剪，文档已声明） |
| FR-10 指标+事件流 | 三口径、结构化事件流、收敛曲线、地板协议 | src/gapdetect.js:89-99（rates）、30-34（事件流 append）、src/gapdetect.js:81-86（recordAcceptance） | 🟡 | **acceptanceRejectRate=NaN（Q-01）**；收敛曲线/时延/地板协议未实现（§6 未列入，记录） |
| FR-11 交付审计 | 验收清单布尔核对、对抗性检查点 | src/cli.js:52-66（acceptanceChecklist+adversarialPoints）、src/index.js:103-107 | ✅ | 内容级品味审计=Y-07 明确不做 ✓ |
| FR-12 自主度调节 | 手动旋钮、滞回、上下限、跃迁通知 | src/autonomy.js:7-55（LEVELS/HYSTERESIS/decideMove/set/setMax） | ✅ | 跃迁通知机制缺失（history 有记录，通知宿主自行消费，低） |
| FR-13 验收拒绝+信任恢复 | 拒绝=最高权重缺口、强制重置 | src/index.js:95-101（recordAcceptance→set(0)） | ✅ | 恢复期细节=§6 明确不做 ✓ |
| FR-15 状态约束 | **缺口未决禁止 done**、里程碑检查点 | 无 | ❌ | **守卫完全缺失（Q-02）**，§6 明确要求"守卫仍实现" |
| FR-16 持久化+单写者 | 写者映射、原子写、mtime 校验、游标校验重放 | src/store.js:55-72（temp+fsync+rename+mtime 冲突放弃）、src/extractor.js:71-96（SessionCursor） | 🟡 | 游标类存在但未接线（Q-05）；cursor.save 无 fsync（Q-10）；version 无校验（Q-13） |
| FR-17 坏数据处理 | 坏行跳过+日志+未观测 | src/extractor.js:99-113（readJsonL badLines）、src/backtest.js:92（missing-info 跳过） | 🟡 | 未观测标记不进事件流、坏行不进审计日志（Q-09） |
| FR-18 信道噪声 | ε 分级、抽取抽查 | src/extractor.js:10（EPSILON）、37-61（epsilon 字段） | 🟡 | ε 无下游消费者（Q-09）；20 条抽查协议不存在（§6 未列入，记录） |
| FR-19 定期重建 | 窗口重建、事实层永保、重建即遗忘 | src/store.js:135-159（rebuild）、src/backtest.js:75-83（重建模拟） | ✅ | windowSessions 用 slice(0,N) 近似（低） |
| FR-20 离线回测 | QA 配对、walk-forward、基线、Wilson | src/backtest.js:26-53（collectQAPairs）、59-131（runBacktest/evaluateGates）、src/extractor.js:117-184（extractQAPairs/labelUserReply） | 🟡 | last10 分母固定 10，样本 <10 时门失真（Q-08） |

**覆盖统计**：✅ 11 · 🟡 8 · ❌ 1。最小闭环第 1-11 项（§6）除 FR-15 守卫外均有落地。

## 2. YAGNI 遵守（§6「明确不实现」9 项）

| 不做项 | 核查 | 结论 |
| --- | --- | --- |
| 输入推荐 UI（Y-01） | 全库无推荐代码；predictor 只输出 4 类别预测，无候选注入 | ✅ 无范围外代码 |
| 自动自主度调节器（FR-12 手动旋钮） | autonomy.js:decideMove 是 FR-12 要求的滞回规则**规格纯函数**，无任何调用点（grep 仅 demo 单测），非自动调节器实例 | ✅ 合规（规则定义 ≠ 实现） |
| 内容级品味审计（FR-11 仅清单核对） | cli.js acceptanceChecklist 为布尔清单 + 对抗点 | ✅ |
| FSM 框架（守卫仍实现 FR-15） | 无状态机代码；但**守卫部分未实现 → Q-02** | ⚠️ 框架未实现 ✓，守卫缺失 ✗ |
| L1/L2/L3 完整层 | contracts 仅 layer 字符串枚举；store 只持久化 L0 taste + facts；extractor 只产 L0；L3 缓冲不持久化 | ✅ |
| 完整置信度衰减数学（Y-08） | 无 T½/exp 衰减函数；predictor 线性近似（文档声明） | ✅ |
| 多进程部署（NFR-10） | 单进程纯 sync，零依赖（无 node_modules） | ✅ |
| 完全 YOLO 数天形态（Y-14） | 无 YOLO/跨日逻辑 | ✅ |
| 信任恢复完整机制（FR-13 仅重置） | 仅 set(0) 重置 + history 记录 | ✅ |

结论：9 项中 8 项干净，1 项（FSM 的"守卫仍实现"部分）违反 → 并入 Q-02。

## 3. 已知坑规避（DESIGN §9 + 专项）

| 坑 | 核查 | 结论 |
| --- | --- | --- |
| H1 blocked 结论不被超时覆盖丢失 | 超时→gap 事件追加（gapdetect.js:54-58）✓；但缺口未决时无 done 拦截 → 未决结论仍可被宿主流程覆盖 | ⚠️ 半规避（缺 Q-02 守卫） |
| M1 失败默认介入 fail-closed | 超时计缺口 ✓、commit 冲突放弃 ✓（store.js:59-62）；组件异常无 try/catch → 无"无法预测→默认介入"兜底 | 🟡 部分（NFR-09 覆盖不全） |
| M2 跨会话状态清理 | cursor validFor 校验存在但未接线；GapDetector 指标为进程内存态（天然无残留）；taskStart 重置 taskForceConfirm ✓ | 🟡 部分 |
| M3 单写者 | model.json 仅 IntentStore、events.jsonl 仅 GapDetector、cursor.json 仅 SessionCursor（各文件内唯一写者类） | ✅ |
| FR-05 超时计缺口 | gapdetect.js:54-58 + cli.js:72-82（promptUser 超时→null）+ demo 第 5 节断言 | ✅ |
| FR-16 原子写 | store.js:55-72 temp+fsync+rename ✓（cursor 路径缺 fsync，Q-10） | 🟡 |

## 4. 问题清单

| # | 严重度 | 位置 | 问题 | 依据 | 建议 |
| --- | --- | --- | --- | --- | --- |
| Q-01 | **high** | src/gapdetect.js:90 | `acceptanceRejectRate` 恒为 NaN：`r()` 读 `m.gaps`，而 acceptance 指标计数的是 `rejected`（81-86 行）。任意 deliverable-done 后三口径之三损坏，事件流/指标输出含 NaN（JSON 序列化为 null）。自检第 8 节未断言该项 → 假绿 | 实测：`recordAcceptance(true/false)` 后 `rates().acceptanceRejectRate = NaN`；demo 输出 `"acceptanceRejectRate":null` | 改 `r()` 为按 `rejected/total` 计算（1 行）；demo 第 8 节补 `assert` 断言三口径均有限数 |
| Q-02 | **high** | src/index.js:95-108（缺失） | FR-15「缺口未决禁止 done」守卫未实现：无未决预测跟踪，checkpoint 产生暴露后未经 user-choice 直接 deliverable-done 正常返回。§6 明确"FSM 框架不实现但守卫仍实现"；与 DESIGN §9 H1 同源 | 实测：未回收暴露 + deliverable-done 返回正常无拦截字段；grep 无 pending 跟踪 | 在 GapDetector/Lantern 增加 outstanding 计数（checkpoint+1 / user-choice 或超时-1）；deliverable-done 时 outstanding>0 → 返回 blocked 状态并记入事件流（fail-closed），或强制要求宿主先回收 |
| Q-03 | medium | src/predictor.js:44-54 + src/index.js:81-86 | FR-08 信用分配未接通：basisKeys 仅收 value≥0.7 条目（通常为空，因单条初始置信 ≤0.6），且 mismatch 回流写 topic 派生新键而非 basis 条目 | 实测：预测 basisKeys=[]；reject 回流后 basis 条目 value 不变，store 出现 `taste.方案设计` 新键 | 回流改为对 basisKeys 命中的条目调 applySignal（局部化更新）；或至少将 basisKeys 并入新键的 evidence 引用 |
| Q-04 | medium | src/predictor.js:58-59 | FR-04 置信门冷启动后空转：`confidence = 0.5+0.1×hit` 下界 0.5，证据 ≥10 后恒 ≥0.5 → requireExposure 恒 false；无关键词猜测与强 reject topic 同输出 0.5/false。乘法链语义（依赖基置信连乘）未实现，basis 条目自身置信不参与 | 实测：证据 10 条后 `predict(无关主题)` 与 `predict(不要这个太复杂砍掉)` 均为 confidence=0.5、requireExposure=false | 属 IMPLEMENTATION.md 已声明的裁剪；建议置信加入 topic 打分归一（如 0.5+0.1×hit−0.1×negHit）使负信号能压到 <0.5；留待效果门迭代 |
| Q-05 | medium | src/extractor.js:71-96 + src/index.js:29 | SessionCursor（游标校验/重放）已实现但未接线：index.js 仅 `this.cursor=null`，无增量消费路径。FR-16「会话开始校验 cursor 与 JSONL 实际行数，不一致重放」与 FR-01 重放可测条款未生效（死代码） | grep：SessionCursor 无调用点（仅导出） | Lantern 增加可选 sessionFile 参数，接入 validFor/save；或从 v0.1 交付中显式移除并记录为推迟 |
| Q-06 | medium | src/cli.js:32-49、src/gapdetect.js:59-62 | FR-05 三子项缺失：(a) 置信 <0.5 时"直接自由输入而非选项"分支不存在（exposurePrompt 恒给 4 选项，忽略 requireExposure）；(b) 澄清轮次预算 ≤2 轮/任务 + 停止判据无实现；(c) contradiction（前后不一致→记录不追问）类型无实现，missing-info 直接计 unknown | 代码核对：cli.js 无 requireExposure 分支、无轮次状态；gapdetect 仅 missing-info 分支 | (a) index.js _onCheckpoint 中 requireExposure 时改用自由输入提示（1 处分支）；(b)(c) 记录进已知问题清单，随交互形态落地 |
| Q-07 | medium | src/index.js:50-63 | FR-03「不确认 → 默认最低自主度并首轮暴露缺口」未实现：`ev.confirmed` 缺失时仅不回流证据，不重置自主度；autonomy 默认 0.3 仅构造函数时有效 | 代码核对：_onTaskStart 无 unconfirmed 分支 | 未确认时调 `autonomy.set(0,'unconfirmed')`（一行）；首轮暴露已由 FR-07 地板覆盖 |
| Q-08 | low | src/backtest.js:112-115 | last10Accuracy 分母固定 10：observed<10 时失真（如 5/5 → 0.5 误判失败）。demo observed=9 恰好掩盖 | 代码核对：`last10Correct / 10` 与 `last10.length` 无关 | 分母用 `Math.min(10, last10.length)` |
| Q-09 | low | src/extractor.js:10,37-61 + src/backtest.js:92 | FR-18 ε 无下游消费者（predictor/store 均不读 epsilon，"ε 进入置信度计算语义"未落实）；FR-17 坏行不进审计日志、预测未真正标记"未观测"（仅在回测层跳过） | 代码核对：epsilon 仅随 signal 传递；badLines 仅计数返回 | ε 语义随 Q-04 置信重构一并接入；坏行记录追加到事件流（1 行） |
| Q-10 | low | src/extractor.js:88-93 | SessionCursor.save 仅 temp+rename，无 fsync，不满足 FR-16 原子写要求的 fsync 环节（模型路径已满足） | 代码核对 | 与 store.commit 同构补 fsync |
| Q-11 | low | src/extractor.js:30-32 | FR-06 上下文限定语折扣（discount=0.7）为死代码：信号 value 硬编码 0.7/0.5，discount 从不参与计算 | 代码核对：discount 赋值后无引用 | 删除死变量或让 value 乘 discount |
| Q-12 | low | src/predictor.js:70 | 预测 id 含 Math.random → 同输入重放产物不确定，FR-01「同会话事件可重放得到一致结果」不成立 | 代码核对 | id 用 `now-${topicHash}` 确定性派生 |
| Q-13 | low | src/store.js:39-45 | FR-16「commit 前校验版本/mtime」只实现 mtime；version 字段仅存储不校验（版本冲突不检测） | 代码核对 | 有第二写者场景时再补版本号比对（v0.1 单写者下低风险） |
| Q-14 | low | src/index.js:96 | `recordAcceptance(ev.accepted !== false)`：宿主漏传 accepted 字段时静默按验收通过处理，与 NFR-09 fail-closed 方向相悖 | 代码核对 | 缺省改为按未确认处理（false 化）或显式要求字段必传 |
| Q-15 | low | src/backtest.js:79 | 重建模拟的 windowSignals 用 `slice(0, windowSessions)` 截断且信号为合成键 `taste.rebuild`，与 FR-19「最近 50 会话」语义有偏差（按条数截断而非按会话） | 代码核对 | 按 sessionId 去重计数后截断 |

## 5. 残余风险（记录，不进修复循环）

- **效果门未过（前哨）**：IMPLEMENTATION.md 记录的 1839 配对真实数据回测 acc=0.787 vs baseline=0.848（aboveBaseline=false）——属 §8.1 第②门，本报告（第①门）不裁决；方向为类别先验失衡 + 否定词误判（对应 Q-04 置信/打分重构建议）。
- 回测 acc=1.0 为同风格 fixture 数据产物（demo 第 9 节），不代表真实数据表现（IMPLEMENTATION.md 已声明）。
- FR-10 收敛曲线/地板协议、FR-05 澄清轮次、NFR-01 介入成本测量未在 §6 最小闭环清单内，未实现属范围外，非问题。
- 交互三处提示为纯函数，实际交互由宿主驱动（设计内：提灯=意图代言层），超时→缺口的接线责任在宿主侧，已由契约与单测兜底。

## 6. 质量门结论

**FAIL（0 blocker，2 high 必修）**

按 §8.3 预注册标准（pass = 0 blocker + 0 high，high 无推迟理由）：

- Q-01（high）：三口径之三 acceptanceRejectRate = NaN——FR-10 核心交付物损坏，修复成本 1 行 + 补 1 条自检断言。
- Q-02（high）：FR-15「缺口未决不得 done」守卫缺失——§6 明确要求实现，与 H1 同源，修复成本为小型 outstanding 计数守卫。

其余 13 项（medium×5、low×8）按 §8.2 分级响应规则**只记录不进循环**。

修复方向明确、改动面小（合计 <30 行），建议进入 §8.1 第①门 fail → worker 增量修复（只修 Q-01/Q-02）→ 重新审计。不触发轮数上限/熔断（第 1 轮）。
