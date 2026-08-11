# Decision Chain

<!--
  决策链：自包含，每条含 Context/Decision/Rationale/Alternatives/Confidence/Supersedes。
  只追加，绝不修改旧条目。编号 = 现有最大 D-NNN + 1。
  来源标记：convlog 行号 + run id（多实例共享追加，仅 run-18048-vsxl8g 为本会话行）。
-->

## D-001: 偏好建模插件架构：FSM 管会话阶段、规则用 plain JS、偏好库带置信度与时间衰减 [Accepted]

- Context: 用户在 convlog L14（run-18048-vsxl8g）提出：能否"分析用户 QA 对话"，用"规则引擎和状态转移图"初始化和维护"用户的偏好和行为"，做成一个插件，两个用途：①输入推荐 ②提灯角色。主 agent 在 convlog L16 回复给出架构方案，用户 L18 引用"偏好建模的正确姿势是 {key, value, confidence, evidence[], lastUpdated} + 时间衰减"并要求举例（未反对该方案，视为默认接受）。
- Decision: 采纳如下插件架构：(a) 偏好不是状态——数据模型为 `{key, value, confidence, evidence[], lastUpdated}` + 时间衰减；(b) FSM 只用于跟踪会话阶段（idle→in-task→implementing→verifying→done），决定"何时推荐"；(c) 5~10 条推断规则用 plain JS 函数实现，不引入 json-rules-engine；(d) 两个功能共用一条流水线：session JSONL → 信号提取（regex/heuristic）→ 偏好库 JSON → 输入推荐（词频+偏好关键词联想）/ 提灯角色（persona + 偏好注入 prompt）。
- Rationale: 偏好是带置信度的连续量，不是离散状态，FSM 维护偏好是错配；规则规模小（<50 条）时 plain JS 比规则引擎更省；两条功能共享同一偏好库流水线，避免重复建模。
- Alternatives: json-rules-engine 做推断（被否——50+ 条动态规则才回本）；FSM 直接维护用户偏好（被否——偏好非状态）；两条功能各建独立流水线（被否——重复）。
- Confidence: high
- Date: 2026-08-11T04:27:00+0800

## D-002: 提灯角色定位：用户意图代言人，需抽象层建模"品味与关注点" [Accepted]

- Context: 用户在 convlog L20（run-18048-vsxl8g）澄清：提灯角色 = 用户意图的代言人，通过自动审计 AI 交付内容、提前与会话明确用户意图，减少人类接入的心智开销，必要时可做到"完全 yolo 连续几天工作"；并且除"需求"外还需要很"抽象的建模"，把用户的"品味和关注点"建模。
- Decision: 采纳该定位：提灯角色职责 = 意图代言 + 交付内容自动审计 + 意图前置澄清；偏好建模除需求层外必须包含抽象层（品味/关注点），不能只建模显式需求。
- Rationale: 用户显式声明即为验收标准；"完全 yolo 无人值守"只有品味级建模才撑得起——仅按显式需求建模不足以自动判断交付是否符合用户审美与关注点。
- Alternatives: 仅按显式需求/偏好建模（被否——用户明确要求抽象层）。
- Confidence: high
- Date: 2026-08-11T04:27:00+0800

## D-003: 建模分层与置信度规则：事实层恒 1.0 不衰减、偏好层显式声明优先 [Accepted]

- Context: 用户 convlog L18（run-18048-vsxl8g）要求"以我为例"给出 {key,value,confidence,evidence[],lastUpdated}+时间衰减 的实例；主 agent 在 convlog L42 以本会话为样本演示"信号 → 条目 → 衰减"（该回复在日志中被压缩截断，可见部分：三层建模、事实层 confidence 恒 1.0 不衰减、偏好层显式声明 > 行为推断、标量/枚举；第三层细节不可核实）。
- Decision: 建模分三层：事实层（如 fact.language="zh-CN"，confidence 恒 1.0，不参与时间衰减）、偏好层（显式声明优先于行为推断）；信号来源分级（显式声明 / 行为推断 / 工具链存在推断），显式 > 推断。
- Rationale: 事实是稳定常量，衰减会错误稀释其可信度；显式声明的可信度天然高于行为推断，分级可支撑置信度计算与衰减策略。
- Alternatives: 所有信号同权进入衰减（未采纳——会稀释事实层可信度）。
- Confidence: medium（convlog 压缩截断，三层中的第三层细节无法核实）
- Date: 2026-08-11T04:27:00+0800
