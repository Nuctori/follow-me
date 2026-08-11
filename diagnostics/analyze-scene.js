// 提灯 v0.1 — 场景/认知角度聚合统计（只读，供 scene-check.md 证据引用）
// 用法: node diagnostics/analyze-scene.js [sessionsDir]
const fs = require("fs");
const path = require("path");
const { labelUserReply } = require("../src/extractor");

const SESSIONS_DIR = process.argv[2] || "C:/Users/Nuctori/.pi/agent/sessions";

function toMessage(obj) {
	return obj.type === "message" && obj.message && typeof obj.message === "object" ? obj.message : obj;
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

const pairs = [];
const sessionUserTurns = {};
function walk(fp) {
	const lines = fs.readFileSync(fp, "utf8").split("\n");
	let pending = null;
	let userTurns = 0;
	let cwd = "";
	let totalUser = 0;
	for (const line of lines) {
		const s = line.trim();
		if (!s) continue;
		let obj;
		try {
			obj = JSON.parse(s);
		} catch {
			continue;
		}
		if (obj.type === "session" && obj.cwd) cwd = obj.cwd;
		const ev = toMessage(obj);
		const role = ev.role || (obj.type === "user" ? "user" : "assistant");
		if (role === "user" || obj.type === "user") {
			userTurns += 1;
			if (pending) {
				const text = textOf(ev);
				const label = labelUserReply(text);
				if (label !== "unobservable")
					pairs.push({
						topic: pending.text,
						reply: text,
						label,
						ts: tsOf(obj, ev) || pending.ts || 0,
						sessionFile: fp,
						cwd,
						userTurnIndex: userTurns,
					});
				pending = null;
			}
		} else if (role === "assistant" && textOf(ev).trim()) {
			pending = { text: textOf(ev), ts: tsOf(obj, ev), topic: ev.topic };
		}
	}
	totalUser = userTurns;
	return totalUser;
}

const root = fs.readdirSync(SESSIONS_DIR);
for (const d of root) {
	const p = path.join(SESSIONS_DIR, d);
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
		for (const f of sub) if (f.endsWith(".jsonl")) files.push(path.join(p, f));
	}
	for (const fp of files) sessionUserTurns[fp] = walk(fp);
}

const bucket = (l) => (l === "accept" ? "accept" : l === "missing-info" ? "guid" : "adv");
const codeRe = /[{}[\]()=]|=>|\.\w{1,5}$|function\b|const\b|import\b|return\b|```/;

// ---- 1. 去重：同一 (ts, topic, reply) 跨会话重复 ----
const seen = new Map();
let dupCount = 0;
for (const p of pairs) {
	const k = `${p.ts}|${p.topic.slice(0, 60)}|${p.reply.slice(0, 60)}`;
	if (seen.has(k)) {
		dupCount += 1;
		p.dup = true;
	} else seen.set(k, p);
}

// ---- 2. 污染标记：子代理任务注入 / 结对审计自动消息 ----
const FORK_RE = /(Task:\s*(You are a delegated subagent|\[Read from)|## Acceptance Contract|acceptance-report|结对审计|审计未通过|Background task completed|subagent-notify)/;
let forkInAdv = 0,
	forkInGuid = 0,
	forkInAccept = 0;
for (const p of pairs) {
	if (FORK_RE.test(p.reply)) {
		if (bucket(p.label) === "adv") forkInAdv += 1;
		else if (bucket(p.label) === "guid") forkInGuid += 1;
		else forkInAccept += 1;
	}
}

// ---- 3. 分桶统计：长度 / 代码率 / 阶段 / 回复长度 ----
const stats = { adv: [], guid: [], accept: [] };
for (const p of pairs) {
	if (p.dup) continue;
	const b = bucket(p.label);
	const stage = sessionUserTurns[p.sessionFile]
		? p.userTurnIndex / sessionUserTurns[p.sessionFile]
		: 0.5;
	stats[b].push({
		topicLen: p.topic.length,
		replyLen: p.reply.length,
		code: codeRe.test(p.topic) ? 1 : 0,
		stage,
	});
}
function agg(arr) {
	const n = arr.length;
	const mean = (f) => arr.reduce((s, x) => s + f(x), 0) / n;
	return {
		n,
		meanTopicLen: Math.round(mean((x) => x.topicLen)),
		meanReplyLen: Math.round(mean((x) => x.replyLen)),
		codeRate: Math.round(mean((x) => x.code) * 1000) / 1000,
		stageEarly: Math.round(arr.filter((x) => x.stage < 0.33).length / n * 1000) / 1000,
		stageMid: Math.round(arr.filter((x) => x.stage >= 0.33 && x.stage < 0.67).length / n * 1000) / 1000,
		stageLate: Math.round(arr.filter((x) => x.stage >= 0.67).length / n * 1000) / 1000,
	};
}

// ---- 4. 领域集中度 ----
const byDomain = {};
for (const p of pairs) {
	if (p.dup) continue;
	const dom = p.cwd ? path.basename(p.cwd) : path.basename(path.dirname(p.sessionFile));
	byDomain[dom] = byDomain[dom] || { adv: 0, guid: 0, accept: 0, total: 0 };
	byDomain[dom][bucket(p.label)] += 1;
	byDomain[dom].total += 1;
}

// ---- 5. 会话内对抗密度（用户一贯在何时对抗）----
const bySession = {};
for (const p of pairs) {
	if (p.dup) continue;
	bySession[p.sessionFile] = bySession[p.sessionFile] || { adv: 0, guid: 0, accept: 0, n: 0, firstAdv: null, lastAdv: null };
	const b = bySession[p.sessionFile];
	b[bucket(p.label)] += 1;
	b.n += 1;
	if (bucket(p.label) === "adv") {
		b.firstAdv = b.firstAdv === null ? p.userTurnIndex : Math.min(b.firstAdv, p.userTurnIndex);
		b.lastAdv = b.lastAdv === null ? p.userTurnIndex : Math.max(b.lastAdv, p.userTurnIndex);
	}
}
const sessWithAdv = Object.values(bySession).filter((s) => s.adv > 0);
const advHeavySessions = sessWithAdv.filter((s) => s.adv / s.n >= 0.3);

// ---- 6. 追问是否跟在"产出以问句结尾"之后 ----
const qEndTopic = { adv: 0, guid: 0, accept: 0 };
const qEndN = { adv: 0, guid: 0, accept: 0 };
for (const p of pairs) {
	if (p.dup) continue;
	const b = bucket(p.label);
	qEndN[b] += 1;
	if (/[？?]\s*$/.test(p.topic.trim())) qEndTopic[b] += 1;
}

const out = {
	totalRaw: pairs.length,
	totalDedup: pairs.length - dupCount,
	duplicatePairs: dupCount,
	labelDist: {},
	forkContamination: { adv: forkInAdv, guid: forkInGuid, accept: forkInAccept },
	bucketStats: {
		adv: agg(stats.adv),
		guid: agg(stats.guid),
		accept: agg(stats.accept),
	},
	domainTop: Object.entries(byDomain)
		.sort((a, b) => b[1].total - a[1].total)
		.slice(0, 6),
	sessionsWithAdv: sessWithAdv.length,
	sessionsWithAdvRateGe30pct: advHeavySessions.length,
	topicEndsWithQuestion: qEndTopic,
	topicEndsWithQuestionN: qEndN,
};
for (const p of pairs) out.labelDist[p.label] = (out.labelDist[p.label] || 0) + 1;
console.log(JSON.stringify(out, null, 2));
