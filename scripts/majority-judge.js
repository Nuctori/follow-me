// 提灯自适应 3-judge 多数决协议（测量可信度：2 judge → 分歧 → 第 3 judge 打破平局）
// 背景链：anchors-v2 双评 κ=0.24（20 样本 65% 一致，边界带 + 方向判定主观性残余）；
//          3-judge 验证（seed 42）：Fleiss κ=0.31 但多数决 20/20=100% 收敛——每样本有明确多数。
//          结论：κ 低是边界带分数精度（45-55 漂移）非方向分歧；多数决 verdict 稳定。
// 用法：
//   1. 抽样 κ 验证（复用 double-judge 抽样）：node scripts/majority-judge.js --sample [judge-input.jsonl] [n=20] [seed=42]
//   2. 分歧判定：node scripts/majority-judge.js --merge <judge-part1.jsonl> <judge-part2.jsonl> [--out need-third.jsonl]
//      → 输出 need-third.jsonl（跨档分歧样本）+ 统计（一致率/触发率/成本比）
//   3. 第 3 judge 只评 need-third.jsonl（锚点协议）→ judge-output-part3.jsonl
//   4. 多数决合并：node scripts/majority-judge.js --resolve --p1 <part1> --p2 <part2> [--p3 <part3>]
//      → 输出 majority-verdicts.jsonl（majorityVerdict + medianConsistency）+ 成本统计
const fs = require("fs");
const path = require("path");

/** verdict 字符串归一化（'partially' 与 'partially-aligned' 是同一档位——κ 计算必须归一化） */
const VERDICT_NORM = { partially: "partially-aligned", partial: "partially-aligned", under: "under-specified" };
function normVerdict(v) {
	if (!v) return v;
	if (typeof v !== "string") return v;
	const key = v.trim().toLowerCase();
	if (VERDICT_NORM[key]) return VERDICT_NORM[key];
	if (key.startsWith("under")) return "under-specified";
	return v.trim();
}

/**
 * 分歧判定（需第 3 judge 打破平局）：verdict 档位不同，或 consistency 分数差 >10（边界带样本）。
 * 缺 judge 行（undefined）视为分歧（需要第 3 判补）。
 * @param {object|null} j1 judge 1 行 {id, verdict, consistency}
 * @param {object|null} j2 judge 2 行
 */
function isDivergent(j1, j2) {
	if (!j1 || !j2) return true;
	const v1 = normVerdict(j1.verdict);
	const v2 = normVerdict(j2.verdict);
	if (v1 !== v2) return true;
	const c1 = Number(j1.consistency);
	const c2 = Number(j2.consistency);
	if (!Number.isFinite(c1) || !Number.isFinite(c2)) return true;
	return Math.abs(c1 - c2) > 10; // 边界带：分数差 >10 视为不可靠，需要第 3 判
}

/**
 * 多数决合并：verdict = 多数投票（≥2 一致即多数；三方全不同 → 用中位数 consistency 的机械映射档位）；
 * consistency = 三值中位数（抗离群，比均值稳）。votes = 参与投票的 judge 行数（2 或 3）。
 * @param {object|null} r1 judge 1 行
 * @param {object|null} r2 judge 2 行
 * @param {object|null} [r3] judge 3 行（分歧样本才有）
 */
function majorityResolve(r1, r2, r3) {
	const votes = [r1, r2, r3].filter(Boolean);
	if (votes.length === 0) return { majorityVerdict: null, medianConsistency: null, votes: 0 };
	const vCounts = {};
	for (const v of votes) {
		const nv = normVerdict(v.verdict);
		vCounts[nv] = (vCounts[nv] || 0) + 1;
	}
	let majority = null;
	let maxC = 0;
	for (const [v, c] of Object.entries(vCounts)) {
		if (c > maxC) {
			majority = v;
			maxC = c;
		}
	}
	// 三方全不同（maxC=1）：用中位数 consistency 的机械映射档位（verdict 硬化，与 anchors-v2 一致）
	if (maxC === 1) {
		const cons = votes
			.map((v) => Number(v.consistency))
			.filter(Number.isFinite)
			.sort((a, b) => a - b);
		const med = cons[Math.floor(cons.length / 2)];
		majority = med > 80 ? "consistent" : med >= 50 ? "partially-aligned" : "misaligned";
	}
	const cons = votes
		.map((v) => Number(v.consistency))
		.filter(Number.isFinite)
		.sort((a, b) => a - b);
	const median = cons[Math.floor(cons.length / 2)];
	return {
		majorityVerdict: majority,
		medianConsistency: Number.isFinite(median) ? Math.round(median * 10) / 10 : null,
		votes: votes.length,
	};
}

/**
 * 合并两份 judge 输出：标记分歧样本 → need-third 列表 + 统计。
 * @param {Array} j1List part1 行数组
 * @param {Array} j2List part2 行数组
 * @returns {{needThird: Array<{id}>, stats: {total, agree, divergent, triggerRate, costRatio}}}
 */
function mergeJudgeShards(j1List, j2List) {
	const byId1 = {};
	const byId2 = {};
	for (const r of j1List) if (r && r.id) byId1[r.id] = r;
	for (const r of j2List) if (r && r.id) byId2[r.id] = r;
	const ids = [...new Set([...Object.keys(byId1), ...Object.keys(byId2)])];
	const needThird = [];
	let agree = 0;
	for (const id of ids) {
		const d = isDivergent(byId1[id], byId2[id]);
		if (d) needThird.push({ id, j1: byId1[id] || null, j2: byId2[id] || null });
		else agree += 1;
	}
	const total = ids.length;
	const divergent = needThird.length;
	const triggerRate = total ? Math.round((divergent / total) * 1000) / 1000 : 0;
	// 成本比：全量 3-judge 为 ×3；自适应 = 2 + 触发率×1 → ×(2 + triggerRate)
	const costRatio = 2 + triggerRate;
	return { needThird, stats: { total, agree, divergent, triggerRate, costRatio: Math.round(costRatio * 1000) / 1000 } };
}

/**
 * 多数决最终合并：part1/part2 + 分歧样本的 part3 → 每行 majorityVerdict + medianConsistency。
 * @param {Array} j1List part1 行数组
 * @param {Array} j2List part2 行数组
 * @param {Array} j3List part3 行数组（分歧样本）
 * @returns {{rows: Array<{id, majorityVerdict, medianConsistency, votes, j1Verdict, j2Verdict, j3Verdict, j1Consistency, j2Consistency, j3Consistency}>, stats: {total, thirdJudged, triggerRate, costRatio, majorityAgreeRate}}}
 */
function resolveMajority(j1List, j2List, j3List = []) {
	const byId1 = {};
	const byId2 = {};
	const byId3 = {};
	for (const r of j1List) if (r && r.id) byId1[r.id] = r;
	for (const r of j2List) if (r && r.id) byId2[r.id] = r;
	for (const r of j3List) if (r && r.id) byId3[r.id] = r;
	const ids = [...new Set([...Object.keys(byId1), ...Object.keys(byId2), ...Object.keys(byId3)])];
	const rows = [];
	let thirdJudged = 0;
	for (const id of ids) {
		const r1 = byId1[id] || null;
		const r2 = byId2[id] || null;
		const r3 = byId3[id] || null;
		const hasThird = !!r3;
		if (hasThird) thirdJudged += 1;
		const res = majorityResolve(r1, r2, hasThird ? r3 : null);
		rows.push({
			id,
			majorityVerdict: res.majorityVerdict,
			medianConsistency: res.medianConsistency,
			votes: res.votes,
			j1Verdict: r1 ? normVerdict(r1.verdict) : null,
			j2Verdict: r2 ? normVerdict(r2.verdict) : null,
			j3Verdict: r3 ? normVerdict(r3.verdict) : null,
			j1Consistency: r1 ? r1.consistency : null,
			j2Consistency: r2 ? r2.consistency : null,
			j3Consistency: r3 ? r3.consistency : null,
		});
	}
	const total = ids.length;
	const triggerRate = total ? Math.round((thirdJudged / total) * 1000) / 1000 : 0;
	const costRatio = Math.round((2 + triggerRate) * 1000) / 1000;
	const majorityAgreeRate = rows.length
		? Math.round((rows.filter((r) => r.votes >= 2 && r.majorityVerdict).length / rows.length) * 1000) / 1000
		: 0;
	return {
		rows,
		stats: { total, thirdJudged, triggerRate, costRatio, majorityAgreeRate },
	};
}

/** 确定性抽样（与 double-judge 同源，mulberry32）——保证可复现 */
function sampleRows(rows, n, seed) {
	let s = seed >>> 0;
	const rnd = () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const pool = rows.slice();
	const out = [];
	for (let i = 0; i < Math.min(n, pool.length); i++) {
		out.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
	}
	return out;
}

/** Cohen's κ（verdict 归一化后）——抽样 κ 验证复用 */
function cohensKappa(r1, r2) {
	const n = r1.length;
	if (n === 0) return { kappa: NaN, pObs: 0, pExp: 0, n: 0 };
	const v1 = r1.map(normVerdict);
	const v2 = r2.map(normVerdict);
	const cats = [...new Set([...v1, ...v2])];
	const count = (arr) => {
		const m = {};
		arr.forEach((c) => {
			m[c] = (m[c] || 0) + 1;
		});
		return m;
	};
	const m1 = count(v1);
	const m2 = count(v2);
	let obs = 0;
	for (let i = 0; i < n; i++) if (v1[i] === v2[i]) obs++;
	const pObs = obs / n;
	let pExp = 0;
	for (const c of cats) pExp += (m1[c] / n) * (m2[c] / n);
	const k = (pObs - pExp) / (1 - pExp || 1e-9);
	return { kappa: k, pObs, pExp, n };
}

function readRows(f) {
	if (!fs.existsSync(f)) return [];
	return fs
		.readFileSync(f, "utf8")
		.split("\n")
		.filter((l) => l.trim())
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return null;
			}
		})
		.filter(Boolean);
}

function main() {
	const args = process.argv.slice(2);
	if (args[0] === "--sample") {
		const input = args[1] || path.join(__dirname, "..", "outputs", "judge-input.jsonl");
		const n = args[2] ? parseInt(args[2], 10) : 20;
		const seed = args[3] ? parseInt(args[3], 10) : 42;
		if (!fs.existsSync(input)) {
			console.error(`[majority-judge] 输入不存在: ${input}`);
			process.exit(1);
		}
		const rows = readRows(input);
		const sample = sampleRows(rows, n, seed);
		const dir = path.dirname(input);
		const out1 = path.join(dir, "majority-judge-1.jsonl");
		const out2 = path.join(dir, "majority-judge-2.jsonl");
		fs.writeFileSync(out1, sample.map((r) => JSON.stringify(r)).join("\n") + "\n");
		fs.writeFileSync(out2, sample.map((r) => JSON.stringify(r)).join("\n") + "\n");
		console.log(
			JSON.stringify(
				{
					sampled: sample.length,
					totalRows: rows.length,
					seed,
					judgeInput1: out1,
					judgeInput2: out2,
					next: "两次独立 judge（锚点协议）各评一份 → --merge 判定分歧 → --resolve 多数决合并",
				},
				null,
				2,
			),
		);
		return;
	}
	if (args[0] === "--merge") {
		const p1 = args[1];
		const p2 = args[2];
		if (!p1 || !p2) {
			console.error("[majority-judge] --merge 需要 <part1.jsonl> <part2.jsonl>");
			process.exit(1);
		}
		const { needThird, stats } = mergeJudgeShards(readRows(p1), readRows(p2));
		const outIdx = args.indexOf("--out");
		const outFile = outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : path.join(path.dirname(p1), "need-third.jsonl");
		fs.writeFileSync(outFile, needThird.map((r) => JSON.stringify({ id: r.id })).join("\n") + "\n");
		console.log(JSON.stringify({ ...stats, needThirdFile: outFile, needThirdIds: needThird.map((r) => r.id) }, null, 2));
		return;
	}
	if (args[0] === "--resolve") {
		const p1i = args.indexOf("--p1");
		const p2i = args.indexOf("--p2");
		const p3i = args.indexOf("--p3");
		if (p1i < 0 || p2i < 0 || !args[p1i + 1] || !args[p2i + 1]) {
			console.error("[majority-judge] --resolve 需要 --p1 <part1> --p2 <part2> [--p3 <part3>]");
			process.exit(1);
		}
		const p3 = p3i >= 0 && args[p3i + 1] ? args[p3i + 1] : null;
		const { rows, stats } = resolveMajority(readRows(args[p1i + 1]), readRows(args[p2i + 1]), p3 ? readRows(p3) : []);
		const outIdx = args.indexOf("--out");
		const outFile = outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : path.join(path.dirname(args[p1i + 1]), "majority-verdicts.jsonl");
		fs.writeFileSync(outFile, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
		console.log(JSON.stringify({ ...stats, majorityFile: outFile }, null, 2));
		return;
	}
	console.error(
		[
			"用法:",
			"  node scripts/majority-judge.js --sample [judge-input.jsonl] [n=20] [seed=42]   # 抽样双评",
			"  node scripts/majority-judge.js --merge <part1.jsonl> <part2.jsonl> [--out need-third.jsonl]  # 分歧判定",
			"  node scripts/majority-judge.js --resolve --p1 <part1> --p2 <part2> [--p3 <part3>] [--out majority-verdicts.jsonl]  # 多数决合并",
		].join("\n"),
	);
	process.exit(1);
}

if (require.main === module) {
	main();
}

module.exports = { normVerdict, isDivergent, majorityResolve, mergeJudgeShards, resolveMajority, sampleRows, cohensKappa, readRows };
