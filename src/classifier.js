/**
 * 提灯 v0.1 — 对抗/引导模式学习器（NFR-02 主门：对抗+引导准确率 ≥50%）
 * 判别式朴素贝叶斯：特征 = 话题文本 2-gram（粗粒度，无分词依赖）。
 * 类别三桶：adversarial（reject/minor/major）、guidance（missing-info）、accept。
 * 决策 = LLR（对数似然比 vs accept，odds-ratio 语义消分母规模偏置）：
 *   max(advLLR, guidLLR) ≥ tau 才输出非 accept，否则 accept 兜底（保守）。
 * 全部参数只在训练组内学习，验证组只读（walk-forward 防泄漏）。
 */
const BUCKET_OF = {
	adversarial: ["reject", "minor-change", "major-change"],
	guidance: ["missing-info"],
	accept: ["accept"],
};
const LABEL_TO_BUCKET = {};
for (const [b, labels] of Object.entries(BUCKET_OF))
	for (const l of labels) LABEL_TO_BUCKET[l] = b;

const DEFAULT_OPTS = {
	vocabCap: 500,
	laplace: 1,
	dfMax: 0.9,
	minDf: 3, // 低频特征过滤：df<3 的 gram 噪声大（少样本桶条件概率虚高），不进 vocab
	maxGramsPerDoc: 80,
};
const DEFAULT_TAU = 1.5; // 相对先验提升门槛：非 accept 桶 后验/先验 ≥ tau 才输出（第 3 轮：绝对后验门槛吞掉对抗信号，改为相对提升）
const POST_MIN = 0.3; // 非 accept 后验绝对下限（防低置信乱猜）
/** 产出类型词（第 3 轮特征增强 + 预测器信息量轮：补完成声明类——scene-check 完成声明/报告是引导高发产出） */
const TYPE_WORDS = [
	"方案", "设计", "实现", "修复", "重构", "回答", "分析", "代码", "报告", "架构", "计划", "建议",
	"完成", "推送", "提交", "测试", "验证", "落地", "总结", "汇报",
];
function extractFeatures(text) {
	const s = String(text || "").replace(/\s+/g, "");
	if (s.length < 2) return [];
	const set = new Set();
	for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
	return [...set].slice(0, DEFAULT_OPTS.maxGramsPerDoc);
}

/**
 * 第 3 轮特征增强 + 诊断修复轮（NFR-02 主门）：产出级合成特征 + 2-gram + 会话状态特征。
 * 全部可从 topic 文本与同会话先前标签计算（learn 与 classify 两侧一致，无泄漏）：
 *  - len:short/mid/long：topic 长度分段（<50 / 50-300 / >300）
 *  - has-code：代码/结构标记（括号、=>、扩展名、function/const/import/return）
 *  - has-number：含数字
 *  - type:<词>：产出类型词命中（方案/实现/修复/重构/回答…）
 *  - sess-adv-seen / sess-guid-seen：本会话先前已出现对抗/追问（scene-check：P(对抗|已有对抗)=0.62）
 *  - sess-stage:early|mid|late：本配对在会话中的相对位置（对抗偏后期 61%）
 * 合成特征优先于 2-gram（Set 插入序在前，slice 后 2-gram 被截断时保合成）。
 * @param {string} text 话题文本
 * @param {object} [ctx] 会话状态 {advSeen, guidSeen, stage}（诊断修复轮新增，缺省 0/0/0）
 */
function extractPairFeatures(text, ctx) {
	const s = String(text || "");
	const feats = new Set();
	if (s.length < 50) feats.add("len:short");
	else if (s.length <= 300) feats.add("len:mid");
	else feats.add("len:long");
	if (/[{}[\]()=]|=>|\.\w{1,5}$|function\b|const\b|import\b|return\b/.test(s)) feats.add("has-code");
	if (/\d/.test(s)) feats.add("has-number");
	for (const w of TYPE_WORDS) if (s.includes(w)) feats.add(`type:${w}`);
	if (ctx) {
		if ((ctx.advSeen || 0) > 0) feats.add("sess-adv-seen");
		if ((ctx.guidSeen || 0) > 0) feats.add("sess-guid-seen");
		const st = ctx.stage;
		if (typeof st === "number") {
			if (st < 0.33) feats.add("sess-stage:early");
			else if (st < 0.67) feats.add("sess-stage:mid");
			else feats.add("sess-stage:late");
		}
	}
	const compact = s.replace(/\s+/g, "");
	if (compact.length >= 2) {
		for (let i = 0; i < compact.length - 1; i++) feats.add(compact.slice(i, i + 2));
	}
	return [...feats].slice(0, DEFAULT_OPTS.maxGramsPerDoc);
}

/** 合成特征判定（诊断修复轮 F-5：合成特征豁免 dfMax/minDf 过滤） */
function isSynthFeature(g) {
	return g.startsWith("len:") || g.startsWith("has-") || g.startsWith("type:") || g.startsWith("sess-");
}

/**
 * 会话状态跟踪（诊断修复轮 C）：按时间序遍历 pairs 时维护每个会话的
 * 已对抗/已追问计数与配对序号，输出每个 pair 的 {advSeen, guidSeen, stage}。
 * @param {Array} sortedPairs 已按 ts 排序的 pairs
 * @returns {Map} pairIndex -> ctx
 */
function computeSessionCtx(sortedPairs) {
	const state = new Map(); // sessionId -> {adv, guid, idx}
	const out = new Map();
	const total = {}; // sessionId -> 会话配对总数（预扫）
	for (const p of sortedPairs) total[p.sessionId] = (total[p.sessionId] || 0) + 1;
	for (let i = 0; i < sortedPairs.length; i++) {
		const p = sortedPairs[i];
		const st = state.get(p.sessionId) || { adv: 0, guid: 0, idx: 0 };
		out.set(i, { advSeen: st.adv, guidSeen: st.guid, stage: st.idx / Math.max(1, total[p.sessionId] || 1) });
		st.idx += 1;
		const bucket = LABEL_TO_BUCKET[p.label];
		if (bucket === "adversarial") st.adv += 1;
		else if (bucket === "guidance") st.guid += 1;
		state.set(p.sessionId, st);
	}
	return out;
}

/**
 * 训练：learnNaiveBayes(pairs) → model
 * pairs: [{topic, label, ts, sessionId}]（label ∈ accept/minor-change/major-change/reject/missing-info）
 * vocab 按 odds-ratio（非 accept 桶相对 accept 的超额）降序选取，保证正 LLR 特征优先；
 * 合成特征（len:/has-/type:/sess-）豁免 df 过滤直接进 vocab（F-5）。
 * 诊断修复轮：Laplace 分母按 vocab 归一化（N_b + V·α，F-3）；会话状态特征（C）。
 */
function learnNaiveBayes(pairs, opts = {}) {
	const o = Object.assign({}, DEFAULT_OPTS, opts);
	const sorted = pairs.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0)); // 时间序（会话状态无泄漏）
	const ctxMap = computeSessionCtx(sorted);
	const bucketN = { adversarial: 0, guidance: 0, accept: 0 };
	const df = {}; // gram -> 文档数（全桶）
	const bucketDf = {}; // gram -> {bucket: 文档数}
	for (let i = 0; i < sorted.length; i++) {
		const p = sorted[i];
		const bucket = LABEL_TO_BUCKET[p.label];
		if (!bucket) continue;
		const grams = extractPairFeatures(p.topic, ctxMap.get(i));
		bucketN[bucket] += 1;
		const seen = new Set();
		for (const g of grams) {
			if (seen.has(g)) continue;
			seen.add(g);
			df[g] = (df[g] || 0) + 1;
			const bd = (bucketDf[g] ||= {});
			bd[bucket] = (bd[bucket] || 0) + 1;
		}
	}
	const total = sorted.length;
	if (total === 0) {
		return {
			trained: false,
			buckets: [],
			vocab: [],
			logP: {},
			vocabSize: 0,
			concreteLogProb: {},
			concreteN: {},
			total,
		};
	}
	// vocab：χ² 判别力选取（预测器信息量轮——修复"odds/高频混合选词偏置 guidance 桶"）
	// 原方案：max(P(adv),P(guid))/P(accept) odds + 高频混合。guidance 占训练集 65% 时
	// 高频 gram 天然偏 guidance，vocab 全体偏置 → 任何样本后验恒 guidance=1（R-1 单模板饱和）。
	// χ² 对频率归一化（stat-check §2 已验证：adv vs accept 逐特征卡方 2216 个 p<0.05）——
	// 选三桶判别力强的词，不受先验主导。合成特征仍强制并入（F-5）。
	const dfCut = Math.floor(total * o.dfMax);
	const candidates = Object.keys(df).filter(
		(g) => isSynthFeature(g) || (df[g] >= (o.minDf || 1) && df[g] <= dfCut), // F-5：合成特征豁免
	);
	const bucketNames = Object.keys(bucketN);
	const chi2 = (g) => {
		let s = 0;
		for (const b of bucketNames) {
			const obs = (bucketDf[g] || {})[b] || 0;
			const exp = (bucketN[b] / total) * df[g];
			if (exp > 0) s += ((obs - exp) * (obs - exp)) / exp;
		}
		return s;
	};
	const synthFeats = Object.keys(df).filter(isSynthFeature); // 合成特征强制并入 vocab
	const byChi2 = candidates
		.filter((g) => !isSynthFeature(g))
		.sort((a, b) => chi2(b) - chi2(a))
		.slice(0, o.vocabCap);
	const vocab = [...new Set([...synthFeats, ...byChi2])];
	const vocabSize = vocab.length;
	// Laplace 平滑条件概率（诊断修复轮 F-3：分母 = 桶样本数 + α·V，标准归一化——未见过 gram 不再失真）
	const logP = {};
	for (const b of Object.keys(bucketN)) {
		logP[b] = {};
		const denom = bucketN[b] + o.laplace * vocabSize;
		for (const g of vocab)
			logP[b][g] = Math.log(((bucketDf[g] || {})[b] || 0) + o.laplace) - Math.log(denom);
	}
	// 对抗桶内具体类条件概率（reject/minor-change/major-change），同样归一化
	const concreteN = { reject: 0, "minor-change": 0, "major-change": 0 };
	const concreteDf = {}; // gram -> {concrete: 文档数}（仅对抗桶文档）
	for (let i = 0; i < sorted.length; i++) {
		const p = sorted[i];
		if (LABEL_TO_BUCKET[p.label] !== "adversarial") continue;
		concreteN[p.label] += 1;
		const seen = new Set();
		for (const g of extractPairFeatures(p.topic, ctxMap.get(i))) {
			if (seen.has(g)) continue;
			seen.add(g);
			const cd = (concreteDf[g] ||= {});
			cd[p.label] = (cd[p.label] || 0) + 1;
		}
	}
	const concreteLogProb = {};
	for (const c of Object.keys(concreteN)) {
		concreteLogProb[c] = {};
		const denom = Math.max(concreteN[c], 1) + o.laplace * vocabSize; // F-9 + F-3
		for (const g of vocab)
			concreteLogProb[c][g] =
				Math.log(((concreteDf[g] || {})[c] || 0) + o.laplace) - Math.log(denom);
	}
	return {
		trained: true,
		buckets: Object.keys(bucketN),
		vocab,
		logP,
		vocabSize,
		// 类别先验：从训练组类频率学习（accept 占多数 → 决策自动保守，FR-09 精神）
		prior: {
			accept: bucketN.accept / total,
			adversarial: bucketN.adversarial / total,
			guidance: bucketN.guidance / total,
		},
		concreteLogProb,
		concreteN,
		total,
	};
}

/**
 * 分类：classify(model, topic, tau, ctx) → {expectedChoice, confidence, posteriors}
 * 后验决策（带先验校准）：logPost(b) = log(prior[b]) + Σ logP[b][g]，softmax 归一。
 * 第 3 轮决策门槛改【相对先验提升】：非 accept 桶仅当
 *   LR(bucket) = 后验/先验 ≥ tau（默认 1.5）且后验 ≥ POST_MIN(0.3) 才输出；
 * 否则 accept 兜底（宁缺毋滥）。相对提升比绝对后验门槛稳——
 * accept 先验占多数时非 accept 桶绝对后验天然低（第 2 轮 tau=0.8 把对抗信号全吞）。
 * 对抗桶内用具体类 LLR（相对 reject）选最可能类。
 * 诊断修复轮：新增 ctx（会话状态特征，与 learn 侧 computeSessionCtx 一致）。
 */
function classify(model, topic, tau = DEFAULT_TAU, ctx) {
	if (!model || !model.trained)
		return { expectedChoice: "accept", confidence: 0.3, posteriors: { accept: 1 } };
	const grams = extractPairFeatures(topic, ctx).filter(
		(g) => model.logP.accept && g in model.logP.accept,
	);
	const logPost = {};
	for (const b of model.buckets) {
		let s = Math.log(model.prior[b] || 1e-9);
		for (const g of grams) s += model.logP[b][g] || 0;
		logPost[b] = s;
	}
	// softmax 归一 → 后验概率
	const maxLog = Math.max(...Object.values(logPost));
	const exps = {};
	let sumExp = 0;
	for (const b of model.buckets) {
		exps[b] = Math.exp(logPost[b] - maxLog);
		sumExp += exps[b];
	}
	const post = {};
	for (const b of model.buckets) post[b] = exps[b] / sumExp;
	const advP = post.adversarial;
	const guidP = post.guidance;
	// 相对先验提升（后验/先验），先验为 0 时 LR 为 0（不输出该桶）
	const advLR = model.prior.adversarial > 0 ? advP / model.prior.adversarial : 0;
	const guidLR = model.prior.guidance > 0 ? guidP / model.prior.guidance : 0;
	let expectedChoice;
	let confidence;
	if (advLR >= tau && advP >= POST_MIN && advLR >= guidLR) {
		// 对抗桶内：具体类 LLR（相对 reject）取最大
		const cs = {};
		for (const c of Object.keys(model.concreteN)) {
			let s = 0;
			for (const g of grams)
				s += (model.concreteLogProb[c][g] || 0) - (model.concreteLogProb.reject[g] || 0);
			cs[c] = s;
		}
		expectedChoice = Object.keys(cs).sort((a, b) => cs[b] - cs[a])[0] || "reject";
		confidence = Math.min(0.9, Math.max(0.5, advP));
	} else if (guidLR >= tau && guidP >= POST_MIN && guidLR > advLR) {
		expectedChoice = "missing-info";
		confidence = Math.min(0.9, Math.max(0.5, guidP));
	} else {
		expectedChoice = "accept";
		confidence = Math.max(0.3, post.accept);
	}
	return { expectedChoice, confidence, posteriors: post };
}

module.exports = {
	extractFeatures,
	extractPairFeatures,
	learnNaiveBayes,
	classify,
	LABEL_TO_BUCKET,
	BUCKET_OF,
	DEFAULT_TAU,
	POST_MIN,
};
