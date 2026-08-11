# 生产就绪缺口诊断（diag-prod）— 提灯 v0.1

> 方式：只读审计 + 实测验证（不改任何源文件）。
> 依据：VERIFICATION.md §5（R-1..R-8）、QUALITY.md（Q-01..Q-15）、src/index.js、src/cli.js、src/predictor.js、src/store.js、src/gapdetect.js、src/classifier.js、demo.js、run-backtest-real.js、DESIGN.md、REQUIREMENTS.md。
> 实测：`node demo.js`（16 节全 PASS，exit 0）；19 个 src/*.js `node --check` 全过；宿主事件模拟脚本端到端跑通（见 §1）；4 项已知问题行为复现（见 §2/§3）。
> 注：任务引用的 `plan.md` / `progress.md` 在仓库中不存在（仓库为 DESIGN/REQUIREMENTS/QUALITY/VERIFICATION/IMPLEMENTATION 五文档制）。

---

## 1. 在线路径（R-5）：nb 加载 / retrainClassifier / 宿主事件接线 — 可真实运行，实测证明

**结论：在线路径代码完整可运行，不是死代码；但缺示例脚本、缺文档、且最先进的预测形态（LLM 预测器 FR-22）未接线在线。**

### 1.1 接线链（代码核对，全链路通畅）

| 环节 | 位置 | 状态 |
| --- | --- | --- |
| nb 加载 | src/index.js:29 `this.nb = this.store.classifier()`（model.json v2 持久化段，store.js:43/169-172） | ✅ 构造时从磁盘加载 |
| 重训入口 | src/index.js:52-59 `retrainClassifier(pairs)` → `learnNaiveBayes` → `setClassifier().commit()` | ✅ 训练 + 原子落盘 |
| 生产预测 | src/index.js:80 `predict({..., nb: this.nb, ctx: ev.ctx})`；predictor.js:102 `nb && nb.trained` 分支 | ✅ 走分类器；host 不传 ctx 时优雅降级（classifier.js:62-71 `ctx.advSeen | | 0`） |
| 4 事件 | src/index.js:34-42 `emit()` switch | ✅ |
| 缺口回收守卫 | src/index.js:30/86/96/113-119 `_pendingExposures` | ✅ Q-02 已修 |
| 验收拒绝率 | src/gapdetect.js:96 `rejected/total` | ✅ Q-01 已修（demo 第 5 节断言 0.5） |

### 1.2 实测（宿主事件模拟脚本，等价于未来 examples/online-host.js）

```
[A] retrain: {"trained":true,"vocabSize":40} | nb loaded at ctor: true
[B] nb loaded from disk: true vocabSize= 40        ← 进程重启后从 model.json 加载分类器 ✅
[B] checkpoint prediction: accept conf= 0.3 requireExposure= true source= probe
[B] user-choice gap: match
[B] deliverable done: {"blocked":false,"rejected":false,"autonomy":"执行前确认"}
[B] model.json classifier persisted: true
RESULT: online path RUNS end-to-end
```

**宿主事件模拟脚本可行性：✅ 高**。demo.js 第 8/11 节已是最简形态（模拟用户驱动 预测→暴露→选择→更新 + 守卫断言），补一个独立 `examples/online-host.js`（训练→重启→事件循环→超时处理）约 60-80 行即可，1 小时内可产出。

### 1.3 在线路径剩余缺口

- **LLM 预测器（FR-22，唯一过效果门的形态：74.9 / 7.3%）无在线接线**。predict-input/predict-output 协议只活在 src/backtest.js（离线回测）；src/index.js 在线路径只用机械预测器（关键词 + 贝叶斯 nb）。即：**效果门上验证过的是离线协议，在线跑的仍是 R-1/R-2 指向的弱预测器**。发布声明必须区分"测量系统已验证"与"预测器信息量在线实证"两件事（VERIFICATION §6 已诚实标注"有条件通过/待实证"，保留）。
- **冷启动强制暴露会压过已训练分类器**：predictor.js:107 `if (cold) confidence = COLD_START_PRIOR`——证据 <10 时即使 nb 已训练也恒 0.3/requireExposure=true（实测确认）。这是 FR-09 设计内行为，但社区用户可能误读为"分类器没生效"，README 需说明。
- **predict 的 store 参数脆弱**：predictor.js:111 `store.activeTaste()` 在非 nb 分支无类型守卫，传普通对象即 TypeError（demo.js:574 传 `store:{}` 恰好因走 nb 分支而没炸）——低风险健壮性问题。
- **run-backtest-real.js:33 默认 sessionsDir 硬编码当前用户机器路径**（`C:/Users/Nuctori/.pi/agent/sessions`）——per-user 化的唯一漏网点，社区发布须参数化/文档化（有 arg 可传，但默认值泄漏作者机器信息）。

---

## 2. CLI 三处提示用户体验完整性（FR-03/05/11 ↔ Q-06/Q-07）

### 2.1 ① 意图声明确认（FR-03，src/cli.js:14-29）

| 要求 | 现状 | 判定 |
| --- | --- | --- |
| 展示全文（目标/验收/品味约束/自主度） | ✅ 文案齐全 | 完整 |
| 确认/修改两动作 | 文案有（`确认(回车)/修改(输入修改内容)/拒绝`），**但宿主侧无状态区分**——`_onTaskStart` 只认 `ev.confirmed` 布尔（index.js:70），"修改"与"拒绝"在代码里无对应分支 | 🟡 缺口 |
| 不确认 → 最低自主度兜底（Q-07，FR-03 + M1 fail-closed） | **未实现**。实测：`setAutonomy(0.7)` 后发无 `confirmed` 的 task-start，自主度仍 0.7（应为 0）。`_onTaskStart` 无 unconfirmed 分支（index.js:50-63） | ❌ 发布前修（1 行：`autonomy.set(0,'unconfirmed')`） |
| 验收清单随声明展示 + 里程碑增量勾选 | 清单展示 ✅；增量勾选无实现（一次性列表） | 🟡 推迟记录 |

### 2.2 ② 检查点暴露（FR-05，src/cli.js:32-49）

| 要求 | 现状 | 判定 |
| --- | --- | --- |
| 二选一 + 逃生口 | 4 选项 + 第 5 项"都不是/自由输入" | ✅（逃生口是"选项 5"而非自由输入框——宿主映射，契约注释 index.js:93 已声明） |
| 上下文卡片（预测/依据/后果） | ✅ card 含预测、basisKeys/冷启动、选项后果 | 完整 |
| 反馈可见性 | ✅ "你的选择将作为高权重/普通证据回流" | 完整 |
| 置信 <0.5 → 直接自由输入而非选项（Q-06a） | **未实现**。实测：冷启动 checkpoint `requireExposure=true` 时 prompt 仍给 4 选项。exposurePrompt 无 requireExposure 分支（cli.js:32-49） | ❌ 发布前修（小改动：requireExposure 时 card 改为自由输入提示 + 逃生口） |
| 澄清轮次预算 ≤2 轮/任务 + 停止判据（Q-06b） | 无轮次状态跟踪（index.js 无 per-task round 计数） | 推迟记录 |
| contradiction 缺口类型（Q-06c） | gapdetect.js:47-71 仅 mismatch/match/timeout/unknown，无 contradiction | 推迟记录 |
| 超时 5 分钟计缺口 | ✅ promptUser 超时→null（cli.js:72-82）→ detect(null) 计 timeout 缺口（gapdetect.js:54-58） | 完整 |

### 2.3 ③ 交付验收（FR-11，src/cli.js:52-66）

- 清单 + 对抗性检查点文案 ✅；**但输出纯文本，无机器可读的逐项布尔结果**——AuditResult 契约（contracts.js:45-49 `{item, passes[], fails[]}`）无任何生产者；"验收项清单布尔核对可断言"（FR-11 可测条款）实际不可断言（VERIFICATION 矩阵标 ✅ 偏宽松）。发布前建议：acceptanceChecklist 返回逐项布尔结构（约 20 行）或 README 明确"逐项核对为宿主职责"。

---

## 3. 已知问题清单：发布前必修 vs 推迟

### 3.1 已修（复核确认，无需动作）

| # | 验证 |
| --- | --- |
| Q-01 acceptanceRejectRate=NaN | gapdetect.js:96 已改 `rejected/total`；demo 第 5 节断言 0.5 ✅ |
| Q-02 FR-15 缺口未决守卫 | index.js:30/113-119；demo 第 11 节 blocked/回收两路径断言 ✅ |

### 3.2 发布前必修（低成本、属核心原则违背，合计 <1 小时）

| # | 严重度 | 问题 | 证据 | 工作量 |
| --- | --- | --- | --- | --- |
| Q-14 | low（原则 high） | `recordAcceptance(ev.accepted !== false)`（index.js:120）：宿主漏传 accepted 字段静默按通过——**与 NFR-09 fail-closed 直接相悖** | 实测：缺字段 → rejected=false | 1 行 |
| Q-07 | medium | FR-03 不确认无最低自主度兜底（M1 fail-closed 语义缺口） | 实测：unconfirmed task-start 后自主度保持 0.7 | 1 行 |
| Q-06a | medium | FR-05 低置信应自由输入，实际恒 4 选项 | 实测：requireExposure=true 仍 4 选项 | 0.5 小时 |
| Q-12 | low | 预测 id 含 Math.random（predictor.js:145）——FR-01"同会话事件可重放得到一致结果"不成立 | 实测：同输入同 now → 不同 id | 1 行 |

### 3.3 推迟（记录在案，随效果门迭代/交互形态落地）

Q-03（信用分配未接通）、Q-04（置信门冷启动后空转）、Q-05（SessionCursor 未接线——发布时文档明确"增量消费为宿主职责"）、Q-06b（轮次预算）、Q-06c（contradiction）、Q-08（last10 分母，1 行可顺手修）、Q-09（ε 无消费者）、Q-10（cursor 无 fsync，随 Q-05）、Q-11（discount 死代码）、Q-13（version 不校验）、Q-15（重建窗口近似）。

### 3.4 剩余风险（VERIFICATION §5）对发布的影响

| 风险 | 对发布的影响 | 处置 |
| --- | --- | --- |
| R-1/R-2（high，机械预测器零判别力） | 在线路径的预测仍弱；**LLM 预测器未接线在线** | 不改代码；README 诚实声明"预测器信息量待在线实证"（VERIFICATION §6 的"有条件通过/待实证"措辞照搬） |
| R-3（high，LLM judge 宽松） | 影响离线指标的可信度声明 | README 注明 judge 无校准/双评 |
| R-4/R-6/R-7/R-8（medium/low） | 记录即可 | 并入 README "已知限制" |

---

## 4. 社区发布所需清单（现状：全部缺失）

| 项 | 现状 | 缺失内容 | 工作量估计 |
| --- | --- | --- | --- |
| README.md | ❌ 不存在 | 设计哲学（DESIGN §1-2：意图代言人、对齐缺口回路、心智开销公式）；快速开始；宿主 4 事件契约（contracts.js:52）；CLI 三提示用法；per-user 管线（outputs/user-*.json 生成流程）；**诚实限制**（效果门主门未达 0.5、R-1/R-2/R-3、acc=0.787 vs baseline=0.848、v0.1=测量系统已验证） | 1-2 小时 |
| package.json | ❌ 不存在 | name/version/license/main（src/index.js）/exports/bin/files/engines（node ≥18）/scripts（test: node demo.js） | 0.5 小时 |
| bin/CLI 入口 | ❌ 无 CLI 程序 | cli.js 是纯函数提示模板，非命令行入口。npm 发布需 bin 或明确"库 + 宿主接线"定位（建议后者，符合 FR-01 系统边界） | 0-1 小时（取决于定位） |
| examples/ | ❌ 无 | examples/online-host.js（宿主事件模拟——**§1.2 已实测证明可行**） | 1 小时 |
| LICENSE | ❌ 不存在 | 无许可声明（设计哲学里"开源模型与训练成本控制"维度暗示开源取向，但无具体 license） | 0.2 小时 |
| 文档索引 | ❌ 无 | README 链接 DESIGN/REQUIREMENTS/QUALITY/VERIFICATION/IMPLEMENTATION 五文档 | 0.2 小时 |
| .gitignore + 仓库卫生 | ❌ 非 git 仓库 | 无 .gitignore；仓库内杂项：`nul`（167B shell 重定向误产物，应删除）、`.ruff_cache/`、`.pi/`、`.pi-subagents/`、`chains/`、`outputs/`（per-user 画像 + judge/predict 产物，属用户数据，应 gitignore） | 0.3 小时 |

---

## 5. 生产就绪缺口清单（按严重度 + 修复工作量）

| 严重度 | 缺口 | 位置 | 工作量 |
| --- | --- | --- | --- |
| **blocker** | 社区发布资产全缺（README/package.json/LICENSE/examples/.gitignore/文档索引） | 仓库根 | 3-5 小时 |
| **high** | 在线路径无示例脚本 + 无验证文档（R-5 交付物；代码本身已实测可跑） | 新增 examples/online-host.js | 1 小时 |
| **high** | 发布声明风险：LLM 预测器（过门形态）未接线在线；在线仍跑 R-1/R-2 弱预测器 | src/index.js:80（无 LLM 协议接入） | 声明修正 0.2 小时；接线=下一迭代（不计入本次） |
| **medium** | Q-14 fail-open（缺 accepted 字段按通过） | src/index.js:120 | 1 行 |
| **medium** | Q-07 不确认无最低自主度兜底 | src/index.js:50-63 | 1 行 |
| **medium** | Q-06a 低置信不给自由输入分支 | src/cli.js:32-49 | 0.5 小时 |
| **medium** | FR-11 验收无机器可读逐项布尔结果（AuditResult 契约无生产者） | src/cli.js:52-66 | 0.5 小时（或文档声明宿主职责） |
| **low** | Q-12 预测 id 非确定性（FR-01 可重放不成立） | src/predictor.js:145 | 1 行 |
| **low** | Q-08 last10 分母固定 10 | src/backtest.js（demo 未暴露） | 1 行 |
| **low** | 仓库卫生：`nul` 误产物、.ruff_cache、非 git 仓库 | 根目录 | 0.3 小时 |
| **note** | run-backtest-real.js 默认 sessionsDir 泄漏作者机器路径 | run-backtest-real.js:33 | 0.2 小时 |
| **note** | predict 的 store 参数无类型守卫（非 nb 分支传普通对象即崩） | src/predictor.js:111 | 0.2 小时 |
| **defer** | Q-03/Q-04/Q-05/Q-06b/Q-06c/Q-09/Q-10/Q-11/Q-13/Q-15 | 见 QUALITY.md §4 | 下一迭代 |

**总计**：发布前必修（blocker + high + medium 修项）≈ **5-8 小时**；其中纯代码修复 ≈ 1 小时，其余为发布资产与文档。技术债项（defer）合计 10 项，均已记录在 QUALITY.md/IMPLEMENTATION.md，不阻塞发布但必须在 README 明示。

**关键判定**：无实现级 blocker（demo 16 节全绿、在线路径实测可跑、Q-01/Q-02 已修）；**发布就绪的阻断点在"发布资产缺失"与"声明诚实性"，不在代码**。
