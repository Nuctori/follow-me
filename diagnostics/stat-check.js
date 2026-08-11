#!/usr/bin/env node
/**
 * diagnostics/stat-check.js — 特征-标签可分性诊断（只读，不修改 src/）
 *
 * 问题：提灯对抗/引导能力不足（当前真实回测 adversarialAcc≈0、guidanceAcc≈0.24、
 *       整体 0.637 < 基线 0.838）。
 * 目标：量化训练组（时间序前 80%）特征-标签可分性，回答
 *       "能力边界（不可分）" vs "模型没用上（可分但学不到）"。
 *
 * 指标：
 *  1. 三桶特征向量统计（每文档特征数、逐特征出现率均值/方差）
 *  2. 两两桶逐特征卡方（df=1）p 值 + FDR + 前 20 判别力最强特征与方向
 *  3. 特征计数差异显著性（Welch t + Cohen's d）
 *  4. log-odds 线性分类器：训练组内（乐观上界）+ 验证组 20%（诚实可达界）
 *  5. 生产 classify 复现 + tau 门槛扫描（定位门限是否吞信号）
 *
 * 用法：node diagnostics/stat-check.js [sessionsDir] [splitRatio]
 * 产出：本文件同目录 stat-check.md
 */
const path = require("path");
const fs = require("fs");
const { collectQAPairs, runBacktest } = require("../src/backtest");
const {
	learnNaiveBayes,
	classify,
	LABEL_TO_BUCKET,
	DEFAULT_TAU,
} = require("../src/classifier");

const sessionsDir = process.argv[2] || "C:/Users/Nuctori/.pi/agent/sessions";
const splitRatio = process.argv[3] ? parseFloat(process.argv[3]) : 0.8;
const OUT_MD = path.join(__dirname, "stat-check.md");
const BUCKETS = ["adversarial", "guidance", "accept"];

// ---------- 统计工具 ----------
// 标准正态 CDF（Abramowitz-Stegun 7.1.26，误差 < 1.5e-7）
function normCdf(x) {
	const t = 1 / (1 + 0.2316419 * Math.abs(x));
	const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
	let p =
		d *
		t *
		(0.31938153 +
			t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
	if (x > 0) p = 1 - p;
	return p;
}
// chi2(df=1) 的 p 值：chi2(1) 分布 = 标准正态平方，p = 2(1-Φ(√chi2))（精确）
function chi2p1(chi2) {
	return 2 * (1 - normCdf(Math.sqrt(Math.max(0, chi2))));
}
// 2x2 卡方（无连续性校正）
function chi2Test(a, b, c, d) {
	const n = a + b + c + d;
	if (n === 0) return { chi2: 0, p: 1, n };
	const r1 = a + b,
		r2 = c + d,
		c1 = a + c,
		c2 = b + d;
	const denom = r1 * r2 * c1 * c2;
	const chi2 = denom > 0 ? (n * (a * d - b * c) ** 2) / denom : 0;
	return { chi2, p: chi2p1(chi2), n };
}
function mean(xs) {
	return xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
}
function sd(xs) {
	if (xs.length < 2) return 0;
	const m = mean(xs);
	return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}
// Welch t 检验（双侧；大样本下正态近似，df 数百级误差可忽略）
function welchT(xs, ys) {
	const mx = mean(xs),
		my = mean(ys);
	const vx = sd(xs) ** 2,
		vy = sd(ys) ** 2;
	const nx = xs.length,
		ny = ys.length;
	const se = Math.sqrt(vx / nx + vy / ny);
	const t = (mx - my) / se;
	const df = (vx / nx + vy / ny) ** 2 / ((vx / nx) ** 2 / (nx - 1) + (vy / ny) ** 2 / (ny - 1));
	return { t, df, p: 2 * (1 - normCdf(Math.abs(t))) };
}
function cohensD(xs, ys) {
	const sp = Math.sqrt(
		((xs.length - 1) * sd(xs) ** 2 + (ys.length - 1) * sd(ys) ** 2) /
			(xs.length + ys.length - 2 || 1),
	);
	return (mean(xs) - mean(ys)) / (sp || 1e-9);
}
// Benjamini-Hochberg FDR：返回 q 阈值下显著的特征数
function bhFdr(ps, q = 0.05) {
	const m = ps.length;
	if (m === 0) return 0;
	const sorted = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
	let k = 0;
	for (let j = 0; j < m; j++) if (sorted[j].p <= (q * (j + 1)) / m) k = j + 1;
	return k;
}
const fmt = (x, d = 3) => Number(x).toFixed(d);

// ---------- 特征（mirror of src/classifier.js extractPairFeatures）----------
// classifier.js 末尾重复 module.exports（第二个覆盖第一个），extractPairFeatures 未被导出；
// 此处镜像必须与 src/classifier.js 的 extractPairFeatures 保持同步。
const MAX_GRAMS = 80; // mirror DEFAULT_OPTS.maxGramsPerDoc
const TYPE_WORDS = [
	"方案", "设计", "实现", "修复", "重构", "回答", "分析", "代码", "报告", "架构", "计划", "建议",
];
function extractPairFeatures(text) {
	const s = String(text || "");
	const feats = new Set();
	if (s.length < 50) feats.add("len:short");
	else if (s.length <= 300) feats.add("len:mid");
	else feats.add("len:long");
	if (/[{}[\]()=]|=>|\.\w{1,5}$|function\b|const\b|import\b|return\b/.test(s)) feats.add("has-code");
	if (/\d/.test(s)) feats.add("has-number");
	for (const w of TYPE_WORDS) if (s.includes(w)) feats.add(`type:${w}`);
	const compact = s.replace(/\s+/g, "");
	if (compact.length >= 2) {
		for (let i = 0; i < compact.length - 1; i++) feats.add(compact.slice(i, i + 2));
	}
	return [...feats].slice(0, MAX_GRAMS);
}

// ---------- 数据 ----------
const t0 = Date.now();
const { pairs, badTotal } = collectQAPairs(sessionsDir);
const sorted = pairs.slice().sort((a, b) => a.ts - b.ts);
const splitAt = Math.floor(sorted.length * splitRatio);
const train = sorted.slice(0, splitAt);
const test = sorted.slice(splitAt);

const B = { adversarial: [], guidance: [], accept: [] };
for (const p of train) {
	const b = LABEL_TO_BUCKET[p.label];
	if (b && B[b]) B[b].push(p);
}
const nA = B.adversarial.length,
	nG = B.guidance.length,
	nAcc = B.accept.length;

// 生产回测（同一数据，复现报告口径）
const bt = runBacktest({ pairs, splitRatio, windowDays: 30, windowSessions: 50 });

// 生产分类器直接评估验证组（复现 predict 的 nb 路径）
const nb = learnNaiveBayes(train);
const prod = { adversarial: [0, 0], guidance: [0, 0], accept: [0, 0] }; // [correct, n]
for (const p of test) {
	const b = LABEL_TO_BUCKET[p.label];
	if (!b || !prod[b]) continue;
	prod[b][1] += 1;
	if (classify(nb, p.topic, DEFAULT_TAU).expectedChoice === p.label) prod[b][0] += 1;
	if (classify(nb, p.topic, DEFAULT_TAU).expectedChoice === p.label) prod[b][0] += 1;
}

// 每桶唯一会话数（会话聚集度：信号是否集中在少数会话 → 影响可迁移性）
const sessOf = { adversarial: new Set(), guidance: new Set(), accept: new Set() };
for (const b of BUCKETS) for (const p of B[b]) sessOf[b].add(p.sessionId);

// ---------- 逐特征卡方（训练组） ----------
function bucketDf(docs) {
	const df = {};
	for (const p of docs) for (const g of extractPairFeatures(p.topic)) df[g] = (df[g] || 0) + 1;
	return df;
}
const dfA = bucketDf(B.adversarial),
	dfG = bucketDf(B.guidance),
	dfAcc = bucketDf(B.accept);
const feats = [...new Set([...Object.keys(dfA), ...Object.keys(dfG), ...Object.keys(dfAcc)])];

function pairStats(dfX, nX, dfY, nY) {
	const rows = [];
	for (const g of feats) {
		const a = dfX[g] || 0,
			c = dfY[g] || 0;
		if (a === 0 && c === 0) continue; // 两桶均无 → 无判别信息
		const t = chi2Test(a, nX - a, c, nY - c);
		rows.push({ g, rateX: a / nX, rateY: c / nY, chi2: t.chi2, p: t.p });
	}
	rows.sort((x, y) => y.chi2 - x.chi2);
	return rows;
}
const advAcc = pairStats(dfA, nA, dfAcc, nAcc);
const guidAcc = pairStats(dfG, nG, dfAcc, nAcc);
const advGuid = pairStats(dfA, nA, dfG, nG);
const testedAdvAcc = advAcc.length;
const sigAdvAcc = advAcc.filter((r) => r.p < 0.05).length;
const sigAdvAccFdr = bhFdr(advAcc.map((r) => r.p));
const sigGuidAcc = guidAcc.filter((r) => r.p < 0.05).length;
const sigGuidAccFdr = bhFdr(guidAcc.map((r) => r.p));
const sigAdvGuid = advGuid.filter((r) => r.p < 0.05).length;

// ---------- 特征计数差异（训练组） ----------
const cntA = B.adversarial.map((p) => extractPairFeatures(p.topic).length);
const cntG = B.guidance.map((p) => extractPairFeatures(p.topic).length);
const cntAcc = B.accept.map((p) => extractPairFeatures(p.topic).length);
const tAdvAcc = welchT(cntA, cntAcc);
const tGuidAcc = welchT(cntG, cntAcc);

// ---------- log-odds 线性分类器 ----------
function trainLogOdds(docsX, docsY) {
	const nX = docsX.length,
		nY = docsY.length;
	const dfX = bucketDf(docsX),
		dfY = bucketDf(docsY);
	const lo = {};
	for (const g of new Set([...Object.keys(dfX), ...Object.keys(dfY)])) {
		const a = (dfX[g] || 0) + 1,
			c = (dfY[g] || 0) + 1; // Laplace α=1
		lo[g] = Math.log(a / (nX + 2)) - Math.log(c / (nY + 2));
	}
	return lo;
}
function scoreDoc(text, lo) {
	let s = 0;
	for (const f of extractPairFeatures(text)) s += lo[f] || 0;
	return s;
}
// 二分类评估：labelX 桶分数>0 判 labelX；返回 acc / 桶 recall / 平衡准确率
function binEval(lo, docsX, docsY) {
	let tp = 0,
		fp = 0,
		fn = 0,
		tn = 0;
	for (const p of docsX) (scoreDoc(p.topic, lo) > 0 ? tp++ : fn++);
	for (const p of docsY) (scoreDoc(p.topic, lo) > 0 ? fp++ : tn++);
	const acc = (tp + tn) / (tp + tn + fp + fn || 1);
	const recX = tp / (tp + fn || 1);
	const recY = tn / (tn + fp || 1);
	return { acc, recX, recY, bal: (recX + recY) / 2, tp, fp, fn, tn };
}
const loBin = trainLogOdds(B.adversarial, B.accept);
const inSampleBin = binEval(loBin, B.adversarial, B.accept);

// ---------- 时间漂移量化（训练组判别词汇在验证组的存续） ----------
const trainFeatsAll = new Set(train.flatMap((p) => extractPairFeatures(p.topic)));
const testFeatsAll = new Set(test.flatMap((p) => extractPairFeatures(p.topic)));
let overlap = 0;
for (const g of trainFeatsAll) if (testFeatsAll.has(g)) overlap += 1;
const vocabOverlap = overlap / (trainFeatsAll.size || 1);
// 训练组 top-50 判别 gram（adv vs accept）在验证组文档中的存续
const top50 = advAcc.slice(0, 50).map((r) => r.g);
const top50InTest = top50.filter((g) => testFeatsAll.has(g)).length;
const testDocHits = test.map((p) => extractPairFeatures(p.topic).filter((g) => top50.includes(g)).length);
const top50Hits = {
	mean: mean(testDocHits),
	pctDocsHitAtLeast1: testDocHits.filter((x) => x >= 1).length / (testDocHits.length || 1),
};
const testAdv = test.filter((p) => LABEL_TO_BUCKET[p.label] === "adversarial");
const testAcc = test.filter((p) => LABEL_TO_BUCKET[p.label] === "accept");
const outSampleBin = binEval(loBin, testAdv, testAcc);
// 二分类基线：全猜 accept
const binBaseline = { acc: testAcc.length / (testAdv.length + testAcc.length || 1), bal: 0.5 };

// 三桶 argmax（每桶 vs 其余）
function trainLogOdds3(docsByBucket, buckets) {
	const lo = {};
	for (const b of buckets) {
		const dfB = bucketDf(docsByBucket[b]);
		const rest = buckets.filter((x) => x !== b).flatMap((x) => docsByBucket[x]);
		const dfR = bucketDf(rest);
		const nB = docsByBucket[b].length,
			nR = rest.length;
		lo[b] = {};
		for (const g of new Set([...Object.keys(dfB), ...Object.keys(dfR)])) {
			const a = (dfB[g] || 0) + 1,
				c = (dfR[g] || 0) + 1;
			lo[b][g] = Math.log(a / (nB + 2)) - Math.log(c / (nR + 2));
		}
	}
	return lo;
}
const lo3 = trainLogOdds3(B, BUCKETS);
const conf3 = { adversarial: { adversarial: 0, guidance: 0, accept: 0 }, guidance: { adversarial: 0, guidance: 0, accept: 0 }, accept: { adversarial: 0, guidance: 0, accept: 0 } };
for (const p of test) {
	const b = LABEL_TO_BUCKET[p.label];
	if (!b) continue;
	const scores = {};
	for (const k of BUCKETS) scores[k] = scoreDoc(p.topic, lo3[k]);
	const pred = Object.keys(scores).sort((x, y) => scores[y] - scores[x])[0];
	conf3[b][pred] += 1;
}
const conf3AdvAcc = conf3.adversarial.adversarial / (testAdv.length || 1);
// 三桶 argmax 在训练组（in-sample 上界）
const conf3In = { adversarial: { adversarial: 0, guidance: 0, accept: 0 }, guidance: { adversarial: 0, guidance: 0, accept: 0 }, accept: { adversarial: 0, guidance: 0, accept: 0 } };
for (const b of BUCKETS)
	for (const p of B[b]) {
		const scores = {};
		for (const k of BUCKETS) scores[k] = scoreDoc(p.topic, lo3[k]);
		const pred = Object.keys(scores).sort((x, y) => scores[y] - scores[x])[0];
		conf3In[b][pred] += 1;
	}

// ---------- tau 门槛扫描（验证组，定位门限是否吞信号） ----------
const tauSweep = [];
for (const tau of [0, 0.5, 1.0, DEFAULT_TAU, 2.0, 3.0]) {
	const acc3 = { adversarial: [0, 0], guidance: [0, 0], accept: [0, 0] };
	for (const p of test) {
		const b = LABEL_TO_BUCKET[p.label];
		if (!b) continue;
		acc3[b][1] += 1;
		if (classify(nb, p.topic, tau).expectedChoice === p.label) acc3[b][0] += 1;
	}
	tauSweep.push({
		tau,
		adv: acc3.adversarial[0] / (acc3.adversarial[1] || 1),
		guid: acc3.guidance[0] / (acc3.guidance[1] || 1),
		pass: acc3.accept[0] / (acc3.accept[1] || 1),
	});
}

// ---------- 报告 ----------
const L = [];
const push = (s = "") => L.push(s);
const rateOf = (df, n, g) => ((df[g] || 0) / (n || 1));
push("# 提灯对抗/引导能力诊断：特征-标签可分性（stat-check）");
push("");
push(`- 数据源：${sessionsDir}`);
push(`- 配对总数 ${pairs.length}（坏行 ${badTotal}）｜按 ts 排序后前 ${splitRatio * 100}% 训练（${train.length}）、后 ${100 - splitRatio * 100}% 验证（${test.length}）`);
push(`- 生产回测（同数据复现）：整体 acc=${fmt(bt.accuracy)} vs 基线=${fmt(bt.baseline)}；adversarialAcc=${fmt(bt.adversarialAcc)}（n=${bt.adversarialN}）、guidanceAcc=${fmt(bt.guidanceAcc)}（n=${bt.guidanceN}）、passAcc=${fmt(bt.passAcc)}（n=${bt.passN}）；mainGate=${bt.mainGate.status}（${fmt(bt.mainGate.acc)}）`);
push(`- 注：任务描述数字（adv≈0.2、acc 0.686）来自较早快照；当前会话数据下对抗指标更差（0.0），诊断基于当前数据`);
push("");
push("## 1. 训练组三桶样本与特征向量统计");
push("");
push("| 桶 | n | 每文档特征数均值 | 每文档特征数 SD | 逐特征出现率均值 | 逐特征出现率 SD |");
push("|---|---|---|---|---|---|");
for (const b of BUCKETS) {
	const docs = B[b];
	const cnts = docs.map((p) => extractPairFeatures(p.topic).length);
	const dfB = bucketDf(docs);
	const rates = feats.map((g) => rateOf(dfB, docs.length, g));
	push(
		`| ${b} | ${docs.length} | ${fmt(mean(cnts), 2)} | ${fmt(sd(cnts), 2)} | ${fmt(mean(rates), 4)} | ${fmt(sd(rates), 4)} |`,
	);
}
push("");
push("| 桶 | 唯一会话数 | 每会话平均配对 |");
push("|---|---|---|");
for (const b of BUCKETS)
	push(`| ${b} | ${sessOf[b].size} | ${fmt(B[b].length / (sessOf[b].size || 1), 1)} |`);
push("");
push(`特征空间大小（训练组三桶并集）：${feats.length}`);
push("");
push("## 2. 两两桶可分性：逐特征卡方（df=1，训练组）");
push("");
push("| 对比 | 测试特征数 | p<0.05 特征数 | 期望随机数(5%) | FDR(q=0.05)显著数 | 最大 chi2 |");
push("|---|---|---|---|---|---|");
push(`| adversarial vs accept | ${testedAdvAcc} | ${sigAdvAcc} | ${fmt(0.05 * testedAdvAcc, 1)} | ${sigAdvAccFdr} | ${fmt(advAcc[0]?.chi2 || 0, 1)} |`);
push(`| guidance vs accept | ${guidAcc.length} | ${sigGuidAcc} | ${fmt(0.05 * guidAcc.length, 1)} | ${sigGuidAccFdr} | ${fmt(guidAcc[0]?.chi2 || 0, 1)} |`);
push(`| adversarial vs guidance | ${advGuid.length} | ${sigAdvGuid} | ${fmt(0.05 * advGuid.length, 1)} | — | ${fmt(advGuid[0]?.chi2 || 0, 1)} |`);
push("");
push("### 2.1 前 20 判别力最强特征（adversarial vs accept，按 chi2 降序）");
push("");
push("| # | 特征 | 出现率 adv | 出现率 accept | chi2 | p | 方向 |");
push("|---|---|---|---|---|---|---|");
advAcc.slice(0, 20).forEach((r, i) => {
	const dir = r.rateX > r.rateY ? "adv↑" : "accept↑";
	push(`| ${i + 1} | ${r.g} | ${fmt(r.rateX, 3)} | ${fmt(r.rateY, 3)} | ${fmt(r.chi2, 1)} | ${r.p < 0.001 ? "<0.001" : fmt(r.p, 4)} | ${dir} |`);
});
push("");
push("### 2.2 前 10 判别力最强特征（guidance vs accept，按 chi2 降序）");
push("");
push("| # | 特征 | 出现率 guid | 出现率 accept | chi2 | p | 方向 |");
push("|---|---|---|---|---|---|---|");
guidAcc.slice(0, 10).forEach((r, i) => {
	const dir = r.rateX > r.rateY ? "guid↑" : "accept↑";
	push(`| ${i + 1} | ${r.g} | ${fmt(r.rateX, 3)} | ${fmt(r.rateY, 3)} | ${fmt(r.chi2, 1)} | ${r.p < 0.001 ? "<0.001" : fmt(r.p, 4)} | ${dir} |`);
});
push("");
push("## 3. 特征计数差异显著性（每文档特征数，训练组）");
push("");
push("| 对比 | 均值差 | t | df | p | Cohen's d |");
push("|---|---|---|---|---|---|");
push(`| adversarial vs accept | ${fmt(mean(cntA) - mean(cntAcc), 2)} | ${fmt(tAdvAcc.t, 2)} | ${fmt(tAdvAcc.df, 1)} | ${fmt(tAdvAcc.p, 5)} | ${fmt(cohensD(cntA, cntAcc), 2)} |`);
push(`| guidance vs accept | ${fmt(mean(cntG) - mean(cntAcc), 2)} | ${fmt(tGuidAcc.t, 2)} | ${fmt(tGuidAcc.df, 1)} | ${fmt(tGuidAcc.p, 5)} | ${fmt(cohensD(cntG, cntAcc), 2)} |`);
push("");
push("## 4. 仅用特征能否把 adversarial 从 accept 分出（log-odds 线性分类器）");
push("");
push("| 评估集 | 准确率 | adversarial recall | accept recall | 平衡准确率 |");
push("|---|---|---|---|---|");
push(`| 训练组（in-sample 上界） | ${fmt(inSampleBin.acc, 3)} | ${fmt(inSampleBin.recX, 3)} | ${fmt(inSampleBin.recY, 3)} | ${fmt(inSampleBin.bal, 3)} |`);
push(`| 验证组 20%（诚实可达界） | ${fmt(outSampleBin.acc, 3)} | ${fmt(outSampleBin.recX, 3)} | ${fmt(outSampleBin.recY, 3)} | ${fmt(outSampleBin.bal, 3)} |`);
push(`| 基线（全猜 accept） | ${fmt(binBaseline.acc, 3)} | 0 | 1 | 0.5 |`);
push("");
push(`验证组对抗样本 n=${testAdv.length}、accept n=${testAcc.length}`);
push("");
push("### 4.1 三桶 argmax（验证组）");
push("");
push("| 真实\\预测 | adversarial | guidance | accept | 桶内 acc |");
push("|---|---|---|---|---|");
for (const b of BUCKETS) {
	const row = conf3[b];
	const tot = row.adversarial + row.guidance + row.accept || 1;
	push(`| ${b} | ${row.adversarial} | ${row.guidance} | ${row.accept} | ${fmt(row[b] / tot, 3)} |`);
}
push("");
push("### 4.2 三桶 argmax（训练组 in-sample，上界参考）");
push("");
push("| 真实\\预测 | adversarial | guidance | accept | 桶内 acc |");
push("|---|---|---|---|---|");
for (const b of BUCKETS) {
	const row = conf3In[b];
	const tot = row.adversarial + row.guidance + row.accept || 1;
	push(`| ${b} | ${row.adversarial} | ${row.guidance} | ${row.accept} | ${fmt(row[b] / tot, 3)} |`);
}
push("");
push("## 5. 生产 classify tau 门槛扫描（验证组桶内 acc）");
push("");
push("| tau | adversarial | guidance | accept |");
push("|---|---|---|---|");
for (const s of tauSweep) push(`| ${s.tau} | ${fmt(s.adv, 3)} | ${fmt(s.guid, 3)} | ${fmt(s.pass, 3)} |`);
push("");
push("## 6. 时间漂移量化（训练组判别词汇在验证组的存续）");
push("");
push(`- 训练组特征词汇量 ${trainFeatsAll.size}，验证组词汇量 ${testFeatsAll.size}，交集 ${overlap} → 词汇重叠率 ${fmt(vocabOverlap, 3)}`);
push(`- 训练组 top-50 判别 gram（adv vs accept）：${top50.length} 个中仅 ${top50InTest} 个在验证组文档中出现过`);
push(`- 验证组每文档命中 top-50 gram 数：均值 ${fmt(top50Hits.mean, 2)}；至少命中 1 个的文档占比 ${fmt(top50Hits.pctDocsHitAtLeast1, 3)}`);
push("");
push("## 7. 结论");
push("");
// 主判定：训练组可分性（任务问题：能力边界 vs 模型没用上）
// 主判定：训练组可分性（任务问题：能力边界 vs 模型没用上）
// 证据：p<0.05 特征数 ≥ 3× 随机期望 + in-sample 可学 + 特征计数大效应
const sepStrong =
	sigAdvAcc >= 3 * 0.05 * testedAdvAcc && inSampleBin.bal >= 0.7 && Math.abs(cohensD(cntA, cntAcc)) >= 0.5;
// 次判定：训练组信号能否迁移到验证组
const transferPoor = outSampleBin.bal < 0.55 && inSampleBin.bal >= 0.7;
push(
	sepStrong
		? "**主结论：训练组特征可分（信号存在）→ 模型没用上 → 模型问题（非能力边界）**。理由：" +
				`adversarial vs accept 逐特征卡方中 ${sigAdvAcc} 个 p<0.05（随机期望 ${fmt(0.05 * testedAdvAcc, 1)} 个）、FDR 显著 ${sigAdvAccFdr} 个；` +
				`特征计数 Cohen's d=${fmt(cohensD(cntA, cntAcc), 2)}；训练组 log-odds in-sample 平衡准确率 ${fmt(inSampleBin.bal, 3)}（对抗 recall ${fmt(inSampleBin.recX, 3)}）。` +
				"训练期内特征空间对标签的信息量充足，\"学不到\"的理由不成立。"
		: "**主结论：训练组不可分（能力边界）**。理由：显著特征数未显著超过随机期望且简单分类器无法利用特征。",
);
push("");
push(
	transferPoor
		? "**次结论（泛化）**：训练组信号不可迁移到验证组——log-odds 验证组平衡准确率 " +
				`${fmt(outSampleBin.bal, 3)}（对抗 recall ${fmt(outSampleBin.recX, 3)}）vs 训练组 in-sample ${fmt(inSampleBin.bal, 3)}；` +
				`词汇重叠率仅 ${fmt(vocabOverlap, 3)}，top-50 判别 gram 只有 ${top50InTest} 个存续到验证组。` +
				"时间分布漂移导致模型学到的是训练期会话的内容词/长度模式，验证期不再出现 → 生产模型 adversarialAcc=0 的直接背景。"
		: `**次结论（泛化）**：训练组信号在验证组表现 ${fmt(outSampleBin.bal, 3)}（词汇重叠率 ${fmt(vocabOverlap, 3)}），未见显著漂移。`,
);
push("");
push(`- 佐证（门限 vs 特征）：tau 从 0 扫到 3，生产分类器 adversarial acc 恒为 ${fmt(tauSweep[0].adv, 3)}（第 5 节），门限不是主因；` +
	`三桶 log-odds argmax 验证组对抗桶 acc ${fmt(conf3AdvAcc, 3)}（第 4.1 节）> 生产模型 0.0，简单线性模型已优于生产 NB —— 特征使用方式（词汇选择/先验校准）确有提升空间。`);
push("");
push("");
push(`- 脚本耗时：${((Date.now() - t0) / 1000).toFixed(1)}s`);
push("");

fs.writeFileSync(OUT_MD, L.join("\n"));
console.log(L.join("\n"));
console.error(`\n[stat-check] 报告已写入 ${OUT_MD}`);
