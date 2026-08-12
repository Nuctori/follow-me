// 提灯双评协议（judge 协议稳定化，锚点校准的配套）
// 用法：
//   1. 抽样:      node scripts/double-judge.js [judge-input.jsonl] [n=20] [seed=42]
//      → 生成 double-judge-1.jsonl / double-judge-2.jsonl（同一份样本，两次独立 judge）
//   2. 两次独立 judge 按 docs/judge-template.md 协议评判（不同 subagent，各评一份）
//      → 各自输出 {id, verdict, consistency} 合并为 double-judge-verdicts.json
//   3. 算 κ:      node scripts/double-judge.js --kappa double-judge-verdicts.json
//      → Cohen's κ（verdict 类别一致率）；κ<0.6 输出"测量系统失效"警告
const fs = require("fs");
const path = require("path");

/** Cohen's κ：verdict 类别标注一致率（去机遇一致率） */
function cohensKappa(r1, r2) {
	const n = r1.length;
	if (n === 0) return { kappa: NaN, pObs: 0, pExp: 0, n: 0 };
	const cats = [...new Set([...r1, ...r2])];
	const count = (arr) => {
		const m = {};
		arr.forEach((c) => {
			m[c] = (m[c] || 0) + 1;
		});
		return m;
	};
	const m1 = count(r1);
	const m2 = count(r2);
	let obs = 0;
	for (let i = 0; i < n; i++) if (r1[i] === r2[i]) obs++;
	const pObs = obs / n;
	let pExp = 0;
	for (const c of cats) pExp += (m1[c] / n) * (m2[c] / n);
	const k = (pObs - pExp) / (1 - pExp || 1e-9);
	return { kappa: k, pObs, pExp, n };
}

/** 确定性抽样（mulberry32）——保证可复现 */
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

function main() {
	const input = process.argv[2] || path.join(__dirname, "..", "outputs", "judge-input.jsonl");
	const n = process.argv[3] ? parseInt(process.argv[3], 10) : 20;
	const seed = process.argv[4] ? parseInt(process.argv[4], 10) : 42;
	if (!fs.existsSync(input)) {
		console.error(`[double-judge] 输入不存在: ${input}`);
		process.exit(1);
	}
	const rows = fs.readFileSync(input, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
	const sample = sampleRows(rows, n, seed);
	const dir = path.dirname(input);
	const out1 = path.join(dir, "double-judge-1.jsonl");
	const out2 = path.join(dir, "double-judge-2.jsonl");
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
				next:
					"两次独立 judge（锚点协议，见 docs/judge-template.md）各评一份，输出 {id, verdict, consistency} 合并为 double-judge-verdicts.json，然后运行: node scripts/double-judge.js --kappa double-judge-verdicts.json",
			},
			null,
			2,
		),
	);
}

if (require.main === module) {
	if (process.argv[2] === "--kappa") {
		const f = process.argv[3];
		if (!f || !fs.existsSync(f)) {
			console.error("[double-judge] --kappa 需要 verdicts 文件（含 verdicts1/verdicts2 数组）");
			process.exit(1);
		}
		const v = JSON.parse(fs.readFileSync(f, "utf8"));
		const { kappa, pObs, pExp, n } = cohensKappa(v.verdicts1, v.verdicts2);
		const verdict = n === 0 ? "无样本" : kappa < 0.6 ? "测量系统失效警告：κ<0.6，judge 宽松度不可靠" : "测量系统稳定：κ≥0.6";
		console.log(
			JSON.stringify(
				{ kappa: Math.round(kappa * 100) / 100, pObs: Math.round(pObs * 100) / 100, pExp: Math.round(pExp * 100) / 100, n, verdict },
				null,
				2,
			),
		);
	} else {
		main();
	}
}

module.exports = { cohensKappa, sampleRows };
