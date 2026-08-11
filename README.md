# follow-me（提灯 / Lantern）— 用户意图代言人

> 分析用户 QA 对话 → 构建用户思维模型 → LLM 模拟用户思维预测反应 → 自动追问细化 / 审计交付（**wish coding**：用户许愿，系统代办）。

## 一句话定位

**follow-me 是一个"用户意图代言层"**：它从你的历史会话中学习"你是什么样的人、你怎么思考、你会怎么反应"，然后在 AI 交付时**代替你追问细化、预测你的反应、审计交付物**——把人类心智开销压到最低，必要时可做到完全自主连续工作（YOLO）。

## 设计哲学

| 原则 | 含义 |
| --- | --- |
| **数据驱动维度，不拍脑袋** | 用户维度从语料自动发现（统计词云聚类 + LLM 语义归纳），层级从共现图涌现，不预设模板 |
| **数学评分，杜绝模式匹配** | 追问必要性 = EIG 信息增益公式，痛点 = PMI 关联统计；正则只在冷启动作种子 |
| **缺口回路对齐** | 对齐不在前置设计，而在运行时：预测 → 暴露 → 用户选择 = 训练信号 → 模型更准 → 介入更少 |
| **per-user 管线** | 每个用户从自己的会话独立建模（画像/维度/链/统计），互不污染 |
| **数据清洗优先（GIGO）** | 脏数据进 → 指标无意义。steering/自动化消息/空回复/重复一律清洗 |

## 核心机制：对齐缺口回路

```
预测用户意图 ──高置信──→ 直接执行（加深 YOLO）
     │
     └──低置信/偏差──→ 暴露缺口 → 用户选择（轻量介入，≈2 秒）
                            │
                    用户选择 = 训练信号（主动推翻=强证据，被动接受=弱证据）
                            │
                    └──→ 更新用户模型 → 预测更准 → 缺口率下降
```

- **用户介入频率 ≈ 缺口率 × 单次介入成本**——follow-me 优化的就是这个乘积
- 强制探针（10%）+ 介入地板（每任务 ≥1 次确认）防静默错位
- 自主度 = 缺口率的函数：缺口多就多介入，缺口少自动加深自主

## 用户思维模型（三层资产）

```
8 层画像    表层表达 → 目的 → 约束权衡 → 思考逻辑 → 价值观 → 身份 → 底层假设 → 元模式
            （LLM 逐层推断，置信度低于阈值即撞墙停止）
语义维度    从语料聚类：统计词云（FR-23）+ LLM 语义归纳（20+ 维度，per-user）
会话链      每会话 QA → 话题段 → 意图链 → 思维链（预测时注入，AI 直接参考思维模式）
```

预测输入 = 产出 + 会话上下文 + 画像 + 维度层级 + 相关历史检索（RAG）+ 信息量维度（EIG 门控）+ 跳跃推理链。

## 快速开始

```bash
# 1. 安装
npm install -g follow-me        # 或本地：npm install

# 2. 运行自检（13+ 节，验证测量系统工作）
npm run demo                    # 或 node demo.js

# 3. 从你的 pi 会话构建用户模型 + 回测
node run-backtest-real.js --predict        # 生成预测输入（LLM 模拟思维）
node run-backtest-real.js --clean          # 数据清洗（GIGO 检查）
node run-backtest-real.js --judge --predict-output outputs/predict-output.jsonl   # 生成评判输入
node run-backtest-real.js --score          # 三维评分（匹配度/追问质量/回答质量）

# 4. 宿主集成（4 事件）
const { Lantern } = require('follow-me');
const lantern = new Lantern({ dataDir: './data' });
lantern.handle('task-start', { task: '...' });       // 任务开始 → 意图声明
lantern.handle('checkpoint', { deliverable: '...' }); // 检查点 → 预测+暴露
lantern.handle('user-choice', { choice: '...' });     // 用户选择 → 更新模型
lantern.handle('deliverable-done', { accepted: true }); // 交付 → 验收审计
```

## 架构（模块表）

| 模块 | 职责 |
| --- | --- |
| `src/index.js` | 入口 API（Lantern 类，宿主 4 事件消费） |
| `src/contracts.js` | 数据契约（Signal/Prediction/GapEvent/Choice/AuditResult） |
| `src/store.js` | 意图模型持久化（原子写，单写者） |
| `src/extractor.js` | 信号提取 + QA 配对（FR-01/17/18/20） |
| `src/predictor.js` | LLM 预测器 + 贝叶斯回退（FR-04/22） |
| `src/classifier.js` | 朴素贝叶斯分类器（离线学习，在线加载） |
| `src/gapdetect.js` | 缺口检测（机械比对 + 三口径） |
| `src/autonomy.js` | 自主度调节（手动旋钮 + 滞回规则） |
| `src/backtest.js` | walk-forward 回测 + 画像构建 + RAG 索引 |
| `src/scoremath.js` | 数学评分（EIG 必要性 / PMI 痛点 / 回答质量） |
| `src/chainify.js` | 会话链抽象（QA→话题→意图→思维） |
| `src/dataclean.js` | 数据清洗（steering/自动化/空回复/重复） |
| `src/dimensions.js` / `src/dimgraph.js` | 语义维度发现 + 共现图层级 |
| `src/infodim.js` | 信息量维度（预测置信度先验） |
| `src/rag.js` | 相关历史检索（引用增强） |
| `src/jumpchain.js` | 发散跳跃推理链（触发→认知→目标） |
| `src/statsig.js` | 统计信号（执行指令/质问检测，数据驱动权重） |
| `src/calib.js` | 置信度校准（acceptPrior 数据驱动） |
| `src/cli.js` | 意图声明 / 暴露提示 / 验收清单 |

## 文档索引

| 文档 | 内容 |
| --- | --- |
| `DESIGN.md` | 设计文档 v0.1（系统定位/缺口回路/四层意图模型） |
| `REQUIREMENTS.md` | 需求 v0.2（FR-01..23 / NFR-01..10 / YAGNI / 迭代协议） |
| `VERIFICATION.md` | 最终审计（测量系统达标 + 预测器信息量实证轨迹） |
| `IMPLEMENTATION.md` | 实现记录（模块/自检/迭代轮次） |
| `QUALITY.md` / `QUALITY-R1.md` | 质量门报告 |
| `diagnostics/` | 多角度诊断（数学/评估/生产/发散） |
| `critiques/` | 9 角色交叉审计原始产物 |

## 诚实边界声明

> follow-me v0.1 的定位与实测状态（不夸大）：

- ✅ **测量系统工作**：数据清洗、画像构建、预测/评判协议、三维数学评分、缺口回路、原子写、探针/地板/滞回——全部实现并有自检断言（`node demo.js` 全绿）
- ✅ **预测器信息量已实证**：从单模板零判别力（acc=0）升级为 LLM 语义预测——多轮 judge 评测中出现大量与真实用户后续逐字对齐的预测（"别偷懒完整还原"、"架构坏了"质疑、CI 全绿→接受 等）
- ⚠️ **已知边界**：用户"批判-发散-跳跃"思维（收到产出先找问题、常跳到全新构想）部分场景不可完全预测——这是缺口暴露机制的用武之地（低置信 → 暴露 → 用户 2 秒选择 → 模型更准）；绝对指标受 judge 严格度/采样代表性影响，跨轮数字不可直接比较
- ⚠️ **评测口径**：验证组为时间序后 20% 配对（12 会话），top3 会话占 66%——指标应结合会话/信息量分层解读

**适用场景**：单用户、长会话、高自主委托（wish coding）。**不适用**：多用户身份系统、跨日完全无人值守（回退契约与里程碑检查点待实测）。

## 许可

MIT © Nuctori
