/**
 * 提灯 — 跳跃推理链建模（jumpchain.js）
 * 用户决策：发散跳跃不是笼统特征——拆解为推理链维度（感知 trigger → 认知动作 → 跳转目标），
 * 且档案 per-user（从该用户语料归纳，文件 outputs/user-critique-jump-profile.json 由管线生成）。
 * jumpChainMatch：检测 producer 是否命中某跳跃的触发模式，返回命中跳跃链（top N）。
 * detectMetaJump（v11）：元层跳转检测——用户跳转方向集中在元层（方法批判/流程质问/新指令/工具操作），
 * 预测器须优先考虑这些方向而非顺延 producer 内容。纯函数，零依赖，可测。
 */
const fs = require("fs");
const path = require("path");

const STRENGTH_ORDER = { high: 0, medium: 1, low: 2 };

/**
 * v11 元层跳转规则表：producer/上下文 命中特征词 → 用户可能跳向的元层方向。
 * 注意：这里是粗粒度特征（per-user 档案之外的通识补充），具体用户的跳跃仍以
 * jumpProfile（语料归纳）为准，二者互补。
 */
const META_JUMP_RULES = [
	{
		type: "method-critique",
		produceKeywords: [
			"设计",
			"方案",
			"框架",
			"架构",
			"维度",
			"模型",
			"分层",
			"协议",
			"原则",
			"思路",
			"设想",
			"规划",
			"策略",
		],
		chain:
			"产出为设计/方案/框架类 → 用户先批判方法论（维度来源/推导依据/是否拍脑袋），而非顺延内容",
	},
	{
		type: "design-philosophy",
		produceKeywords: [
			"设计",
			"架构",
			"框架",
			"模型",
			"抽象",
			"方案",
			"分层",
			"证明",
			"定义",
			"概念",
			"体系",
		],
		chain:
			"产出为设计/架构/抽象类 → 用户可能跳向设计哲学/证明系统/概念深化（'是否应该作为证明系统'），而非顺延实现细节",
	},
	{
		type: "process-challenge",
		anyKeywords: [
			"阻塞",
			"等待",
			"超时",
			"无法中断",
			"为什么",
			"为何",
			"卡住",
			"挂起",
			"卡死",
		],
		chain: "用户察觉流程异常（阻塞/等待/无法中断）→ 质问工作流行为而非产出内容",
	},
	{
		type: "new-directive",
		produceKeywords: ["完成", "总结", "收尾", "下一步", "清单", "报告", "进度"],
		chain:
			"产出为完成/总结类 → 用户常给新指令/授权（预算/范围/新任务）而非仅验收",
	},
	{
		type: "tool-operation",
		anyKeywords: [
			"subagent",
			"中断",
			"查看",
			"界面",
			"操作",
			"如何",
			"怎么",
			"控制",
			"翻页",
			"tail",
		],
		chain: "涉及工具/操作语境 → 用户转向工具使用疑问（中断/查看/控制/翻页）",
	},
	{
		type: "smoke-test-feedback",
		produceKeywords: [
			"实现",
			"修复",
			"重构",
			"迁移",
			"构建",
			"发布",
			"落地",
			"已实现",
			"已修复",
			"完成交付",
			"重新编译",
			"打包",
		],
		chain:
			"产出为实现/修复/构建完成类（v24：用户洞察——'为什么有两个地图控件'不是发散跳跃而是冒烟测试反馈：AI 交付实现 → 用户冒烟测试 → 发现 bug 反馈，是可预测的流程模式）：预测'用户会测试产物并反馈发现的具体 bug/问题'（guidance/minor，方向可预测、具体 bug 不可预测——信息缺失靠暴露兜底），而非顺延产出内容追问",
	},
	{
		type: "topic-jump",
		produceKeywords: [
			"完成",
			"解决",
			"结论",
			"收尾",
			"最终",
			"已实现",
			"验证通过",
			"全部完成",
			"交付",
			"收官",
		],
		chain:
			"产出为完成/解决/调研结论类且无强批判 → 用户高概率跳向全新话题（新库发现/新数据问题/产品之问/新方向），预测 guidance 方向（会跳向新关切）而非具体追问（v22：v18 mis 8/12 是话题跳跃——用户从当前 topic 的追问/批判跳到全新主题）",
	},
];

/**
 * topic-jump 的批判抑制词表（无强批判才触发话题跳跃）：
 * 叠加 producer 自问质疑（为什么/为何——产出自身在质疑时用户先回应质疑而非跳转）。
 */
const TOPIC_JUMP_CRITICAL = [
	"质疑",
	"批判",
	"不对",
	"不是",
	"拍脑袋",
	"没道理",
	"胡说",
	"乱来",
	"拒绝",
	"反对",
];

/** 短执行/状态更新类产出（过度批判抑制：非设计/方案类 + 短文本 → 用户倾向短确认/放行，不触发 method-critique） */
function isShortExecProducer(text) {
	const s = String(text || "");
	if (!s) return false;
	if (s.length >= 120) return false; // 长产出不视为短执行
	return ![
		"设计",
		"方案",
		"框架",
		"架构",
		"维度",
		"模型",
		"分层",
		"协议",
		"抽象",
		"证明",
		"概念",
		"体系",
	].some((w) => s.includes(w));
}

/**
 * v11/v12 元层跳转检测：producer（+可选 sessionContext）触发哪些元层跳转方向。
 * v12：新增 design-philosophy 类型；短执行/状态更新类产出抑制 method-critique（过度批判抑制）。
 * @param {string} producer 代理产出文本
 * @param {string} [sessionContext] 会话上下文（历史轮次，辅助触发 process-challenge/tool-operation）
 * @returns {Array<{type, chain}>} 命中的元层跳转类型（去重，按规则表顺序）
 */
function detectMetaJump(producer, sessionContext = "") {
	const text = String(producer || "");
	const ctx = String(sessionContext || "");
	if (!text && !ctx) return [];
	const shortExec = isShortExecProducer(text);
	const hits = [];
	for (const rule of META_JUMP_RULES) {
		// 过度批判抑制（v12）：短执行/状态更新类产出 → 用户短确认习惯优先，不触发 method-critique
		if (rule.type === "method-critique" && shortExec) continue;
		// v22：topic-jump 需无强批判——用户先批判（方法/设计批判已命中、明确否定、产出自问质疑）时不触发话题跳跃
		// v24：smoke-test-feedback 优先——实现/修复/构建类产出（已命中冒烟测试）不触发 topic-jump（用户测试产物反馈 bug，而非跳向新关切）
		if (rule.type === "topic-jump") {
			const hasCritique = hits.some(
				(h) => h.type === "method-critique" || h.type === "design-philosophy",
			);
			const hardCritical = TOPIC_JUMP_CRITICAL.some((w) => text.includes(w));
			const producerCritical = /(为什么|为何)/.test(text);
			const smokeHit = hits.some((h) => h.type === "smoke-test-feedback");
			if (hasCritique || hardCritical || producerCritical || smokeHit) continue;
		}
		let hit = false;
		for (const kw of rule.produceKeywords || []) {
			if (kw && text.includes(kw)) {
				hit = true;
				break;
			}
		}
		if (!hit) {
			for (const kw of rule.anyKeywords || []) {
				if (kw && (text.includes(kw) || ctx.includes(kw))) {
					hit = true;
					break;
				}
			}
		}
		if (hit) hits.push({ type: rule.type, chain: rule.chain });
	}
	return hits;
}

/** 读取 per-user 跳跃档案（容错：缺失/损坏返回空数组） */
function loadJumpProfile() {
	const candidates = [
		path.join(process.cwd(), "outputs", "user-critique-jump-profile.json"),
		path.join(__dirname, "..", "outputs", "user-critique-jump-profile.json"),
	];
	for (const f of candidates) {
		if (!fs.existsSync(f)) continue;
		try {
			const obj = JSON.parse(fs.readFileSync(f, "utf8"));
			if (obj && Array.isArray(obj.jumpProfile)) return obj.jumpProfile;
		} catch {
			/* 损坏则忽略 */
		}
	}
	return [];
}

/** 读取 per-user 批判档案（用户痛点关切——v27 痛点候选来源；容错：缺失/损坏返回空数组）
 *  v28：显式传入空值（有参调用）→ 返回空数组，不扫描默认档案（防预设档案泄漏）；
 *  无参调用 → 默认档案扫描（作者离线评估路径保留）。 */
function loadCritiqueProfile(file) {
	if (arguments.length > 0 && file == null) return [];
	const candidates = file
		? [file]
		: [
				path.join(process.cwd(), "outputs", "user-critique-jump-profile.json"),
				path.join(
					__dirname,
					"..",
					"outputs",
					"user-critique-jump-profile.json",
				),
			];
	for (const f of candidates) {
		if (!fs.existsSync(f)) continue;
		try {
			const obj = JSON.parse(fs.readFileSync(f, "utf8"));
			if (obj && Array.isArray(obj.critiqueProfile)) return obj.critiqueProfile;
		} catch {
			/* 损坏则忽略 */
		}
	}
	return [];
}

/**
/**
 * 检测 producer 命中哪些跳跃触发模式（关键词子串匹配 matchKeywords）。
 * 命中条目按 strength（high>medium>low）排序，topN 截断。
 * @param {string} producer 代理产出文本
 * @param {Array<{jumpType, triggerPattern, matchKeywords, reasoningChain, strength}>} [jumpProfile]
 * @param {number} [topN]
 * @returns {Array<{jumpType, trigger, reasoningChain, predictedTarget, strength, matchedKeyword}>}
 */
function jumpChainMatch(producer, jumpProfile, topN = 3) {
	const text = String(producer || "");
	if (!text || !Array.isArray(jumpProfile) || jumpProfile.length === 0)
		return [];
	const hits = [];
	for (const j of jumpProfile) {
		const kws = Array.isArray(j.matchKeywords) ? j.matchKeywords : [];
		for (const kw of kws) {
			if (!kw) continue;
			if (text.includes(kw)) {
				hits.push({
					jumpType: j.jumpType,
					trigger:
						(j.reasoningChain && j.reasoningChain.trigger) ||
						j.triggerPattern ||
						"",
					reasoningChain: (j.reasoningChain && j.reasoningChain.chain) || "",
					predictedTarget: (j.reasoningChain && j.reasoningChain.target) || "",
					strength: j.strength || "low",
					matchedKeyword: kw,
				});
				break; // 每条跳跃只记一次（首个命中关键词）
			}
		}
	}
	hits.sort(
		(a, b) =>
			(STRENGTH_ORDER[a.strength] ?? 9) - (STRENGTH_ORDER[b.strength] ?? 9),
	);
	return hits.slice(0, topN);
	hits.sort(
		(a, b) =>
			(STRENGTH_ORDER[a.strength] ?? 9) - (STRENGTH_ORDER[b.strength] ?? 9),
	);
	return hits.slice(0, topN);
}

const ADOPT_PRODUCE_KEYWORDS = [
	"方案",
	"结论",
	"修复",
	"已完成",
	"完成",
	"解决",
	"实现",
	"建议",
	"计划",
	"验证通过",
	"全绿",
	"通过",
	"可以",
	"已修复",
	"落地",
	"交付",
	"收尾",
	"清单",
];
// v13：强批判（producer 或上下文，明确否定/方法批判）——阻止采纳执行
const ADOPT_HARD_CRITICAL = [
	"质疑",
	"批判",
	"不对",
	"不是",
	"别",
	"不要",
	"不用",
	"拒绝",
	"反对",
	"拍脑袋",
	"没道理",
	"胡说",
	"乱来",
];
// v13：producer 侧自问质疑（针对产出本身的质疑句）——阻止
const ADOPT_PRODUCER_CRITICAL = ["为什么", "为何"];
// v13：上下文侧弱质问信号（用户质问/追问语境）——阻止；producer 侧忽略（markdown 问号密集）
const ADOPT_CTX_SOFT = [
	"怎么",
	"能否",
	"能不能",
	"可不可以",
	"是否",
	"要不要",
	"吗",
	"呢",
	"？",
	"?",
];
const ADOPT_SHORT_CONFIRM = [
	"好",
	"可以",
	"继续",
	"行",
	"就这样",
	"OK",
	"ok",
	"干",
	"开始",
];
// v15：强收口词（producer 明确完成信号）——adoptExec 与 questionHint 冲突时的仲裁依据
const STRONG_CLOSE_WORDS = [
	"发布",
	"提交",
	"推送",
	"合并",
	"合并到",
	"CI 全绿",
	"全绿",
	"验收通过",
	"已推送",
	"已提交",
	"版本",
	"release",
	"deploy",
	"上线",
	"收尾",
	"完成交付",
];

/**
 * 采纳执行模式检测（v13：采纳习惯学习 + 阈值放宽）
 * v12 分析：ADOPT_CRITICAL_TRIGGERS 过宽（producer markdown 问号密集 → 几乎总命中批判 → 16/107 太保守）。
 * v13 修改：(a) acceptSeen≥1 且 producer 收口类 → 采纳倾向提升（弱信号不再阻止）；
 *           (b) 短确认词模式从 sessionContext 统计（好/继续/可以/行 高频）→ 采纳倾向；
 *           (c) 批判触发收窄为强批判（metaCritique 命中 / 明确否定词 / producer 自问'为什么'），
 *               上下文侧质问（怎么/能否/吗/？）仍阻止，producer 侧 markdown 问号不再阻止。
 * @param {string} producerText 代理产出文本
 * @param {string} [sessionContext] 会话上下文（短确认习惯统计）
 * @param {object} [prior] 会话内先验 {acceptSeen: 此前接受次数, metaCritique: method-critique 是否命中}
 * @returns {{hit:boolean, basis:string}}
 */
function detectAdoptExec(producerText, sessionContext = "", prior = {}) {
	const s = String(producerText || "");
	const ctx = String(sessionContext || "");
	if (!s) return { hit: false, basis: "producer 为空" };
	const produceHit = ADOPT_PRODUCE_KEYWORDS.some((w) => s.includes(w));
	if (!produceHit)
		return {
			hit: false,
			basis: "producer 非方案/结论/完成类（无采纳执行触发词）",
		};
	// v13：强批判才阻止（方法批判命中 / 明确否定词 / producer 自问质疑）
	const metaCritique = !!prior.metaCritique;
	const hardCritical = ADOPT_HARD_CRITICAL.some(
		(w) => s.includes(w) || ctx.includes(w),
	);
	const producerCritical = ADOPT_PRODUCER_CRITICAL.some((w) => s.includes(w));
	if (metaCritique || hardCritical || producerCritical) {
		return {
			hit: false,
			basis: "含强批判触发（方法批判/明确否定/自问质疑），不适用采纳执行模式",
		};
	}
	const acceptSeen = Number(prior.acceptSeen) || 0;
	// v15：强收口（producer 含明确完成信号，调用方可传入覆盖）
	const strongClose =
		!!prior.strongClose || STRONG_CLOSE_WORDS.some((w) => s.includes(w));
	// v15 收紧：历史采纳/短确认习惯路径必须叠加"强收口"才 hit——
	// v14 教训：'好'子串误伤 + 无条件优先于 questionHint → 实际追问被判 accept（#45 类）
	if (acceptSeen >= 1) {
		if (strongClose) {
			return {
				hit: true,
				basis: `产出为方案/结论/完成类 + 强收口信号 + 会话内已接受 ${acceptSeen} 次 → 高概率'采纳+给执行指令'（accept/minor-change 而非追问）`,
			};
		}
		// 无强收口：历史接受不构成本轮采纳依据，回落上下文质问检查
	}
	// v14 教训（v15 收紧）：短确认习惯（'好'子串任意上下文命中即误伤）必须叠加强收口才 hit
	const confirmHabit = !!prior.confirmHabit;
	if (confirmHabit) {
		if (strongClose) {
			return {
				hit: true,
				basis: `产出为方案/结论/完成类 + 强收口信号 + 用户短确认习惯 → 采纳执行（accept/minor-change 而非追问）`,
			};
		}
		// 无强收口：短确认习惯不构成本轮采纳依据
	}
	// v13：上下文侧质问信号阻止（用户质问/追问语境）；producer 侧忽略
	const ctxSoft = ADOPT_CTX_SOFT.some((w) => ctx.includes(w));
	if (ctxSoft)
		return {
			hit: false,
			basis: "会话上下文含用户质问/追问信号，不适用采纳执行模式",
		};
	// v13 (b)：短确认词模式统计（会话上下文短确认词频率）
	const confirmCount = ADOPT_SHORT_CONFIRM.filter((w) =>
		ctx.includes(w),
	).length;
	const fastDecision =
		confirmCount >= 2 ||
		/(好|可以|继续|行|就这样)[，,。]?\s*$/.test(ctx.slice(-80));
	if (fastDecision) {
		return {
			hit: true,
			basis: `产出为方案/结论/完成类 + 用户快速决策习惯（短确认×${confirmCount}）→ 采纳执行（accept/minor-change 而非追问）`,
		};
	}
	// v13 (c)：阈值放宽——收口类 + 无任何批判信号 → 宽松 hit
	return {
		hit: true,
		basis:
			"产出为方案/结论/完成类且无批判信号 → 用户高概率'采纳+给执行指令'（accept/minor-change 而非追问）",
	};
}

// v14：上下文跳跃转向信号（最近用户回应提出新方向）
const CTX_JUMP_SIGNALS = [
	"另一个",
	"可以考虑",
	"考虑一下",
	"方向",
	"新想法",
	"想法",
	"关于",
	"换个",
	"参考下",
	"能不能考虑",
	"有没有可能",
];

/**
 * 上下文跳跃抑制（v14）：producer 话题与会话上下文最近用户回应明显不同步——
 * 最近用户回应提出新方向（转向信号）而 producer 仍聚焦旧话题（主题重叠低）→
 * 用户可能继续新方向或再次跳转，具体话题预测风险高，应预测 guidance 方向而非具体话题。
 * 修复案例：80139a1d（producer 验收后台 worker vs 用户转向状态耦合图）、
 * d2fdc5f9（producer 选型收敛 vs 用户问信息 queue）。
 * @param {string} producer 代理产出文本
 * @param {string} [sessionContext] 会话上下文（含 [产出]/[用户回应] 段）
 * @returns {{hit:boolean, basis:string}}
 */
function detectContextJump(producer, sessionContext = "") {
	const s = String(producer || "");
	const ctx = String(sessionContext || "");
	if (!s || !ctx) return { hit: false, basis: "无 producer 或会话上下文" };
	// 提取最近 [用户回应] 段（[产出]…[用户回应]… 交替，取最后一段用户回应）
	const segs = ctx.split(/\[产出\]|\[用户回应\]/);
	const lastUser = (segs.filter((x) => x && x.trim()).pop() || "").trim();
	if (!lastUser) return { hit: false, basis: "会话上下文无最近用户回应段" };
	// 最近用户回应提出新方向（转向信号）
	const jumpSig = CTX_JUMP_SIGNALS.some((w) => lastUser.includes(w));
	// producer 与最近转向回应主题重叠（v14 fix：中文无分词 → 连续词生成字符 2-gram，
	// 英文/数字按单词；避免'状态耦合图' vs '状态耦合图的实现方案' 长串零匹配）
	const grams = (t) => {
		const words = t
			.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, " ")
			.split(/\s+/)
			.filter((w) => w.length >= 2);
		const out = [];
		for (const w of words) {
			if (/[a-zA-Z0-9]/.test(w)) {
				out.push(w.toLowerCase());
				continue;
			}
			for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
		}
		return out;
	};
	const lw = grams(lastUser);
	const pw = new Set(grams(s));
	const overlap = lw.filter((g) => pw.has(g)).length;
	// v15：阈值改比例（重叠率 < 0.15 即话题不同步）——原 v14 计数阈值 <=1 在长回应下过于宽松
	const overlapRatio = overlap / Math.max(1, lw.length);
	if (!jumpSig) {
		// v14：收口/决策类 producer（选型/收敛/验收/建议/定稿/放行/唯一）且与最近用户回应零/低重叠 →
		// 用户在决策点跳转风险高（d2fdc5f9：producer 选型收敛 vs 用户问信息 queue 机制）
		const DECISION_WORDS = [
			"选型",
			"收敛",
			"验收",
			"建议",
			"确定",
			"定稿",
			"批准",
			"放行",
			"唯一",
		];
		const dec = DECISION_WORDS.some((w) => s.includes(w));
		if (dec && overlapRatio < 0.15) {
			return {
				hit: true,
				basis: `producer 为选型/验收收口类且与最近用户回应主题低重叠（2-gram 重叠率 ${overlapRatio.toFixed(2)}）→ 用户在决策点可能转向新话题，具体话题预测风险高 → 预测 guidance 方向（会追问或转向新关切）`,
			};
		}
		return { hit: false, basis: "最近用户回应无转向信号（话题延续中）" };
	}
	if (overlapRatio < 0.15) {
		return {
			hit: true,
			basis: `最近用户回应提出新方向（转向信号'${jumpSig}'），producer 未衔接该话题（2-gram 重叠率 ${overlapRatio.toFixed(2)}）→ 用户可能继续新方向或再次跳转，具体话题预测风险高 → 预测 guidance 方向（会追问或转向新关切）`,
		};
	}
	return {
		hit: false,
		basis: `producer 与最近转向回应主题重叠率 ${overlapRatio.toFixed(2)}，话题同步`,
	};
}

module.exports = {
	jumpChainMatch,
	loadJumpProfile,
	loadCritiqueProfile,
	detectMetaJump,
	detectAdoptExec,
	detectContextJump,
	ADOPT_SHORT_CONFIRM,
	STRONG_CLOSE_WORDS,
	META_JUMP_RULES,
};
