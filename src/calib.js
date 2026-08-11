const statsig = require("./statsig");

/**
 * 提灯 — 置信度先验校准（calib.js）
 * 用户决策：用户思维是"批判-发散-跳跃"型（v3 评判 misaligned 9 例分析：
 * 收到产出先找问题、常跳跃新构想、很少轻易收口；最危险 = 高置信 0.82 判 accept 实际继续追问）。
 * estimateAcceptPrior：从 8 层画像（L2 目的 / L4 思考逻辑 / L5 价值观）与语义维度
 * 估计用户的 accept 先验——批判/审计类维度压低，授权/落地类维度提高。
 * 纯函数，零依赖，可测。
 * 纯函数，零依赖，可测。
 */

/** 批判性维度（压低 accept 先验）：画像条目名子串命中表 */
const CRITICAL_PATTERNS = [
	// L4 思考逻辑
	"对抗性审计", "根因追问", "证据驱动", "质疑推理", "先审计后执行", "收敛判定", "进度独立复核",
	// L5 价值观
	"质量门槛", "生产就绪门槛", "拒绝模糊表述", "可审计与可追溯", "测试作为证明义务",
	// L2 目的
	"交叉审计质量闸门", "生产就绪差距审计",
];
/** 授权性维度（提高 accept 先验）：画像条目名子串命中表 */
const AUTHORIZING_PATTERNS = [
	// L2 目的
	"长程自主委托", "委托 AI 决策", "方案取舍决策",
	// L5 价值观
	"效率与不空耗", "自主可控", "成本敏感",
];
/** 语义维度（outputs/user-dimensions-llm.json name 子串命中表） */
const DIM_CRITICAL = ["交叉审计", "验收标准先行", "信任但验证", "生产就绪判定"];
const DIM_AUTHORIZING = ["显式授权", "迭代式渐进", "进度把控", "效率催促"];

const ACCEPT_MIN = 0.15;
const ACCEPT_MAX = 0.6;
const ACCEPT_DEFAULT = 0.4;

/**
 * 从 8 层画像 + 语义维度估计 accept 先验。
 * @param {object|null} profile8 outputs/user-8layer-profile.json（{layers:{L2:{intentPatterns:[]},L4:{thinkingPatterns:[]},L5:{valueProfiles:[]}}}）
 * @param {Array<{name:string}>} [semDims] 语义维度
 * @returns {{acceptPrior:number, evidence:{critical:string[], authorizing:string[]}}}
 */
function estimateAcceptPrior(profile8, semDims) {
	let prior = ACCEPT_DEFAULT;
	const evidence = { critical: [], authorizing: [] };

	// 收集画像条目名（兼容对象套数组与纯数组两种形态）
	const names = [];
	if (profile8 && profile8.layers) {
		for (const layer of ["L2", "L4", "L5", "L6", "L8"]) {
			let items = profile8.layers[layer];
			if (!items) continue;
			if (!Array.isArray(items)) {
				// {intentPatterns:[...], ...} → 取各数组并集
				const merged = [];
				for (const v of Object.values(items)) {
					if (Array.isArray(v)) merged.push(...v);
				}
				items = merged.filter((x) => x && x.name);
			}
			for (const it of items || []) names.push(String(it.name || ""));
		}
	}
	// 语义维度名
	for (const d of semDims || []) names.push(String(d.name || ""));

	for (const n of names) {
		if (CRITICAL_PATTERNS.some((p) => n.includes(p)) || DIM_CRITICAL.some((p) => n.includes(p))) {
			prior -= 0.05;
			evidence.critical.push(n);
		} else if (AUTHORIZING_PATTERNS.some((p) => n.includes(p)) || DIM_AUTHORIZING.some((p) => n.includes(p))) {
			prior += 0.03;
			evidence.authorizing.push(n);
		}
	}
	prior = Math.min(ACCEPT_MAX, Math.max(ACCEPT_MIN, prior));
	return { acceptPrior: Math.round(prior * 100) / 100, evidence };
}

/**
 * 从画像自动拼装思维特征提示（predict-input 的 predictFrame 增强，非硬编码文案）。
 * 基于实际画像条目：批判检查优先 / 发散跳跃 / 验收标准先行。
 * @param {object|null} profile8
 * @returns {string} 思维特征提示（无画像时返回通用提示）
 */
function buildThinkingProfile(profile8) {
	if (!profile8 || !profile8.layers) {
		return "（无画像：保持保守预测，低置信一律 guidance）";
	}
	const pick = (layer, keys) => {
		const items = profile8.layers[layer];
		if (!items) return [];
		if (!Array.isArray(items)) {
			const arr = [];
			for (const k of keys) {
				if (Array.isArray(items[k])) arr.push(...items[k]);
			}
			return arr.length ? arr : (Object.values(items).find((v) => Array.isArray(v)) || []);
		}
		return items;
	};
	const critical = pick("L4", ["thinkingPatterns"])
		.concat(pick("L5", ["valueProfiles"]))
		.concat(pick("L2", ["intentPatterns"]))
		.filter((x) => x && x.name)
		.filter((x) => CRITICAL_PATTERNS.some((p) => String(x.name).includes(p)))
		.slice(0, 4);
	const divergent = pick("L4", ["thinkingPatterns"])
		.concat(pick("L6", ["identityProfiles"]))
		.concat(pick("L8", ["metaPatterns"]))
		.filter((x) => x && x.name)
		.filter((x) =>
			["穷举", "形式化", "建模", "评审", "研究", "构想", "发散", "跳转", "元层"].some((p) =>
				String(x.name).includes(p),
			),
		)
		.slice(0, 3);
	const gate = pick("L5", ["valueProfiles"])
		.concat(pick("L2", ["intentPatterns"]))
		.filter((x) => x && x.name)
		.filter((x) => ["生产就绪门槛", "验收标准先行", "生产就绪差距审计", "质量门槛"].some((p) => String(x.name).includes(p)))
		.slice(0, 3);

	const parts = [];
	if (critical.length) parts.push(`批判检查优先（收到产出先找问题：${critical.map((x) => x.name).join("、")}）`);
	if (divergent.length) parts.push(`发散跳跃（常转向新构想/新关切：${divergent.map((x) => x.name).join("、")}）`);
	if (gate.length) parts.push(`验收标准先行（很少直接收口：${gate.map((x) => x.name).join("、")}）`);
	return parts.length ? parts.join("；") : "（画像未见明确批判/发散/收口特征，按通用用户模式预测）";
}
module.exports = {
	estimateAcceptPrior,
	buildThinkingProfile,
	detectDirectCmd,
	detectQuestion,
	isTechImplementation,
	adjustAcceptPriorForDirectCmd,
	ACCEPT_MIN,
	ACCEPT_MAX,
	ACCEPT_DEFAULT,
};

/* ===== 执行指令/质问信号检测（去模式匹配化：词表降级为特征定义，权重来自 statsig 语料统计） =====
 * v8 收紧（质问排除）教训：'为什么切换不了 max'/'能否只重试网络错误'等质问句式被误判执行语境。
 * 现在判断 = 统计概率（statsig.questionProb/commandProb ≥ 阈值），不是词表命中。 */

const QUESTION_PROB_THRESHOLD = 0.6;
const COMMAND_PROB_THRESHOLD = 0.6;
const TECH_IMPL_THRESHOLD = 0.5;

/**
 * 质问概率检测（questionHint 依据）：委托 statsig 统计模型。
 * @param {string} text
 * @returns {boolean}
 */
function detectQuestion(text) {
	if (!text) return false;
	return statsig.questionProb(text) >= QUESTION_PROB_THRESHOLD;
}

/**
 * 技术实现类产出检测（含实现/代码/修复/重构/迁移/重写 + 非明确收口 → 抑制 directCmdHint）。
 * 特征词/收口词与权重在 statsig.techImplementationProb（保守先验，可统计标定）。
 * @param {string} producerText
 * @returns {boolean}
 */
function isTechImplementation(producerText) {
	if (!producerText) return false;
	return statsig.techImplementationProb(producerText) >= TECH_IMPL_THRESHOLD;
}

/**
 * 检测用户执行指令模式（统计版）：会话上下文（用户此前回应）+ producer 前部。
 * 执行指令概率 = statsig.commandProb（语料统计的 P(执行 | 祈使特征)，阈值 ≥0.6）；
 * 质问概率 ≥ 阈值或产出为技术实现类 → 抑制命中（返回 question 标志）。
 * @param {string} sessionText 本会话此前用户回应
 * @param {string} [producerText] 当前产出前部文本
 * @returns {{hit:boolean, word:string|null, question:boolean}}
 */
function detectDirectCmd(sessionText, producerText) {
	// 质问信号：任一输入质问概率 ≥ 阈值 → 不触发执行指令
	const question = detectQuestion(sessionText) || detectQuestion(producerText);
	// 技术实现类产出（非明确收口）→ 抑制
	const techImpl = isTechImplementation(producerText);
	const blocked = question || techImpl;
	if (!blocked && statsig.commandProb(sessionText) >= COMMAND_PROB_THRESHOLD) {
		return { hit: true, word: "statistical-cmd", question: false };
	}
	return { hit: false, word: null, question };
}

/**
 * 执行指令场景提升 accept 先验（directCmdHint=true 时该场景用户倾向直接执行）。
 * @param {number} prior 数据驱动的 acceptPrior（≈0.3）
 * @param {boolean} directCmd 是否检测到执行指令
 * @param {object} [opts]
 * @param {number} [opts.boost=0.15]
 * @param {number} [opts.max=0.6]
 * @returns {number}
 */
function adjustAcceptPriorForDirectCmd(prior, directCmd, opts = {}) {
	if (!directCmd) return prior;
	const boost = opts.boost ?? 0.15;
	const max = opts.max ?? ACCEPT_MAX;
	return Math.min(max, Math.round((prior + boost) * 100) / 100);
}
