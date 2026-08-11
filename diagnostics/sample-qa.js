// 提灯 v0.1 — 场景/认知角度诊断采样器（§8.5 角度池：场景/认知）
// 只读会话数据，产出 diagnostics/samples-{adv,guid}.json。
// 用法: node diagnostics/sample-qa.js [sessionsDir]
// 说明:
//  - QA 配对与回测口径完全一致（labelUserReply 导入自 src/extractor，配对逻辑逐行复刻）
//  - 与 extractor 的唯一差别：保留完整 topic 文本 + 会话上下文元数据（阶段/长度/领域/代码标记），供人工分析
//  - 采样：按 ts 时间序 → seeded shuffle → 每桶取 10，跨会话/跨时间代表性
const fs = require("fs");
const path = require("path");
const { labelUserReply } = require("../src/extractor");

const SESSIONS_DIR = process.argv[2] || "C:/Users/Nuctori/.pi/agent/sessions";
const OUT_DIR = __dirname;
const SEED = 20250811;
const N_PER_BUCKET = 10;

// ---- 确定性 shuffle（mulberry32） ----
function mulberry32(a) {
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
function shuffle(arr, seed) {
	const r = mulberry32(seed);
	const a = arr.slice();
	for (let i = a.length - 1; i > 0; i--) {
		const j = Math.floor(r() * (i + 1));
		[a[i], a[j]] = [a[j], a[i]];
	}
	return a;
}

// ---- 读会话：事件行 → 内部消息对象（与 extractor.js 相同格式适配） ----
function toMessage(obj) {
	if (obj.type === "message" && obj.message && typeof obj.message === "object")
		return obj.message;
	return obj;
}
function textOf(ev) {
	let t = ev.content || ev.text || "";
	if (Array.isArray(t))
		t = t
			.filter((c) => c && typeof c === "object" && c.type === "text" && typeof c.text === "string")
			.map((c) => c.text)
			.join(" ");
	return typeof t === "string" ? t : "";
}
function tsOf(obj, ev) {
	return typeof ev.timestamp === "number" ? ev.timestamp : obj.timestamp ? Date.parse(obj.timestamp) : 0 || 0;
}

// ---- 全量上下文走查：与 extractor.extractQAPairs 配对逻辑一致，另收集元数据 ----
function walkSession(sessionFile, sessionId) {
	const lines = fs.readFileSync(sessionFile, "utf8").split("\n");
	const pairs = [];
	let pending = null; // {text, ts, topic}
	let userTurns = 0;
	let cwd = "";
	for (const line of lines) {
		const s = line.trim();
		if (!s) continue;
		let obj;
		try {
			obj = JSON.parse(s);
		} catch {
			continue; // 坏行跳过（FR-17）
		}
		if (obj.type === "session" && obj.cwd) cwd = obj.cwd;
		const ev = toMessage(obj);
		const role = ev.role || (obj.type === "user" ? "user" : "assistant");
		if (role === "user" || obj.type === "user") {
			userTurns += 1;
			if (pending) {
				const text = textOf(ev);
				const label = labelUserReply(text);
				if (label !== "unobservable") {
					pairs.push({
						topic: pending.text,
						reply: text,
						label,
						ts: tsOf(obj, ev) || pending.ts || 0,
						sessionId,
						sessionFile,
						cwd,
						userTurnIndex: userTurns,
					});
				}
				pending = null;
			}
		} else if (role === "assistant" && textOf(ev).trim()) {
			pending = { text: textOf(ev), ts: tsOf(obj, ev), topic: ev.topic };
		}
	}
	return { pairs, userTurns };
}

// ---- 主会话层扫描（与 backtest.collectQAPairs 相同的目录形态） ----
function collect(sessionsDir) {
	const all = [];
	const root = fs.readdirSync(sessionsDir);
	for (const d of root) {
		const p = path.join(sessionsDir, d);
		let st;
		try {
			st = fs.statSync(p);
		} catch {
			continue;
		}
		const files = [];
		if (st.isFile() && d.endsWith(".jsonl")) files.push(p);
		else if (st.isDirectory()) {
			let sub;
			try {
				sub = fs.readdirSync(p);
			} catch {
				continue;
			}
			for (const f of sub)
				if (f.endsWith(".jsonl")) files.push(path.join(p, f));
		}
		for (const fp of files) {
			const { pairs } = walkSession(fp, fp);
			all.push(...pairs);
		}
	}
	return all;
}

// ---- 聚合统计（人工分析证据） ----
function summarize(pairs) {
	const byLabel = {};
	const byDomain = {};
	const byTurnBucket = { early: { adv: 0, guid: 0, accept: 0 }, late: { adv: 0, guid: 0, accept: 0 } };
	const lenAcc = { adv: [], guid: [], accept: [] };
	const replyLenAcc = { adv: [], guid: [], accept: [] };
	const codeAcc = { adv: 0, guid: 0, accept: 0 };
	const codeN = { adv: 0, guid: 0, accept: 0 };
	for (const p of pairs) {
		byLabel[p.label] = (byLabel[p.label] || 0) + 1;
		const domain = p.cwd ? path.basename(p.cwd) : p.sessionFile.split(path.sep).slice(-2)[0];
		if (p.label === "reject" || p.label === "minor-change" || p.label === "major-change") {
			byDomain[domain] = byDomain[domain] || { adv: 0, guid: 0, accept: 0 };
			byDomain[domain].adv += 1;
		} else if (p.label === "missing-info") {
			byDomain[domain] = byDomain[domain] || { adv: 0, guid: 0, accept: 0 };
			byDomain[domain].guid += 1;
		} else {
			byDomain[domain] = byDomain[domain] || { adv: 0, guid: 0, accept: 0 };
			byDomain[domain].accept += 1;
		}
		const bucket = p.label === "accept" ? "accept" : p.label === "missing-info" ? "guid" : "adv";
		const half = p.userTurnIndex / 2; // 粗略二分（无总数时的近似；正式统计用会话内相对位置）
		// 用会话内相对位置：需要 totalUserTurns —— 由 walkSession 返回后补充
	}
	return { byLabel, byDomain };
}

// ---- 主流程 ----
const pairs = collect(SESSIONS_DIR);
if (pairs.length === 0) {
	console.error("no pairs");
	process.exit(1);
}

// 跨会话去重：同一事件（ts+topic 头+reply 头相同）在 resume/fork 会话中重复出现，只留一条
const pairKey = (p) => `${p.ts}|${p.topic.slice(0, 60)}|${p.reply.slice(0, 60)}`;
const seenPairs = new Set();
const uniquePairs = pairs.filter((p) => {
	const k = pairKey(p);
	if (seenPairs.has(k)) return false;
	seenPairs.add(k);
	return true;
});

// 会话总轮数补充（相对阶段）：按 sessionFile 聚合
const totalTurns = {};
for (const p of uniquePairs) {
	if (!totalTurns[p.sessionFile]) totalTurns[p.sessionFile] = 0;
	if (p.userTurnIndex > totalTurns[p.sessionFile]) totalTurns[p.sessionFile] = p.userTurnIndex;
}
// 精确总数：走查时未保存 totalTurns，改为每会话二次统计（只读，快）
for (const sf of Object.keys(totalTurns)) {
	let n = 0;
	try {
		const lines = fs.readFileSync(sf, "utf8").split("\n");
		for (const line of lines) {
			const s = line.trim();
			if (!s) continue;
			let obj;
			try {
				obj = JSON.parse(s);
			} catch {
				continue;
			}
			const ev = toMessage(obj);
			if ((ev.role || (obj.type === "user" ? "user" : "assistant")) === "user" || obj.type === "user") n += 1;
		}
	} catch {}
	totalTurns[sf] = n;
}

const advBucket = uniquePairs.filter((p) => p.label !== "accept" && p.label !== "missing-info");
const guidBucket = uniquePairs.filter((p) => p.label === "missing-info");

// 抽样元数据增强
function decorate(p, idx, tag) {
	const topicHasCode = /[{}[\]()=]|=>|\.\w{1,5}$|function\b|const\b|import\b|return\b|```/.test(p.topic);
	return {
		id: `${tag}-${String(idx + 1).padStart(2, "0")}`,
		sessionFile: path.relative(SESSIONS_DIR, p.sessionFile).replace(/\\/g, "/"),
		domain: p.cwd ? path.basename(p.cwd) : path.basename(path.dirname(p.sessionFile)),
		cwd: p.cwd || "",
		label: p.label,
		ts: p.ts,
		userTurnIndex: p.userTurnIndex,
		sessionUserTurns: totalTurns[p.sessionFile] || p.userTurnIndex,
		stage: totalTurns[p.sessionFile] ? +(p.userTurnIndex / totalTurns[p.sessionFile]).toFixed(2) : null,
		topicLen: p.topic.length,
		replyLen: p.reply.length,
		topicHasCode,
		topic: p.topic,
		reply: p.reply,
	};
}

const advSamples = shuffle(advBucket, SEED)
	.slice(0, N_PER_BUCKET)
	.map((p, i) => decorate(p, i, "adv"));
const guidSamples = shuffle(guidBucket, SEED + 1)
	.slice(0, N_PER_BUCKET)
	.map((p, i) => decorate(p, i, "guid"));

// 去重检查（同一会话重复样本 ≥3 则提示）
function dupReport(samples) {
	const c = {};
	for (const s of samples) c[s.sessionFile] = (c[s.sessionFile] || 0) + 1;
	return Object.entries(c).filter(([, n]) => n >= 3);
}
for (const [tag, samples] of [["adv", advSamples], ["guid", guidSamples]]) {
	const dups = dupReport(samples);
	if (dups.length)
		console.error(`[warn] ${tag}: 会话重复样本 ${JSON.stringify(dups)}（人工检查代表性）`);
	fs.writeFileSync(
		path.join(OUT_DIR, `samples-${tag}.json`),
		JSON.stringify(samples, null, 2),
	);
}

// 全局聚合（scene-check.md 证据）
const byLabel = {};
for (const p of pairs) byLabel[p.label] = (byLabel[p.label] || 0) + 1;
const agg = {
	total: pairs.length,
	totalUnique: uniquePairs.length,
	duplicatePairs: pairs.length - uniquePairs.length,
	byLabel,
	advN: advBucket.length,
	guidN: guidBucket.length,
	sessionCount: Object.keys(totalTurns).length,
	sessionsDir: SESSIONS_DIR,
	seed: SEED,
};
console.log(JSON.stringify(agg));
console.log(`[ok] samples-adv.json (${advSamples.length}), samples-guid.json (${guidSamples.length}), samples-aggregate.json`);
