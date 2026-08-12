const fs = require("fs");
const rd = (f) =>
	fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const a1 = rd("outputs/judge-output-v24m-part1a.jsonl");
const b1 = rd("outputs/judge-output-v24m-part1b.jsonl");
const a2 = rd("outputs/judge-output-v24m-part2a.jsonl");
const b2 = rd("outputs/judge-output-v24m-part2b.jsonl");

// 归一化：每条取 {id, consistency, verdict}
const norm = (arr) =>
	arr.map((x) => ({
		id: x.id,
		consistency:
			x.consistency ??
			(x.matchScore != null
				? Math.round(
						(0.5 * x.matchScore +
							(x.followupScore ? 0.3 * x.followupScore : 0) +
							0.2 * (x.answerExpectationScore ?? 0)) *
							10,
					) / 10
				: NaN),
		verdict:
			x.verdict ??
			(x.matchScore > 80
				? "consistent"
				: x.matchScore >= 50
					? "partially-aligned"
					: "misaligned"),
	}));
const all = [...norm(a1), ...norm(b1), ...norm(a2), ...norm(b2)];
const byId = {};
all.forEach((x) => {
	(byId[x.id] = byId[x.id] || []).push(x);
});
const ids = Object.keys(byId);
let agree = 0,
	disagree = 0;
const final = [];
ids.forEach((id) => {
	const js = byId[id];
	if (js.length < 2) {
		final.push({ id, consistency: js[0].consistency, verdict: js[0].verdict });
		return;
	}
	const [j1, j2] = js;
	const same = j1.verdict === j2.verdict;
	if (same) agree++;
	else disagree++;
	// 多数决：一致取之；分歧保守化（misaligned 优先，其次 partial）
	let verdict = j1.verdict;
	if (!same) {
		if (j1.verdict === "misaligned" || j2.verdict === "misaligned")
			verdict = "misaligned";
		else if (j1.verdict === "consistent" || j2.verdict === "consistent")
			verdict = "partially-aligned";
		else verdict = j1.verdict;
	}
	// consistency 取保守值（低者）
	final.push({
		id,
		consistency: Math.min(j1.consistency, j2.consistency),
		verdict,
	});
});
const cons = final.map((x) => x.consistency).filter((v) => !isNaN(v));
const mean = cons.reduce((a, b) => a + b, 0) / cons.length;
const dist = {};
final.forEach((x) => {
	dist[x.verdict] = (dist[x.verdict] || 0) + 1;
});
const mis = final.filter((x) => x.verdict === "misaligned").length;
console.log(
	"2-judge 一致:",
	agree,
	"| 分歧:",
	disagree,
	"| 总样本:",
	ids.length,
);
console.log(
	"多数决指标: n=" +
		final.length +
		" mean=" +
		Math.round(mean * 10) / 10 +
		" mis=" +
		Math.round((mis / final.length) * 1000) / 10 +
		"%",
);
console.log("verdict:", JSON.stringify(dist));
const diffs = ids.filter(
	(id) => byId[id].length === 2 && byId[id][0].verdict !== byId[id][1].verdict,
);
console.log(
	"分歧样本(" + diffs.length + "):",
	diffs
		.slice(0, 10)
		.map(
			(id) =>
				id + "(J1:" + byId[id][0].verdict + "," + byId[id][1].verdict + ")",
		)
		.join(" "),
);
