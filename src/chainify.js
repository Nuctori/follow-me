/**
 * 提灯 v0.1 — 会话链抽象管线（用户决策：每个会话抽象成链）
 *
 * 会话 = 一条可分层的链：具体 QA 链 → 话题链 → 意图链 → 思维链。
 * 逐层抽象（per-user：发布社区后每个用户自己的会话走此管线）：
 *   buildSessionChain 产出链骨架（分段 + QA 序列，intent/thinking 待 LLM 填充）；
 *   collectChainJobs 遍历全部会话生成骨架并返回待抽象清单；
 *   LLM 抽象器（父会话分批执行）填充每段的 intent 与整链 thinking；
 *   预测时把相关会话的链（尤其 thinking）注入 predict 输入——AI 直接参考用户思维模式。
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { extractQAPairs } = require("./extractor");

/** 会话文件 → 安全链文件名（路径字符转义 + 短 hash 防超长/碰撞） */
function chainFileName(sessionId) {
	const h = crypto.createHash("sha1").update(String(sessionId)).digest("hex").slice(0, 12);
	const safe = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80) || "session";
	return `${safe}-${h}.json`;
}

/** 简单主题词提取：中文 2-gram + 英文/数字词（复用轻量停用词逻辑，不依赖 rag） */
const CJK_RE = /[^\u4e00-\u9fff]/g;
const STOP = new Set(["的","了","和","是","在","有","我","你","他","她","它","这","那","也","都","就","不","要","个","与","及","或","一个","可以","什么","怎么","为什么","那个","这个","我们","你们","他们","自己","时候","现在","还是","但是","因为","所以","如果","虽然","即使","把","被","让","对","从","到","上","下","中","为","之","于","等","说","看","做","用","请","好","继续","开始","完成","行","吧","呢","吗","啊","呀","哦","嗯","还有","能","会","想","跟","给","最","更","很","太","非常","比较","应该","可能","大概","也许","一下","没问题","再看看","the","and","for","with","this","that","from","have","you","your","what","why","how","was","are","not","but","can","will","just"]);
function topicTokens(text) {
	const t = String(text || "").toLowerCase();
	const set = new Set();
	for (const m of t.matchAll(/[a-z0-9]{3,}/g)) set.add(m[0]);
	const cjk = t.replace(CJK_RE, "");
	if (cjk.length >= 2) for (let i = 0; i < cjk.length - 1; i++) set.add(cjk.slice(i, i + 2));
	return [...set].filter((tok) => !STOP.has(tok));
}

/** 重叠率：交集 / 较小集大小（0..1），小集空 → 0 */
function overlap(a, b) {
	if (!a.length || !b.length) return 0;
	const bs = new Set(b);
	let hit = 0;
	for (const x of a) if (bs.has(x)) hit += 1;
	return hit / Math.min(a.length, b.length);
}

/** 高频词 top-n（段主题标签） */
function topTokens(pairs, n) {
	const freq = new Map();
	for (const p of pairs) {
		for (const tok of topicTokens(`${p.topic || ""} ${p.reply || ""}`)) {
			freq.set(tok, (freq.get(tok) || 0) + 1);
		}
	}
	return [...freq.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, n)
		.map(([tok]) => tok)
		.join(" ");
}

/**
 * QA 序列 → 话题分段（数据驱动规则，非预设模板）：
 * 切段条件（满足其一）：
 *  a) 时间间隔 > 30 分钟（ts 差 > 30*60*1000，ts 缺失不切）
 *  b) 连续 2 对与段内主题词重叠率 < 0.2（主题切换）
 * @param {Array<{topic, reply, ts}>} pairs
 * @returns {Array<{seq, topicLabel, qaPairs}>}
 */
function segmentPairs(pairs) {
	const segments = [];
	let cur = [];
	let missOverlapStreak = 0;
	for (const p of pairs) {
		const toks = topicTokens(`${p.topic || ""} ${p.reply || ""}`);
		if (cur.length === 0) {
			cur.push(p);
			missOverlapStreak = 0;
			continue;
		}
		// 时间间隔切段
		const lastTs = cur[cur.length - 1].ts || 0;
		const curTs = p.ts || 0;
		if (lastTs && curTs && curTs - lastTs > 30 * 60 * 1000) {
			segments.push(slicePair(cur));
			cur = [p];
			missOverlapStreak = 0;
			continue;
		}
		// 主题重叠切段
		const accToks = topicTokens(cur.map((q) => `${q.topic || ""} ${q.reply || ""}`).join(" "));
		const ov = overlap(toks, accToks);
		missOverlapStreak = ov < 0.2 ? missOverlapStreak + 1 : 0;
		if (missOverlapStreak >= 2) {
			segments.push(slicePair(cur));
			cur = [p];
			missOverlapStreak = 0;
		} else {
			cur.push(p);
		}
	}
	if (cur.length) segments.push(slicePair(cur));
	return segments;
}

function slicePair(cur) {
	return {
		qaPairs: cur.map((p) => ({
			producerSnippet: String(p.topic || "").slice(0, 200),
			reply: String(p.reply || "").slice(0, 200),
			label: p.label || "",
			ts: p.ts || 0,
			msgId: p.msgId || "",
		})),
		topicLabel: topTokens(cur, 3),
	};
}

/**
 * 构建会话链骨架：会话文件 → QA 序列（保持顺序）→ 话题分段。
 * intent/thinking 留空（待 LLM 抽象器填充）。
 * @param {string} sessionFile
 * @param {string} sessionId
 * @returns {{sessionId, qaCount, segmentCount, segments, badLines, abstracted:false}}
 */
function buildSessionChain(sessionFile, sessionId) {
	const { pairs, badLines } = extractQAPairs(sessionFile, sessionId, { includeUnobservable: true }); // 扩训练数据：链含 unobservable 用户表达
	const segments = segmentPairs(pairs);
	return {
		sessionId,
		qaCount: pairs.length,
		segmentCount: segments.length,
		segments,
		badLines,
		abstracted: false,
	};
}

/** 链是否已完整抽象（所有段 intent + thinking 非空） */
function isChainAbstracted(chain) {
	return (
		chain &&
		chain.abstracted === true &&
		Array.isArray(chain.segments) &&
		chain.segments.length > 0 &&
		chain.segments.every((s) => s.intent && s.thinking)
	);
}

/**
 * 遍历会话目录树（递归，含嵌套 run-N）生成链骨架到 chainsDir。
 * 已存在且完整抽象的文件跳过；骨架重生成时保留已抽象字段（增量：LLM 填充后再次运行不覆盖）。
 * @param {string} sessionsDir
 * @param {string} chainsDir
 * @returns {{total, generated, skipped, pending: Array<{sessionId, file, pendingSegments}>, badTotal}}
 */
function collectChainJobs(sessionsDir, chainsDir) {
	fs.mkdirSync(chainsDir, { recursive: true });
	const jobs = [];
	let generated = 0;
	let skipped = 0;
	let badTotal = 0;
	const files = [];
	const walk = (dir) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of entries) {
			const fp = path.join(dir, ent.name);
			if (ent.isFile() && ent.name.endsWith(".jsonl")) {
				files.push(fp);
			} else if (ent.isDirectory()) {
				walk(fp);
			}
		}
	};
	walk(sessionsDir);
	for (const fp of files) {
		const sessionId = fp;
		const outFile = path.join(chainsDir, chainFileName(sessionId));
		let existing = null;
		if (fs.existsSync(outFile)) {
			try {
				existing = JSON.parse(fs.readFileSync(outFile, "utf8"));
			} catch {
				existing = null;
			}
		}
		if (existing && isChainAbstracted(existing)) {
			skipped += 1;
			continue;
		}
		const chain = buildSessionChain(fp, sessionId);
		badTotal += chain.badLines;
		// 增量保留：骨架重生成时保留已有抽象字段（intent/thinking）
		if (existing && Array.isArray(existing.segments)) {
			const segMap = new Map(existing.segments.map((s, i) => [i, s]));
			chain.segments = chain.segments.map((s, i) => {
				const old = segMap.get(i);
				return {
					...s,
					intent: old && old.intent ? old.intent : null,
					thinking: old && old.thinking ? old.thinking : null,
				};
			});
			if (existing.abstracted) chain.abstracted = existing.abstracted;
		}
		fs.writeFileSync(outFile, JSON.stringify(chain, null, 2));
		generated += 1;
		if (chain.segments.length > 0) {
			jobs.push({
				sessionId,
				file: outFile,
				pendingSegments: chain.segments.filter((s) => !s.intent || !s.thinking).length,
			});
		}
	}
	return {
		total: files.length,
		generated,
		skipped,
		pending: jobs,
		pendingCount: jobs.length,
		badTotal,
	};
}

/**
 * 读会话链（chains/<safeId>.json），容错。
 * @param {string} sessionId
 * @param {string} chainsDir
 * @returns {object|null}
 */
function loadSessionChain(sessionId, chainsDir) {
	if (!sessionId || !chainsDir) return null;
	const f = path.join(chainsDir, chainFileName(sessionId));
	if (!fs.existsSync(f)) return null;
	try {
		return JSON.parse(fs.readFileSync(f, "utf8"));
	} catch {
		return null;
	}
}

/**
 * 会话链 → 紧凑摘要（predict 输入注入；优先 thinking，其次段标签+意图）。
 * @param {object|null} chain
 * @param {number} [maxSegments=3]
 * @param {number|null} [cutoffTs] v24 train-only：仅包含段内配对 ts < cutoffTs 的段（段内未来泄漏修复——
 *   验证组会话的链只含当前预测之前的段，不含段内未来回复）
 * @returns {string|null}
 */
function summarizeSessionChain(chain, maxSegments = 3, cutoffTs = null) {
	if (!chain || !Array.isArray(chain.segments) || chain.segments.length === 0) return null;
	const parts = [];
	for (const s of chain.segments.slice(0, maxSegments)) {
		if (cutoffTs != null && Array.isArray(s.qaPairs) && s.qaPairs.length > 0) {
			const segStart = s.qaPairs[0] && s.qaPairs[0].ts ? s.qaPairs[0].ts : null;
			if (segStart != null && segStart >= cutoffTs) continue; // 段内未来（含被预测配对）→ 跳过
		}
		const think = s.thinking ? `思维: ${String(s.thinking).slice(0, 120)}` : "";
		const intent = s.intent ? `意图: ${String(s.intent).slice(0, 80)}` : "";
		parts.push(`[${s.topicLabel || "?"}] ${intent} ${think}`.trim());
	}
	return parts.join(" | ");
}

module.exports = {
	chainFileName,
	topicTokens,
	segmentPairs,
	buildSessionChain,
	isChainAbstracted,
	collectChainJobs,
	loadSessionChain,
	summarizeSessionChain,
};
