/**
 * 提灯 v0.1 — 评分数学化（用户决策：评分需数学解，不用 LLM 主观分）
 * ① 追问必要性 = 信息论 EIG：EIG = -p·log2(p) - (1-p)·log2(1-p)，p=P(用户对此类追问有实质回应)
 * ② 追问痛点 = 统计 PMI/共现：预测追问话题与用户关切维度的命中强度
 * ③ 回答质量 = answerQuality(reply)：用户回答本身的信息量/相关性/真实性——
 *    低质量回答（steering/自动化注入/含糊跑题/低信息量）不当评判权重
 * 追问价值 = necessity × pain；final = (0.6·match + 0.4·value) × (0.4 + 0.6·answerQuality)
 * 零依赖，纯 stdlib。
 */
const fs = require("fs");
const path = require("path");

/** strength 文本 → 数值权重 */
function strengthWeight(s) {
	if (s === "high") return 1.0;
	if (s === "medium") return 0.7;
	return 0.4; // low / 默认
}

const STOPWORDS = new Set([
	"这个",
	"那个",
	"什么",
	"怎么",
	"如何",
	"怎样",
	"为什么",
	"能否",
	"能不能",
	"要不要",
	"是否",
	"是不是",
	"可以",
	"一个",
	"问题",
	"就是",
	"我们",
	"你们",
	"他们",
	"这样",
	"那样",
	"然后",
	"而且",
	"如果",
	"因为",
	"所以",
	"但是",
	"还是",
	"以及",
	"对于",
	"没有",
	"不是",
	"不会",
	"一直",
	"一下",
	"一点",
	"东西",
	"情况",
	"方面",
	"时候",
	"现在",
	"已经",
	"还是",
	"看看",
	"觉得",
	"还有",
	"对吧",
	"呢",
	"吗",
	"啊",
	"呀",
	"吧",
	"了",
	"的",
	"吗",
	"我",
	"你",
	"他",
	"它",
	"用户",
	"随后",
	"回复",
	"回应",
	"当时",
	"产出",
	"追问",
	"确认",
	"方案",
	"会",
	"这个",
	"如何",
]);

/** 从文本提取候选关键词（中文 2-6 字片段 + 英文/数字 token，去停用词） */
function extractKeywords(text, minLen = 2) {
	const out = new Set();
	const s = String(text || "");
	// 英文/数字 token
	for (const m of s.match(/[A-Za-z][A-Za-z0-9_-]{1,19}/g) || []) {
		if (!STOPWORDS.has(m.toLowerCase())) out.add(m);
	}
	// 中文 2-6 字片段（滑动窗口去停用）
	const han = s.replace(/[^\u4e00-\u9fff]/g, "");
	if (han.length >= minLen) {
		for (let w = 2; w <= 6 && w <= han.length; w++) {
			for (
				let i = 0;
				i + w <= han.length;
				i += Math.max(1, Math.floor(w / 2))
			) {
				const g = han.slice(i, i + w);
				if (!STOPWORDS.has(g)) out.add(g);
			}
		}
	}
	return [...out];
}

/** 从 train 学高频 2-3 字词空间（统计驱动，非模式匹配）：key 空间 = top-K 高频词，重叠率远高于全片段组合 */
function buildWordSpace(pairs, topK = 50) {
	const freq = {};
	for (const p of pairs || []) {
		if (!p || !p.topic) continue;
		for (const k of extractKeywords(String(p.topic), 2)) {
			if (k.length <= 3) freq[k] = (freq[k] || 0) + 1;
		}
	}
	return Object.entries(freq)
		.sort((a, b) => b[1] - a[1])
		.slice(0, topK)
		.map(([k]) => k);
}

/** 追问类型键：命中词空间（wordSpace）中**最高频代表词**（wordSpace 按频次降序）——单代表词聚合：
 * types ≤ 词空间+1，每类型样本充足，Laplace 平滑后条件分布可信（组合 key 导致每类型 1 样本、
 * 条件熵恒 > 边际熵 → EIG 恒负）。无 wordSpace → 排序后第一短词（兼容单参调用）；
 * 无关键词 → "generic"。学习侧与评分侧共用。 */
function typeKey(text, wordSpace) {
	const kws = extractKeywords(String(text || ""), 2).filter(
		(k) => k.length <= 3,
	);
	const uniq = [...new Set(kws)].sort();
	if (!uniq.length) return "generic";
	if (wordSpace && wordSpace.length) {
		const hit = wordSpace.filter((w) => uniq.includes(w));
		return hit.length ? hit[0] : "generic";
	}
	return uniq[0];
}

/** Shannon 熵（log2），输入 {key: count} */
function entropy(dist) {
	const vals = Object.values(dist || {});
	const total = vals.reduce((a, b) => a + b, 0);
	if (!total) return 0;
	let h = 0;
	for (const v of vals) {
		const p = v / total;
		if (p > 0) h -= p * Math.log2(p);
	}
	return h;
}

/**
 * 学习追问-答案条件分布表（diag-math §1，EIG 数学重定义）
 * 答案类空间 Y = labelUserReply 类 {accept, minor-change, major-change, reject, missing-info}
 * + no-response（空回应是区分追问类型的信息，不丢弃）；unobservable → no-response。
 * 追问类型 t(q) = typeKey(topic)。条件分布 Laplace α=1 平滑；边际用经验计数。
 * 返回计数表（不存预计算 EIG，可审计可重算）。
 * @param {Array} pairs [{topic, reply}]（train 段，防泄漏）
 * @param {object} [opts] {alpha=1}
 * @returns {{n, alpha, marginal: {y:count}, types: {typeKey: {y:count}}}}
 */
function learnQuestionEIG(pairs, opts = {}) {
	const { labelUserReply } = require("./extractor");
	// α=0.15（轻平滑，防稀疏数据下条件熵>边际熵使 EIG 恒负）+ topK=100（词空间大，提高验证组命中率）
	const alpha = opts.alpha ?? 0.15;
	const wordSpace = buildWordSpace(pairs, opts.topK ?? 100);
	const types = {};
	const marginal = {};
	let n = 0;
	for (const p of pairs || []) {
		if (!p || !p.topic) continue;
		let y = labelUserReply(p.reply);
		if (y === "unobservable") y = "no-response";
		const t = typeKey(p.topic, wordSpace);
		types[t] = types[t] || {};
		types[t][y] = (types[t][y] || 0) + 1;
		marginal[y] = (marginal[y] || 0) + 1;
		n += 1;
	}
	return { n, alpha, wordSpace, marginal, types };
}

/** 对某类型计数算 EIG_norm = (H(边际) − H(条件|t)) / H(边际)；负值 clamp 0；H(边际)=0 → 0 */
function eigForType(typeCounts, marginal, alpha = 1) {
	const classes = Object.keys(marginal || {});
	if (!classes.length) return 0;
	const Hm = entropy(marginal);
	if (Hm === 0) return 0;
	const totalT = Object.values(typeCounts || {}).reduce((a, b) => a + b, 0);
	if (totalT === 0) return 0;
	const K = classes.length;
	let hCond = 0;
	for (const y of classes) {
		const c = (typeCounts[y] || 0) + alpha;
		const p = c / (totalT + alpha * K);
		if (p > 0) hCond -= p * Math.log2(p);
	}
	const eig = (Hm - hCond) / Hm;
	return Math.max(0, Math.round(eig * 100) / 100);
}

/**
 * 信息论必要性：EIG（期望信息增益，查表版）
 * 追问对候选答案空间的切半能力：EIG_norm = 1 − H(P(y|t))/H(P(y))；
 * 最优追问把答案分布切到单点（EIG→1）；与边际同分布 EIG→0。
 * 表缺失 / 类型未见 → EIG=0（不推荐追问，替换旧 p=0.5 默认）。
 * @param {string} questionText 预测的追问文本
 * @param {object} [opts] {eigTable} learnQuestionEIG 产物
 * @returns {{eig:number, basis:string}} eig∈[0,1]
 */
function eigScore(questionText, opts = {}) {
	const table = opts.eigTable;
	if (!table || !table.n) {
		return { eig: 0, basis: "无 EIG 表（冷启动）：不推荐追问" };
	}
	const t = typeKey(questionText, table.wordSpace);
	const tc = table.types[t];
	if (!tc) {
		return {
			eig: 0,
			basis: `追问类型「${t.slice(0, 40) || "generic"}」未见（EIG=0，不推荐追问）`,
		};
	}
	const eig = eigForType(tc, table.marginal, table.alpha ?? 1);
	return {
		eig,
		basis: `类型「${t.slice(0, 40)}」EIG_norm=${eig}（n=${Object.values(tc).reduce((a, b) => a + b, 0)}）`,
	};
}

/**
 * 构建关切词权重表（批判档案 + 跳跃档案 matchKeywords + 维度词表）
 * v28 per-user 接线，三通道：
 *   (a) profile 内嵌档案（critiqueProfile/dimensions 数组，来自 buildProfile 产物）→ 直接消费，不碰文件；
 *   (b) 显式文件（critiqueFile/dimFile）→ 只读该文件；
 *   (c) 无参调用 → 默认档案扫描（作者离线评估路径保留，向后兼容 --score）。
 * 显式传入非空对象但无档案字段 → 空关切表（不扫描默认档案，杜绝预设档案泄漏）。
 */
function buildConcernProfile(opts = {}) {
	const concerns = [];
	// 默认档案扫描仅限无参调用（离线评估路径）；有参调用（含空对象）= 只用显式通道，不扫描默认档案
	const defaultScan = arguments.length === 0;
	const addCritique = (critiqueProfile) => {
		for (const c of critiqueProfile || []) {
			const words = new Set();
			for (const e of c.typicalExpression || []) {
				for (const k of extractKeywords(e, 2)) {
					if (k.length >= 2 && k.length <= 8) words.add(k);
				}
			}
			if (words.size > 0) {
				concerns.push({
					name: c.critiqueType,
					keywords: [...words],
					strength: strengthWeight(c.strength),
				});
			}
		}
	};
	const addJump = (jumpProfile) => {
		for (const j of jumpProfile || []) {
			const kw = (j.matchKeywords || []).filter((k) => k.length >= 2);
			if (kw.length > 0) {
				concerns.push({
					name: j.jumpType,
					keywords: kw,
					strength: strengthWeight(j.strength),
				});
			}
		}
	};
	const addDims = (dims) => {
		for (const d of dims || []) {
			const kw = ((d && (d.keywords || d.words)) || []).filter(
				(k) => k && k.length >= 2,
			);
			if (kw.length > 0) {
				concerns.push({ name: d.name, keywords: kw, strength: 0.6 });
			}
		}
	};
	// (a) profile 内嵌档案
	if (Array.isArray(opts.critiqueProfile)) addCritique(opts.critiqueProfile);
	if (Array.isArray(opts.dimensions)) addDims(opts.dimensions);
	// (b)/(c) 文件通道（显式文件或默认扫描）
	const critFile =
		opts.critiqueFile ||
		(defaultScan
			? path.join(__dirname, "..", "outputs", "user-critique-jump-profile.json")
			: null);
	const dimFile =
		opts.dimFile ||
		(defaultScan
			? path.join(__dirname, "..", "outputs", "user-dimensions-llm.json")
			: null);
	if (critFile && fs.existsSync(critFile)) {
		try {
			const p = JSON.parse(fs.readFileSync(critFile, "utf8"));
			addCritique(p.critiqueProfile || []);
			addJump(p.jumpProfile || []);
		} catch (e) {
			/* 档案损坏则跳过 */
		}
	}
	if (dimFile && fs.existsSync(dimFile)) {
		try {
			addDims(JSON.parse(fs.readFileSync(dimFile, "utf8")));
		} catch (e) {
			/* 跳过 */
		}
	}
	return concerns;
}

/**
 * 痛点：追问话题与用户关切维度的共现命中强度（统计 PMI 的替代实现——关切词共现）
 * @param {string} questionText 预测的追问文本
 * @param {Array} concerns 关切词权重表（buildConcernProfile 产物）
 * @returns {{pain:number, hitConcern:string|null, basis:string}}
 */
function painPoint(questionText, concerns) {
	let best = { pain: 0, hitConcern: null, hits: [] };
	for (const c of concerns || []) {
		const hits = [];
		for (const kw of c.keywords) {
			if (kw && questionText.includes(kw)) hits.push(kw);
		}
		if (hits.length > 0) {
			// 命中比例归一 × 强度：命中 1 词即 0.5×strength，2 词以上接近满值
			const ratio = Math.min(
				1,
				(hits.length / Math.max(1, c.keywords.length)) * 3,
			);
			const pain = Math.min(1, ratio) * c.strength;
			if (pain > best.pain) {
				best = { pain: Math.round(pain * 100) / 100, hitConcern: c.name, hits };
			}
		}
	}
	return {
		pain: best.pain,
		hitConcern: best.hitConcern,
		basis: best.hitConcern
			? `命中关切「${best.hitConcern}」关键词 [${best.hits.join(", ")}]`
			: "未命中已知关切维度",
	};
}

/**
 * ③ 回答质量（评分第 3 维：用户回答本身评分——低质量回答不当评判权重）
 * (a) 信息量：有效长度（去停用词后）、独特长词量、结构标记（数字/列表/代码）
 * (b) 相关性：reply 与 producer 的关键词共现率（复用 extractKeywords）
 * (c) 真实性：steering/自动化编排特征、高重复率（复制粘贴）标记低真实性
 * @param {string} reply 用户实际回答
 * @param {string} producer 对应的代理产出
 * @returns {{quality:number, components:{information:number,relevance:number,authenticity:number}, flags:string[]}}
 *   quality ∈ [0,1]；steering/空回复 → quality 低（<0.3）
 *   quality ∈ [0,1]；steering/空回复 → quality 低（<0.3）
 */
/** 文本重复率估计：字符级唯一比例（低 = 高重复/复制粘贴）。0=无重复，1=全重复。 */
function duplicateRatio(text) {
	const s = String(text || "").replace(/\s+/g, "");
	if (s.length < 20) return 0;
	const unique = new Set(s).size;
	return 1 - unique / s.length;
}

function answerQuality(reply, producer) {
	const r = String(reply || "").trim();
	if (!r) {
		return {
			quality: 0,
			components: { information: 0, relevance: 0, authenticity: 0 },
			flags: ["empty"],
		};
	}
	// (a) 信息量
	const effectiveLen = r.replace(/[，。！？!?、\s]/g, "").length;
	const lenScore = Math.min(1, effectiveLen / 40); // ≥40 字信息量足
	const kws = extractKeywords(r, 2);
	const longWords = kws.filter((k) => k.length >= 3).length;
	const vocabScore = Math.min(1, longWords / 4); // ≥4 个长词
	const hasNum = /\d/.test(r);
	const hasList = /[•\-\d][.、)）]/.test(r) || r.includes("\n");
	const hasCode = /[{}();=<>]/.test(r);
	const structure = Math.min(
		1,
		(hasNum ? 1 : 0) + (hasList ? 1 : 0) + (hasCode ? 1 : 0),
	);
	const information =
		Math.round((0.4 * lenScore + 0.3 * vocabScore + 0.3 * structure) * 100) /
		100;

	// (b) 相关性：reply 与 producer 关键词共现率
	const pkws = extractKeywords(String(producer || ""), 2);
	const overlap = pkws.filter((k) => r.includes(k)).length;
	const relevance =
		pkws.length > 0
			? Math.min(1, (overlap / Math.max(3, pkws.length)) * 2.5)
			: 0;

	// (c) 真实性：steering/自动化编排特征 + 高重复率（复制粘贴）
	const flags = [];
	const STEERING_RE =
		/(你的任务是|以下是你的任务|请执行|请完成|等待你的输出|task completed|progress update|UPDATE:|Task: |Mid-run steering|You are a delegated)/i;
	const steering = STEERING_RE.test(r);
	if (steering) flags.push("steering");
	const dup = duplicateRatio(r);
	if (dup > 0.8) flags.push("duplicated");
	let authenticity = 1;
	if (steering) authenticity = 0.15;
	if (dup > 0.8) authenticity = Math.min(authenticity, 0.2);

	let quality =
		Math.round(
			(0.35 * information + 0.35 * relevance + 0.3 * authenticity) * 100,
		) / 100;
	// 真实性缺陷封顶：steering/复制粘贴消息即使信息量大也不得高权重（不当评判基准）
	if (steering || dup > 0.8) quality = Math.min(quality, 0.25);
	return {
		quality,
		components: { information, relevance, authenticity },
		flags,
	};
}

/**
 * 评分合成：consistency 由三维子分合成（anchors-v1-fixed）+ 第 4 维目标达成率（用户决策）
 * 第 4 维 goalAchievementScore：预测的反应（追问/收口/指令）对"用户意图下目标达成"的推进度
 *   —— 追问指向目标必要澄清点=高（70-90）；追问跑题/低效=低（30-50）；收口在目标达成后=高（80）；
 *      收口过早（目标未达成）=低（30）；方向错且拖累目标=最低（20-40）
 * 新公式（goal 存在时）：
 *   追问预测：consistency = 0.45·match + 0.25·followup + 0.15·answer + 0.15·goal
 *   非追问预测（followup≤0/null）：consistency = 0.75·match + 0.25·goal
 * 向后兼容：goal 缺失（旧 judge 输出）→ 保持原行为（追问 0.5/0.3/0.2，非追问 = match），
 *   不破坏旧轮次数据可比性。
 * @param {number|string} matchScore 0-100
 * @param {number|string|null} followupScore 0-100；非追问预测为 0 或 null
 * @param {number|string|null} answerExpectationScore 0-100
 * @param {number|string|null} [goalAchievementScore] 0-100；第 4 维目标达成率（可选，缺失回退旧公式）
 * @returns {number|null} consistency 0-100
 */
function synthesizeConsistency(
	matchScore,
	followupScore,
	answerExpectationScore,
	goalAchievementScore,
) {
	const m = Number(matchScore);
	if (!Number.isFinite(m)) return null;
	const f = Number(followupScore);
	const a = Number.isFinite(Number(answerExpectationScore))
		? Number(answerExpectationScore)
		: 0;
	const g = Number(goalAchievementScore);
	const hasGoal =
		Number.isFinite(g) &&
		goalAchievementScore !== null &&
		goalAchievementScore !== undefined;
	if (!Number.isFinite(f) || f <= 0) {
		// 非追问预测：收口质量由目标达成衡量（goal 存在）；否则 = match（旧行为）
		if (hasGoal) return Math.round((0.75 * m + 0.25 * g) * 10) / 10;
		return Math.round(m * 10) / 10;
	}
	if (hasGoal)
		return Math.round((0.45 * m + 0.25 * f + 0.15 * a + 0.15 * g) * 10) / 10;
	return Math.round((0.5 * m + 0.3 * f + 0.2 * a) * 10) / 10;
}

/**
 * 评分应用：对每个预测算 composite（含第 3 维回答质量权重）
 * @param {Array} rows 合并后的行：{id, predictedIntent, intentCategory, consistency, infoScore, relatedHistory, reply, producer}
 * @param {object} [opts] {concerns, historyOf}
 * @returns {Array<object>} {id, match, necessity, pain, value, composite, category, answerQuality, weight}
 *   composite = (0.6·match + 0.4·value) × (0.4 + 0.6·answerQuality)；non-guidance 保持 match（附 answerQuality 供统计）
 */
function evaluatePredictions(rows, opts = {}) {
	const concerns = opts.concerns || buildConcernProfile();
	const out = [];
	for (const r of rows) {
		const match =
			typeof r.consistency === "number" && Number.isFinite(r.consistency)
				? r.consistency / 100
				: null;
		const cat = String(r.intentCategory || "");
		const qText = String(r.predictedIntent || "");
		const isGuidance =
			cat === "guidance" ||
			(qText.includes("追问") && cat !== "accept" && cat !== "minor-change");
		// 第 3 维：回答质量权重（低质量回答不当评判权重）
		const aq = answerQuality(r.reply, r.producer);
		const weight = aq.flags.includes("empty")
			? 0
			: Math.round((0.4 + 0.6 * aq.quality) * 100) / 100;
		if (isGuidance) {
			const nec = eigScore(String(r.producer || ""), {
				eigTable: opts.eigTable || null,
			});
			const pain = painPoint(qText, concerns);
			const value = Math.round(nec.eig * pain.pain * 100) / 100;
			const rawComposite = match === null ? value : 0.6 * match + 0.4 * value;
			const composite = Math.round(rawComposite * weight * 100) / 100;
			out.push({
				id: r.id,
				match,
				necessity: nec,
				pain,
				value,
				composite,
				category: "guidance",
				answerQuality: aq,
				weight,
				excluded: weight === 0,
			});
		} else {
			out.push({
				id: r.id,
				match,
				necessity: null,
				pain: null,
				value: null,
				composite: match,
				category: cat || "non-guidance",
				answerQuality: aq,
				weight,
				excluded: weight === 0,
			});
		}
	}
	return out;
}

module.exports = {
	eigScore,
	learnQuestionEIG,
	typeKey,
	eigForType,
	entropy,
	painPoint,
	answerQuality,
	evaluatePredictions,
	synthesizeConsistency,
	buildConcernProfile,
	extractKeywords,
};
