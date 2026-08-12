// 提灯 v0.1 — 真实会话离线回测入口（FR-20/NFR-02/FR-21/FR-22 效果门）
// 用法:
//   node run-backtest-real.js [sessionsDir] [splitRatio]
//   node run-backtest-real.js --judge [sessionsDir] [splitRatio]       # 生成 judge-input.jsonl 供 LLM 评判
//   node run-backtest-real.js --predict [sessionsDir] [splitRatio]     # 生成 predict-input.jsonl 供 LLM 预测（模拟用户思维）
//   node run-backtest-real.js --predict-output <file> [sessionsDir] [splitRatio]  # 读 LLM 预测产物算机械比对（仅展示）
const fs = require("fs");
const path = require("path");
const { collectQAPairs, runBacktest, buildUserProfile } = require("./src/backtest");

const args = process.argv.slice(2);
const judgeMode = args.includes("--judge");
const predictMode = args.includes("--predict");
const dimgraphMode = args.includes("--dimgraph");
const chainsMode = args.includes("--chains");
const cleanMode = args.includes("--clean");
const poIdx = args.indexOf("--predict-output");
const predictOutput = poIdx >= 0 && args[poIdx + 1] ? args[poIdx + 1] : null;
const seedIdx = args.indexOf("--seed");
const seedFile = seedIdx >= 0 && args[seedIdx + 1] ? args[seedIdx + 1] : null;
const po2Idx = args.indexOf("--po");
const joIdx = args.indexOf("--jo");
const outIdx = args.indexOf("--out");
const scoreMode = args.includes("--score");
const majorityIdx = args.indexOf("--mj");
const majorityFile = majorityIdx >= 0 && args[majorityIdx + 1] ? args[majorityIdx + 1] : null;
const poFiles = po2Idx >= 0 && args[po2Idx + 1] ? args[po2Idx + 1].split(",") : null;
const joFiles = joIdx >= 0 && args[joIdx + 1] ? args[joIdx + 1].split(",") : null;
const rest = args.filter(
	(a) =>
		!["--judge", "--predict", "--dimgraph", "--chains", "--clean", "--score"].includes(a) &&
		!(poIdx >= 0 && (a === "--predict-output" || a === args[poIdx + 1])) &&
		!(seedIdx >= 0 && (a === "--seed" || a === args[seedIdx + 1])) &&
		!(po2Idx >= 0 && (a === "--po" || a === args[po2Idx + 1])) &&
		!(joIdx >= 0 && (a === "--jo" || a === args[joIdx + 1])) &&
		!(outIdx >= 0 && (a === "--out" || a === args[outIdx + 1])) &&
		!(majorityIdx >= 0 && (a === "--mj" || a === args[majorityIdx + 1])),
);
const sessionsDir = rest[0] || "C:/Users/Nuctori/.pi/agent/sessions";
const splitRatio = rest[1] ? parseFloat(rest[1]) : 0.8;

const outDir = path.join(__dirname, "outputs");
fs.mkdirSync(outDir, { recursive: true });
const judgeInput = path.join(outDir, "judge-input.jsonl");
const predictInput = path.join(outDir, "predict-input.jsonl");

const { pairs, badTotal, layerCounts } = collectQAPairs(sessionsDir, null, {
	includeNested: true,
	includeUnobservable: true, // 扩训练数据：unobservable 用户表达也参与清洗统计（画像来源 = 全部用户表达）
});
console.error(
	`[collect] sessionsDir=${sessionsDir} pairs=${pairs.length} badLines=${badTotal} layers=${JSON.stringify(layerCounts)}`,
);

// FR-23：用户语料样本（供 LLM 语义归纳通道，语义级维度发现的输入）
// 取样：基于清洗后 clean 配对（用户决策：98% 建立在数据正确清洗后，避免垃圾进垃圾出），
// 按时间序去重用户回复（短句/重复跳过），均匀抽样 400-600 条覆盖全量时间范围，每行一条（内部换行折叠为 ⏎）。
const corpusFile = path.join(outDir, "user-corpus-sample.txt");
{
	const { cleanPairs } = require("./src/dataclean");
	const clean = cleanPairs(pairs).clean;
	const seen = new Set();
	const uniq = [];
	for (const p of clean.slice().sort((a, b) => a.ts - b.ts)) {
		const r = (p.reply || "").trim();
		if (r.length < 2 || seen.has(r)) continue;
		seen.add(r);
		uniq.push(r);
	}
	let step = Math.max(1, Math.ceil(uniq.length / 600));
	// 均匀采样：始终包含首尾（最新一条用户表达不因偶数步长被丢弃）
	let sample = uniq.filter((_, i) => i % step === 0 || i === uniq.length - 1);
	while (sample.length < 400 && step > 1) {
		step -= 1;
		sample = uniq.filter((_, i) => i % step === 0 || i === uniq.length - 1);
	}
	const lines = sample.map((r) => r.replace(/\n/g, " ⏎ "));
	fs.writeFileSync(corpusFile, lines.join("\n") + "\n");
	console.error(`[corpus] ${lines.length} 条 clean 用户回复样本 -> ${corpusFile}（uniq=${uniq.length} step=${step}，目标 400-600）`);
}

// 数据清洗管线（用户决策：先修数据再谈指标——避免垃圾进垃圾出）
// 独立模式：全量清洗 → 清洗统计 + clean 子集统计（每会话清洗情况）
if (cleanMode) {
	const { cleanAllSessions } = require("./src/dataclean");
	const stats = cleanAllSessions(sessionsDir, { includeNested: true });
	const brief = {
		total: stats.total,
		cleanCount: stats.cleanCount,
		cleanRate: stats.cleanRate,
		counts: stats.counts,
		badLines: stats.badLines,
		layerCounts: stats.layerCounts,
		bySession: stats.bySession,
	};
	fs.writeFileSync(path.join(outDir, "clean-stats.json"), JSON.stringify(brief, null, 2));
	console.log(JSON.stringify(brief, null, 2));
	process.exit(0);
}
// 数据驱动维度层级（用户决策：不预设层级模板，从真实数据推导）
// 共现图 + 图论层级 + 沿图传播；独立模式：构建图 → 层级标注 → 写 dimension-graph.json
if (dimgraphMode) {
	const { buildCooccurrenceGraph, inferLayers, loadSemanticDimensions } = require("./src/dimgraph");
	const corpusLines = fs.existsSync(corpusFile)
		? fs.readFileSync(corpusFile, "utf8").split("\n").filter((l) => l.trim())
		: [];
	const dims = loadSemanticDimensions();
	const graph = buildCooccurrenceGraph(corpusLines, dims);
	const layers = inferLayers(graph);
	fs.writeFileSync(
		path.join(outDir, "dimension-graph.json"),
		JSON.stringify({ graph, layers }, null, 2),
	);
	console.log(
		JSON.stringify(
			{
				dims: dims.length,
				corpusLines: corpusLines.length,
				graph: {
					nodes: graph.nodes.length,
					edges: graph.edges.length,
					stats: graph.stats,
				},
				layers,
			},
			null,
			2,
		),
	);
	process.exit(0);
	process.exit(0);
}
// 会话链抽象管线（用户决策：会话 → 链，逐层抽象；per-user，发布社区后每个用户会话走此管线）
// 独立模式：遍历全部会话生成链骨架到 chains/，输出待 LLM 抽象清单（intent/thinking 待填充）
if (chainsMode) {
	const { collectChainJobs } = require("./src/chainify");
	const chainsDir = path.join(__dirname, "chains");
	const jobs = collectChainJobs(sessionsDir, chainsDir);
	const brief = {
		total: jobs.total,
		generated: jobs.generated,
		skipped: jobs.skipped,
		pendingCount: jobs.pendingCount,
		badLines: jobs.badTotal,
		pendingFiles: jobs.pending.slice(0, 20).map((j) => j.file),
		pendingSegments: jobs.pending.reduce((a, j) => a + j.pendingSegments, 0),
	};
	fs.writeFileSync(path.join(outDir, "chain-jobs.json"), JSON.stringify(brief, null, 2));
	console.log(JSON.stringify(brief, null, 2));
	process.exit(0);
}
// 评分数学化（用户决策：EIG+PMI 数学评分，不用 LLM 主观分）
// 用法: node run-backtest-real.js --score [--po pred1,pred2] [--jo judge1,judge2]
// 默认读 outputs/predict-input.jsonl + predict-output-v7-part1/2.jsonl + judge-output-v7-part1/2.jsonl
	if (scoreMode) {
		const { evaluatePredictions, buildConcernProfile } = require("./src/scoremath");
		const rd = (f) => fs.readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
		const inp = rd(path.join(outDir, "predict-input.jsonl"));
		const predFiles = poFiles || [
			path.join(outDir, "predict-output-v7-part1.jsonl"),
			path.join(outDir, "predict-output-v7-part2.jsonl"),
		];
		const judgeFiles = joFiles || [
			path.join(outDir, "judge-output-v7-part1.jsonl"),
			path.join(outDir, "judge-output-v7-part2.jsonl"),
		];
		// P0-4 版本字段：按文件名推断（v8 轮须存 score-report-v8.json，0.479 默认产物不可引用为 v8 指标）
		const predVer = poFiles ? (poFiles.some((f) => f.includes("v8")) ? "v8" : poFiles.some((f) => f.includes("v3")) ? "v3" : "mixed") : "v7";
		const judgeVer = joFiles ? (joFiles.some((f) => f.includes("v8")) ? "v8" : joFiles.some((f) => f.includes("v3")) ? "v3" : "mixed") : "v7";
		// P0-1 评分接线：读 EIG 表（不存在 → 冷启动全 EIG=0，不报错）
		const eigFile = path.join(outDir, "question-eig-table.json");
		let eigTable = null;
		if (fs.existsSync(eigFile)) {
			try { eigTable = JSON.parse(fs.readFileSync(eigFile, "utf8")); } catch { eigTable = null; }
		}
		// 第 3 维：judge 输入文件（含用户实际回答 reply）——低质量回答不当评判权重
		const jiDefault = path.join(outDir, "judge-input-v7.jsonl");
		const judgeInputById = {};
		if (fs.existsSync(jiDefault)) {
			for (const r of rd(jiDefault)) if (r && r.id) judgeInputById[r.id] = r;
		}
		const pred = {};
		for (const f of predFiles.filter((x) => fs.existsSync(x))) {
			for (const r of rd(f)) if (r && r.id) pred[r.id] = { ...(pred[r.id] || {}), ...r };
		}
		const judge = {};
		for (const f of judgeFiles.filter((x) => fs.existsSync(x))) {
			for (const r of rd(f)) if (r && r.id) judge[r.id] = { ...(judge[r.id] || {}), ...r };
		}
		const merged = [];
		let noPred = 0, noJudge = 0;
		// 自适应多数决（--mj majority-verdicts.jsonl）：verdict/consistency 以多数决为准（2 judge → 分歧 → 第 3 judge）
		const mjById = {};
		if (majorityFile && fs.existsSync(majorityFile)) {
			for (const r of rd(majorityFile)) if (r && r.id) mjById[r.id] = r;
		}
		const mjKeys = Object.keys(mjById);
		for (const r of inp) {
			const p = pred[r.id];
			const j = judge[r.id];
			if (!p) noPred++;
			if (!j) noJudge++;
			const ji = judgeInputById[r.id] || {};
			const mj = mjById[r.id] || null;
			merged.push({
				id: r.id,
				producer: r.producer,
				reply: ji.reply || r.reply || "",
				predictedIntent: p ? p.predictedIntent : "",
				intentCategory: p ? p.intentCategory : "",
				confidence: p ? p.confidence : null,
				// 多数决优先：majorityVerdict/medianConsistency 覆盖单 judge 的 verdict/consistency
				consistency: mj ? mj.medianConsistency : j ? j.consistency : null,
				verdict: mj ? mj.majorityVerdict : j ? j.verdict : null,
				majorityVerdict: mj ? mj.majorityVerdict : null,
				medianConsistency: mj ? mj.medianConsistency : null,
				majorityVotes: mj ? mj.votes : null,
				infoScore: Number(r.infoScore) || null,
				relatedHistory: r.relatedHistory,
				sessionId: r.sessionId,
			});
		}
	const concerns = buildConcernProfile();
	const rows = evaluatePredictions(merged, { concerns, eigTable });
	// P0-2：空 reply → weight=0 且剔除出全部聚合（excluded 标记）；match 空值（无 judge 行）从 matched/均值排除
	const excludedEmpty = rows.filter((r) => r.excluded && r.answerQuality && r.answerQuality.flags.includes("empty")).length;
	const excludedNoJudge = rows.filter((r) => r.excluded && r.match === null && !(r.answerQuality && r.answerQuality.flags.includes("empty"))).length;
	const included = rows.filter((r) => !r.excluded);
	const valid = included.filter((r) => r.match !== null);
	const comps = valid.map((r) => r.composite).filter(Number.isFinite);
	const gRows = included.filter((r) => r.category === "guidance");
	const necs = gRows.map((r) => r.necessity.eig).filter(Number.isFinite);
	const pains = gRows.map((r) => r.pain.pain).filter(Number.isFinite);
	const vals = gRows.map((r) => r.value).filter(Number.isFinite);
	const byInfo = { low: [], mid: [], high: [] };
	for (let i = 0; i < rows.length; i++) {
		if (rows[i].excluded) continue; // P0-3：byInfoLevel 排除空行
		const s = merged[i].infoScore;
		const c = rows[i].composite;
		if (s === null || !Number.isFinite(c)) continue;
		if (s < 0.33) byInfo.low.push(c);
		else if (s < 0.66) byInfo.mid.push(c);
		else byInfo.high.push(c);
	}
	// P0-3：按会话分层（n≥5 才报均值）+ 双口径（micro/macro）
	const bySession = {};
	for (let i = 0; i < included.length; i++) {
		const s = String(merged[i].sessionId || "?").split(/[\\/]/).pop().slice(0, 24) || "?";
		const c = included[i].composite;
		if (!Number.isFinite(c)) continue;
		bySession[s] = bySession[s] || { n: 0, sum: 0 };
		bySession[s].n += 1;
		bySession[s].sum += c;
	}
	const sessOut = {};
	for (const [k, v] of Object.entries(bySession)) {
		sessOut[k] = v.n >= 5 ? { n: v.n, mean: Math.round((v.sum / v.n) * 1000) / 1000 } : { n: v.n };
	}
	const avg = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 1000) / 1000 : null);
	const microMean = avg(comps);
	const macroSess = Object.entries(bySession).filter(([, v]) => v.n >= 5);
	const macroMean = macroSess.length ? Math.round((macroSess.reduce((a, [, v]) => a + v.sum / v.n, 0) / macroSess.length) * 1000) / 1000 : null;
	const macroMicroDelta = macroMean !== null && microMean !== null ? Math.round(Math.abs(macroMean - microMean) * 1000) / 1000 : null;
	const unobservableCount = excludedEmpty;
	const observableRate = rows.length ? Math.round((1 - unobservableCount / rows.length) * 1000) / 1000 : null;
		const report = {
			mode: "EIG+PMI 数学评分 + 回答质量权重（第 3 维）",
			formula: "anchors-v2-fixed",
			versions: { pred: predVer, judge: judgeVer, majority: mjKeys.length ? majorityFile : null },
			majority: mjKeys.length
				? {
					rows: mjKeys.length,
					// 触发率/成本比由 majority-judge --resolve 输出，此处仅标注是否启用
					enabled: true,
					note: "verdict=多数投票，consistency=中位数（scripts/majority-judge.js --resolve）",
				}
				: null,
		inputs: {
			predictInput: path.join(outDir, "predict-input.jsonl"),
			predictFiles: predFiles,
			judgeFiles,
			judgeInputFile: jiDefault,
			eigTableFile: eigFile,
		},
		total: rows.length,
		included,
		excludedEmpty,
		excludedNoJudge,
		matched: valid.length,
		noPredict: noPred,
		noJudge: noJudge,
		concerns: concerns.length,
		compositeMean: avg(comps),
		// P0-3 双口径
		microMean: microMean !== null ? Math.round(microMean * 1000) / 1000 : null,
		macroMean,
		macroMicroDelta,
		macroMicroNote: macroMicroDelta !== null && macroMicroDelta > 0.05 ? "top 会话主导：macro 与 micro 差异 > 5 分（长会话占比高）" : "",
		bySession: sessOut,
		unobservableCount,
		observableRate,
		// 第 3 维：回答质量（低质量回答不当评判权重）
		answerQuality: {
			mean: avg(included.map((r) => r.answerQuality.quality)),
			lowLt03: included.filter((r) => r.answerQuality.quality >= 0.001 && r.answerQuality.quality < 0.3).length,
			mid03_07: included.filter((r) => r.answerQuality.quality >= 0.3 && r.answerQuality.quality < 0.7).length,
			highGt07: included.filter((r) => r.answerQuality.quality >= 0.7).length,
			empty: included.filter((r) => r.answerQuality.quality < 0.001).length,
			downWeightedCount: included.filter((r) => r.weight < 0.8).length,
			weightedGuidanceMean: avg(included.filter((r) => r.category === "guidance" && Number.isFinite(r.composite)).map((r) => r.composite)),
		},
		byInfoLevel: {
			low: { n: byInfo.low.length, mean: avg(byInfo.low) },
			mid: { n: byInfo.mid.length, mean: avg(byInfo.mid) },
			high: { n: byInfo.high.length, mean: avg(byInfo.high) },
		},
		guidance: {
			n: gRows.length,
			valueMean: avg(vals),
			painHitRate: gRows.length ? Math.round((gRows.filter((r) => r.pain.pain > 0).length / gRows.length) * 100) / 100 : null,
		},
	};
	const outFile = process.argv.includes("--out")
		? path.join(outDir, process.argv[process.argv.indexOf("--out") + 1])
		: path.join(outDir, "score-report.json");
	fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
	process.exit(0);
}
const opts = { pairs, splitRatio, windowDays: 30, windowSessions: 50, eigTableFile: path.join(outDir, "question-eig-table.json") };
// 用户画像（FR-22 补充，充分建模）：从历史会话构建描述性聚合画像，
// 作为 LLM 预测器（模拟用户思维）的建模依据（predict-input 的 userModelSummary）。
// v24 train-only（测量可信度）：画像只用时间序切分点之前的配对（验证组会话不参与，
// 消除同源偏差——此前画像含验证组会话文本，follow_me 会话评估虚高 83.7 vs 62.1）。
// 静态档案（8层/语义维度/批判跳跃，outputs/user-*.json）仍含全部会话——provenance 诚实标注。
const sortedPairs = opts.pairs.slice().sort((a, b) => (a.ts || 0) - (b.ts || 0));
const splitAt = Math.floor(sortedPairs.length * opts.splitRatio);
const profileCutoffTs = sortedPairs[splitAt - 1] && Number.isFinite(sortedPairs[splitAt - 1].ts) ? sortedPairs[splitAt - 1].ts : null;
console.error(`[profile] 构建用户画像（${sessionsDir}）… train-only cutoffTs=${profileCutoffTs}（splitAt=${splitAt}/${sortedPairs.length}）`);
const userProfile = buildUserProfile(sessionsDir, { includeNested: true, cutoffTs: profileCutoffTs });
console.error(
	`[profile] l0=${userProfile.l0Entries.length} 维度=${userProfile.dimensions ? userProfile.dimensions.length : 0} 反应=${JSON.stringify(userProfile.reactionStats)} 领域=[${userProfile.dominantTopics.join(", ")}]`,
);
if (userProfile.cleanInfo) {
	console.error(
		`[profile] 清洗: 画像来源配对 ${userProfile.cleanInfo.total} → clean ${userProfile.cleanInfo.clean}（cleanRate=${userProfile.cleanInfo.cleanRate}，排除=${JSON.stringify(userProfile.cleanInfo.counts)}）`,
	);
	console.error(
		`[profile] 数据扩展: 画像来源(含 unobservable) ${userProfile.cleanInfo.total} vs 评估配对 ${pairs.length}（+${Math.max(0, userProfile.cleanInfo.total - pairs.length)}，画像用全部用户表达）`,
	);
}
// v24 provenance（诚实标注测量口径）：train-only 统计画像 + 全局静态档案的偏差声明
if (userProfile.provenance) {
	const p = userProfile.provenance;
	console.error(
		`[profile] provenance: trainOnly=${p.trainOnly}（trainN=${p.trainN} vs totalN=${p.totalN}）；静态档案（8层/维度/批判跳跃）仍基于全部会话——评估含其文本的会话时存在残余同源偏差`,
	);
}
opts.userProfile = userProfile;
// 种子证据（per-user 化）：从 per-user 种子文件读取（该用户的全局指令/显式声明派生的 L0 证据）。
// 优先级：--seed <file> 显式指定 > outputs/user-seed-signals.json（per-user 管线产物）> 无种子（冷启动）。
// 种子文件由 per-user 管线生成（当前用户实例 = outputs/user-seed-signals.json），代码不硬编码任何用户特征。
let seedSignals = [];
const seedCandidates = [];
if (seedFile) seedCandidates.push(seedFile);
seedCandidates.push(path.join(outDir, "user-seed-signals.json"));
for (const f of seedCandidates) {
	if (fs.existsSync(f)) {
		try {
			const arr = JSON.parse(fs.readFileSync(f, "utf8"));
			if (Array.isArray(arr) && arr.length) {
				seedSignals = arr;
				console.error(`[seed] 载入 ${seedSignals.length} 条种子证据（per-user: ${f}）`);
			}
			break;
		} catch {
			/* 损坏则试下一候选 */
		}
	}
}
opts.seedSignals = seedSignals;
// v15：惯用句式学习（从语料统计用户高频固定句式，producer 场景命中 → 预测方向）
{
	const { learnPhrasesFromFile } = require("./src/phrases");
	const learned = learnPhrasesFromFile(corpusFile);
	if (learned.length) {
		opts.phrases = learned;
		console.error(`[phrases] 语料确证句式 ${learned.length} 类: ${learned.map((x) => `${x.id}×${x.count}`).join(", ")}`);
	}
}
if (judgeMode) opts.emitJudgeInput = judgeInput;
if (predictMode) opts.emitPredictInput = predictInput;
if (predictOutput) opts.predictOutput = predictOutput;
const result = runBacktest(opts);
console.log(JSON.stringify(result, null, 2));

if (judgeMode) {
	if (result.error) {
		console.error(`[judge] FAILED: ${result.error}`);
	} else {
		// 锚点版本标记（judge 协议稳定化：指标跨轮比较必须同锚点版本）
		const { ANCHOR_VERSION } = require("./src/judge-anchors");
		console.error(`[judge] anchorVersion=${ANCHOR_VERSION}`);
		console.error(
			`[judge] wrote ${result.judgeInputCount} pairs -> ${judgeInput}（预计评判批次 ~${Math.ceil(result.judgeInputCount / 10)}，成本≤${result.judgeInputCount} 次评分）`,
		);
		// 验证组构成统计（供取样/成本预估）——与 runBacktest 内部一致：先时间序排序再切分
		const sortedPairs = pairs.slice().sort((a, b) => a.ts - b.ts);
		const dist = {};
		for (const p of sortedPairs.slice(
			Math.floor(sortedPairs.length * splitRatio),
		)) {
			dist[p.label] = (dist[p.label] || 0) + 1;
		}
		console.error(`[judge] 验证组标签分布: ${JSON.stringify(dist)}`);
	}
}
if (predictMode) {
	if (result.error) {
		console.error(`[predict] FAILED: ${result.error}`);
	} else {
		console.error(
			`[predict] wrote ${result.predictInputCount} pairs -> ${predictInput}（预计预测批次 ~${Math.ceil(result.predictInputCount / 10)}）`,
		);
		// 信息量维度分布统计（低/中/高 三段）
		if (result.predictInputPath && fs.existsSync(result.predictInputPath)) {
			const rows = fs
				.readFileSync(result.predictInputPath, "utf8")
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
			const buckets = { low: 0, mid: 0, high: 0 };
			for (const r of rows) {
				const s = Number(r.infoScore);
				if (!Number.isFinite(s)) continue;
				if (s < 0.33) buckets.low += 1;
				else if (s < 0.66) buckets.mid += 1;
				else buckets.high += 1;
			}
			const avg =
				rows.length > 0
					? Math.round((rows.reduce((a, r) => a + (Number(r.infoScore) || 0), 0) / rows.length) * 100) / 100
					: 0;
			console.error(
				`[predict] 信息量分布: low(<0.33)=${buckets.low} mid(0.33-0.66)=${buckets.mid} high(>0.66)=${buckets.high} 均值=${avg} (n=${rows.length})`,
			);
			// RAG 相关历史命中率 + 平均检索数 + 激活维度层级分布（引用增强统计）
			let rhHit = 0,
				rhTotal = 0,
				dimCounts = { hub: 0, mid: 0, surface: 0, unknown: 0 },
				dimTotal = 0,
				p8Hit = 0;
			for (const r of rows) {
				rhTotal += 1;
				const rh = Array.isArray(r.relatedHistory) ? r.relatedHistory : r.relatedHistory ? String(r.relatedHistory).split("\n").filter((l) => l.includes("此前产出")) : [];
				if (rh.length > 0) rhHit += 1;
				try {
					const dl = typeof r.dimLayer === "string" ? JSON.parse(r.dimLayer) : r.dimLayer;
					if (dl && dl.layerMap) {
						dimTotal += 1;
						for (const k of ["hub", "mid", "surface", "unknown"]) {
							if (Array.isArray(dl.layerMap[k])) dimCounts[k] += dl.layerMap[k].length;
						}
					}
				} catch {
					/* 解析失败不计 */
				}
				if (r.profile8L) p8Hit += 1;
			}
			console.error(
				`[predict] RAG: 命中率=${rhTotal ? Math.round((rhHit / rhTotal) * 1000) / 10 : 0}% (${rhHit}/${rhTotal}) | 8层画像注入=${p8Hit}/${rhTotal} | 激活维度层分布 hub=${dimCounts.hub} mid=${dimCounts.mid} surface=${dimCounts.surface} unknown=${dimCounts.unknown} (有标注行=${dimTotal})`,
			);
			// 跳跃推理链命中统计（per-user 档案，发散跳跃拆解为推理链维度）
			let jcHit = 0, jcTotal = 0;
			const jcTypes = {};
			for (const r of rows) {
				jcTotal += 1;
				let jc = [];
				try {
					jc =
						typeof r.jumpChains === "string"
							? JSON.parse(r.jumpChains)
							: Array.isArray(r.jumpChains)
								? r.jumpChains
								: [];
				} catch {
					jc = [];
				}
				if (jc.length > 0) {
					jcHit += 1;
					for (const j of jc) jcTypes[j.jumpType] = (jcTypes[j.jumpType] || 0) + 1;
				}
			}
			console.error(
				`[predict] jumpChains: 命中率=${jcTotal ? Math.round((jcHit / jcTotal) * 1000) / 10 : 0}% (${jcHit}/${jcTotal}) 类型=${JSON.stringify(jcTypes)}`,
			);
			// directCmdHint / questionHint 分布（v8 收紧后监控：质问抑制是否生效）
			let dcHit = 0, qhHit = 0;
			for (const r of rows) {
				if (r.directCmdHint) dcHit += 1;
				if (r.questionHint) qhHit += 1;
			}
			console.error(
				`[predict] directCmdHint=${dcHit}/${rows.length} questionHint=${qhHit}/${rows.length}（v8：质问信号抑制执行指令判定）`,
			);
			// 置信度校准：acceptPrior 分布（批判-发散思维建模）
			const priors = rows
				.map((r) => Number(r.acceptPrior))
				.filter((v) => Number.isFinite(v));
			if (priors.length > 0) {
				const mean = Math.round((priors.reduce((a, b) => a + b, 0) / priors.length) * 100) / 100;
				const min = Math.min(...priors);
				const max = Math.max(...priors);
				const low = priors.filter((v) => v < 0.3).length;
				const high = priors.filter((v) => v >= 0.4).length;
				const sample = rows.find((r) => Number.isFinite(Number(r.acceptPrior)));
				console.error(
					`[predict] acceptPrior 分布: 均值=${mean} min=${min} max=${max} low(<0.3)=${low} high(>=0.4)=${high} (n=${priors.length})`,
				);
				if (sample && sample.thinkingProfile) {
					console.error(`[predict] thinkingProfile 样本: ${sample.thinkingProfile}`);
				}
			}
		}
		// 行大小统计（瘦身监控：subagent 流中断源于行过大，目标 avg ≤3KB / max ≤3.5KB）
		if (fs.existsSync(predictInput)) {
			const raw = fs.readFileSync(predictInput, "utf8");
			const sizes = raw.split("\n").filter((l) => l.trim()).map((l) => l.length);
			if (sizes.length > 0) {
				const avg = Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length);
				const mx = Math.max(...sizes);
				console.error(`[predict] 行大小: 平均=${avg} 最大=${mx} (n=${sizes.length}，目标 avg≤3KB/max≤3.5KB)`);
			}
		}
	}
}
if (predictOutput) {
	if (result.error) {
		console.error(`[predict-output] FAILED: ${result.error}`);
	} else {
		console.error(
			`[predict-output] LLM 机械比对（仅展示）: llmAccuracy=${result.llmAccuracy} llmPassAcc=${result.llmPassAcc} llmAdvGuidAcc=${result.llmAdvGuidAcc} (obs=${result.llmObserved} passN=${result.llmPassN} advGuidN=${result.llmAdvGuidN} missing=${result.llmMissing})`,
		);
	}
}
