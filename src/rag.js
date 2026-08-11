/**
 * 提灯 v0.1 — RAG 相关历史检索（引用增强：解决"追问话题精确度"）
 *
 * 原理（用户决策 + 研究启发式 SeCom/PTKB）：预测器只给"当前产出 + 会话上下文"
 * 时信息不足——把该用户此前在类似场景下怎么反应的历史配对检索出来注入预测输入，
 * 让 LLM 模拟用户思维时有具体参照（"此用户上次遇到类似产出时追问了 X"）。
 *
 * 零依赖纯函数：
 *   tokenize(text)           → {token: weight}（长 token 权高：4-gram > 英文词 > 2-gram）
 *   buildHistoryIndex(pairs) → 倒排索引（docs: {pair, tokens}）
 *   retrieveRelated(q, index, k) → top-k 相关配对（关键词重叠加权 + 重叠率归一化）
 *
 * 泄漏红线：索引必须只含数据组（train）配对——验证组配对（尤其 reply）是答案，
 * 检索到即泄漏。调用方负责传 train（见 backtest.runBacktest）。
 */
const CJK_RE = /[^\u4e00-\u9fff]/g;

/** 中文高频无信息量词 + 通用停用词（预测上下文专用，勿用于业务分类） */
const STOP = new Set([
	"的", "了", "和", "是", "在", "有", "我", "你", "他", "她", "它", "这", "那",
	"也", "都", "就", "不", "要", "个", "与", "及", "或", "一个", "可以", "什么",
	"怎么", "为什么", "那个", "这个", "我们", "你们", "他们", "自己", "时候", "现在",
	"还是", "但是", "因为", "所以", "如果", "虽然", "即使", "把", "被", "让", "对",
	"从", "到", "上", "下", "中", "为", "之", "于", "等", "说", "看", "做", "用",
	"请", "好", "继续", "开始", "完成", "行", "吧", "呢", "吗", "啊", "呀", "哦",
	"嗯", "还有", "能", "会", "想", "跟", "给", "最", "更", "很", "太", "非常",
	"比较", "应该", "可能", "大概", "也许", "一下", "可以了", "没问题", "再看看",
	"the", "and", "for", "with", "this", "that", "from", "have", "you", "your",
	"what", "why", "how", "was", "are", "not", "but", "can", "will", "just",
]);

/**
 * 分词 + 加权：长 token 信息量大，权重高。
 * - 英文/数字词（≥3 字符）：权重 = min(3 + len/4, 6)
 * - 中文 2-gram：权重 1（高频、共现基础）
 * - 中文 4-gram：权重 2.5（语义单元，信息量大）
 * @param {string} text
 * @returns {Record<string, number>} token → weight
 */
function tokenize(text) {
	const t = String(text || "").toLowerCase();
	const weights = {};
	const add = (tok, w) => {
		if (tok.length >= 2 && !STOP.has(tok)) {
			weights[tok] = Math.max(weights[tok] || 0, w);
		}
	};
	// 英文/数字词
	for (const m of t.matchAll(/[a-z0-9]{3,}/g)) {
		add(m[0], Math.min(3 + m[0].length / 4, 6));
	}
	// 中文连续串
	const cjk = t.replace(CJK_RE, "");
	if (cjk.length >= 2) {
		for (let i = 0; i < cjk.length - 1; i++) add(cjk.slice(i, i + 2), 1);
	}
	if (cjk.length >= 4) {
		for (let i = 0; i < cjk.length - 3; i++) add(cjk.slice(i, i + 4), 2.5);
	}
	return weights;
}

/**
 * 从历史 QA 配对构建倒排索引（walk-forward：只喂 train，防泄漏）
 * @param {Array<{topic, reply, ts, sessionId}>} pairs
 * @returns {{docs: Array<{pair, tokens}>}} 空输入返回 {docs: []}
 */
function buildHistoryIndex(pairs) {
	const docs = [];
	for (const p of pairs || []) {
		if (!p || (!p.topic && !p.reply)) continue;
		const text = `${p.topic || ""} ${p.reply || ""}`;
		const tokens = tokenize(text);
		if (Object.keys(tokens).length === 0) continue;
		docs.push({ pair: p, tokens });
	}
	return { docs };
}

/**
 * 检索与查询文本最相关的 top-k 历史配对（关键词重叠加权 + 重叠率归一化）
 * @param {string} q 查询文本（当前 producer）
 * @param {{docs:Array}} index buildHistoryIndex 产物
 * @param {number} [k=3]
 * @returns {Array<{rank, producerSnippet, userReply, ts, sessionId, score}>}
 */
function retrieveRelated(q, index, k = 3) {
	if (!index || !index.docs || index.docs.length === 0) return [];
	const qt = tokenize(q);
	const qKeys = Object.keys(qt);
	if (qKeys.length === 0) return [];
	const scored = [];
	for (const d of index.docs) {
		let score = 0;
		let hits = 0;
		for (const tk of qKeys) {
			const w = d.tokens[tk];
			if (w) {
				score += qt[tk] * w;
				hits += 1;
			}
		}
		if (hits === 0) continue;
		// 重叠率归一化：命中 token 数 / 双方 token 数几何均值（防长文本天然优势）
		const overlap = hits / Math.sqrt(qKeys.length * Math.max(1, Object.keys(d.tokens).length));
		scored.push({ score: score * (1 + overlap), pair: d.pair, hits });
	}
	scored.sort((a, b) => b.score - a.score);
	return scored.slice(0, k).map((s, i) => ({
		rank: i + 1,
		producerSnippet: String(s.pair.topic || "").slice(0, 120),
		userReply: String(s.pair.reply || "").slice(0, 80),
		ts: s.pair.ts || 0,
		sessionId: s.pair.sessionId || "",
		score: Math.round(s.score * 1000) / 1000,
	}));
}

module.exports = { tokenize, buildHistoryIndex, retrieveRelated };
