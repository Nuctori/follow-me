const fs = require("fs");
const rd = (f) =>
	fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
const norm = (x) => ({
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
});
const a1 = rd("outputs/judge-output-v24m-part1a.jsonl");
const b1 = rd("outputs/judge-output-v24m-part1b.jsonl");
const a2 = rd("outputs/judge-output-v24m-part2a.jsonl");
const b2 = rd("outputs/judge-output-v24m-part2b.jsonl");
const t3 = rd("outputs/judge-output-v24m-third.jsonl");
const all = [
	...a1.map(norm),
	...b1.map(norm),
	...a2.map(norm),
	...b2.map(norm),
];
const third = {};
t3.forEach((x) => {
	third[x.id] = x;
});
const byId = {};
all.forEach((x) => {
	(byId[x.id] = byId[x.id] || []).push(x);
});
const final = [];
Object.keys(byId).forEach((id) => {
	const js = byId[id];
	const t = third[id];
	if (js.length < 2) {
		final.push({ id, consistency: js[0].consistency, verdict: js[0].verdict });
		return;
	}
	const votes = {};
	js.forEach((j) => {
		votes[j.verdict] = (votes[j.verdict] || 0) + 1;
	});
	if (t) votes[t.verdict] = (votes[t.verdict] || 0) + 1;
	const sorted = Object.entries(votes).sort((a, b) => b[1] - a[1]);
	const verdict = sorted[0][0];
	const cs = [...js.map((j) => j.consistency), t ? t.consistency : null]
		.filter((v) => v != null)
		.sort((a, b) => a - b);
	final.push({ id, consistency: cs[0], verdict });
});
const cons = final.map((x) => x.consistency).filter((v) => !isNaN(v));
const mean = cons.reduce((a, b) => a + b, 0) / cons.length;
const dist = {};
final.forEach((x) => {
	dist[x.verdict] = (dist[x.verdict] || 0) + 1;
});
const mis = final.filter((x) => x.verdict === "misaligned").length;
console.log(
	"3-judge 多数决（第3评 15 分歧）: n=" +
		final.length +
		" mean=" +
		Math.round(mean * 10) / 10 +
		" mis=" +
		Math.round((mis / final.length) * 1000) / 10 +
		"%",
);
console.log("verdict:", JSON.stringify(dist));
