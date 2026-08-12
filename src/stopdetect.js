/**
 * 提灯 v25 — 停机判断（追问有效度 ①：该停就停）
 * 用户决策：核心 = 用户立场下的有效追问——该收口不收口 = 低效追问。
 * shouldStop(producer, critiqueProfile, prior)：
 *   (a) producer 完整可验收（收口词命中 STRONG_CLOSE_WORDS）
 *   (b) 用户批判档案无未响应关切（high 关切均有证据词覆盖：测试/审计/验收/完成度）
 *   (c) 用户 prior 无未决追问（guidSeen 低 或 最近已收口 acceptSeen≥1）
 *   三条件齐 → stop=true，预测收口（accept/minor-change），不追问。
 * 纯函数，零依赖（STRONG_CLOSE_WORDS 从 jumpchain 引入，无循环依赖）。
 */
const { STRONG_CLOSE_WORDS } = require("./jumpchain");

/** 批判关切 → 证据词映射（producer 命中任一证据词 = 该关切已覆盖；无 g 标志防 lastIndex 状态漂移） */
const CRITIQUE_EVIDENCE = [
	{ matcher: /测试|用例|CI|覆盖|证明|验证|全绿/i, label: "测试/证明义务" },
	{ matcher: /审计|交叉|独立|复核|审查/i, label: "审计/交叉验证" },
	{ matcher: /验收|清单|完成|收尾|全部|剩余|核对/i, label: "验收/完成度" },
	{ matcher: /进度|推进|已(完成|落地|交付)|全部(完成|落地)/i, label: "进度/效率" },
];

/**
 * producer 是否覆盖某条批判关切。
 * @param {string} producer
 * @param {{critiqueType?:string}} concern 批判档案条目
 * @returns {boolean}
 */
function concernCovered(producer, concern) {
	const type = String((concern && concern.critiqueType) || "").toLowerCase();
	let matchedRule = false;
	for (const rule of CRITIQUE_EVIDENCE) {
		const labels = rule.label.split("/");
		const typeMatches = labels.some((k) => type.includes(k.toLowerCase()));
		if (!typeMatches) continue;
		matchedRule = true;
		if (rule.matcher.test(producer)) return true;
	}
	// 有关联证据规则但 producer 未提供证据 → 该关切未覆盖
	if (matchedRule) return false;
	// 无关联规则（无法映射类型）→ 宽松判覆盖（不阻塞收口，宁可放行给暴露兜底）
	return true;
}

/**
 * 停机判断（该停就停——追问有效度①）。
 * @param {string} producer 当前产出文本
 * @param {Array<{critiqueType:string,strength:string}>} [critiqueProfile] 批判档案（用户痛点）
 * @param {{guidSeen?:number,acceptSeen?:number}} [prior] 会话内先验（未决追问/已收口）
 * @returns {{stop:boolean, reason:string, parts:{closeHit:boolean, unresolved:string[], pending:boolean}}}
 */
function shouldStop(producer, critiqueProfile = [], prior = {}) {
	const text = String(producer || "");
	// (a) 完整可验收
	const closeHit = STRONG_CLOSE_WORDS.some((w) => text.includes(w));
	if (!closeHit) {
		return { stop: false, reason: "producer 无收口信号（未达完整可验收）", parts: { closeHit: false, unresolved: [], pending: false } };
	}
	// (b) 批判关切未响应
	const highConcerns = (critiqueProfile || []).filter((c) => !c.strength || String(c.strength).includes("high"));
	const unresolved = highConcerns.filter((c) => !concernCovered(text, c));
	if (unresolved.length > 0) {
		return {
			stop: false,
			reason: `批判关切未响应：${unresolved[0].critiqueType || "unknown"}`,
			parts: { closeHit: true, unresolved: unresolved.map((c) => c.critiqueType || "?"), pending: false },
		};
	}
	// (c) 无未决追问（连续追问未收口 → 不停；已收口过 → 可停）
	const guidSeen = Number(prior.guidSeen) || 0;
	const acceptSeen = Number(prior.acceptSeen) || 0;
	const pending = guidSeen >= 2 && acceptSeen < 1;
	if (pending) {
		return { stop: false, reason: `会话内连续追问未收口（guidSeen=${guidSeen}, acceptSeen=${acceptSeen}）`, parts: { closeHit: true, unresolved: [], pending: true } };
	}
	return { stop: true, reason: "完整可验收 + 批判关切已覆盖 + 无未决追问", parts: { closeHit: true, unresolved: [], pending: false } };
}

/** 验收性质疑常驻检查点（用户收口前的常驻检查：简单/优雅/完备/干净/收敛类表述——命中任一 = producer 已主动覆盖该检查） */
const ACCEPTANCE_CHECK_WORDS = [/简单/i, /优雅/i, /完备/i, /干净/i, /收敛/i, /内聚/i, /最简/i, /正确/i, /合理/i, /证明/i];

/**
 * producer 是否已覆盖常驻验收检查点（简单/优雅/完备/干净/收敛等）。
 * v26：用户收口前的常驻检查——'交叉审计下是否足够简单优雅完备'/'这个项目行为足够干净了吗'
 * 是用户验收前的高频检查句式；producer 未覆盖这些点 → 不应预测纯收口，应预测 minor（追加验收审计）。
 * @param {string} producer
 * @returns {{covered:boolean, missing:string[]}}
 */
function acceptanceChecksCovered(producer) {
	const text = String(producer || "");
	const missing = [];
	for (const re of ACCEPTANCE_CHECK_WORDS) {
		const label = re.source.replace(/[\\/i]/g, "");
		if (!re.test(text)) missing.push(label);
	}
	// 覆盖判定：至少覆盖一半检查点即视为已主动覆盖（producer 有验收自查痕迹）；否则视为未覆盖
	return { covered: missing.length <= Math.ceil(ACCEPTANCE_CHECK_WORDS.length / 2), missing };
}

/** PREDICT_FRAME 追问有效度段（该停就停 + 问对方向 + 收口模式）——注入 predictFrame 供 LLM 预测器参考 */
const PREDICT_FRAME_EFFECTIVENESS = `追问有效度规则（用户立场，违反即低效追问，最高优先）：①该停就停——当 producer 完整可验收（收口词如发布/CI全绿/验收通过/完成交付 + 批判关切已覆盖：测试/审计/验收/完成度证据）且用户无未决追问时，应预测收口，不得再追问——该停没停=低效追问；②收口模式（v26 最高优先）——用户收口几乎从不纯接受，总是"接受 + 追加下一步指令/验收审计"（'交叉审计下是否足够简单优雅完备然后发布'/'开 subagent 并行交叉审计'/'继续挖'/'这个项目行为足够干净了吗'）：shouldStop 命中时默认预测 **minor-change（接受产出 + 追加下一步要求）**；纯 accept 仅当用户历史有纯收口先例（prior 中'好/继续'类短确认且无追加指令模式）才允许，且置信上限 0.35；验收性质疑是常驻检查——producer 未覆盖简单/优雅/完备/干净/收敛检查点时，即使 shouldStop 命中也要预测 minor（追加验收审计）而非纯收口；③要问就问对方向——需要追问时，追问必须指向用户真实痛点方向（批判档案 top 关切：测试覆盖不足/审计缺失/未验收收口/完成度质疑），预测"用户会追问 X（痛点方向）"；④方向+候选（v27 强制）——追问/批判预测必须带"痛点方向 + 最可能具体点候选"，格式："用户会追问 X（痛点：审计/测试覆盖…），最可能具体点：Y 或 Z"（Y/Z 从 painPointCandidates 字段选取，候选来源=批判档案关切/用户历史措辞，如'测试用例覆盖是否全''交叉审计是否足够简单优雅完备'）；收口追加指令也带候选（"接受+追加：最可能追加审计指令或下一步任务"）；painPointCandidates 为空时预测方向级 guidance（信息缺失，暴露兜底，不硬猜具体 minor 话题）。`;

module.exports = { shouldStop, concernCovered, acceptanceChecksCovered, ACCEPTANCE_CHECK_WORDS, CRITIQUE_EVIDENCE, PREDICT_FRAME_EFFECTIVENESS };
