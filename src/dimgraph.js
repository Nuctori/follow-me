/**
 * 提灯 v0.1 — 数据驱动维度层级（用户决策：不预设层级模板，从真实数据推导）
 *
 * 层级不是预设模板（如"冰山 8 层"），而是语料中维度共现结构的涌现：
 *   1. buildCooccurrenceGraph：用户消息 → 维度 keywords 匹配激活 → 同消息共现边 → 图
 *   2. inferLayers：加权度中心性 → hub（基础维度，支撑多场景）/ surface（表层场景）/ mid
 *   3. propagateFragment：新文本沿强共现边 BFS 传播，弱边 = 撞墙（信息不足，停止加深）
 * 零依赖纯函数，供回测/预测输入增强/在线运行时复用。
 */
const fs = require("fs");
const path = require("path");

/** 维度 keywords 命中 → 激活维度名列表（任一 keyword 命中即激活） */
function activateDims(text, dimensions) {
	const active = [];
	for (const d of dimensions || []) {
		const kws = d.keywords || d.words || [];
		if (kws.some((k) => String(text || "").includes(k))) active.push(d.name || d);
	}
	return active;
}

/**
 * 构建维度共现图（数据驱动层级 Phase 2）
 * @param {string[]} corpusLines 用户消息（每行一条）
 * @param {Array} dimensions [{name, keywords|words, coverage?, reactionPattern?}]
 * @param {object} [opts] {minActive=2 激活次数过滤（死维度不进图）}
 * @returns {{nodes:Array, edges:Array, stats:object}}
 *   nodes: {name, activeCount, coverage, keywords}
 *   edges: {from, to, cooccurCount, strength=cooccur/min(activeCount)}（强度归一化）
 *   stats: {linesScanned, avgActivePerLine, graphDensity, topCentralNames}
 */
function buildCooccurrenceGraph(corpusLines, dimensions, opts = {}) {
	const minActive = opts.minActive ?? 2;
	const dims = (dimensions || []).filter((d) => d && (d.keywords || d.words));
	const activeCount = new Map();
	const cooccur = new Map();
	const key = (a, b) => (a < b ? a + "\u0000" + b : b + "\u0000" + a);
	let linesScanned = 0;
	let totalActive = 0;
	for (const line of corpusLines || []) {
		const t = String(line || "").trim();
		if (!t) continue;
		linesScanned += 1;
		const act = activateDims(t, dims);
		if (!act.length) continue;
		totalActive += act.length;
		for (const d of act) activeCount.set(d, (activeCount.get(d) || 0) + 1);
		for (let i = 0; i < act.length; i++)
			for (let j = i + 1; j < act.length; j++) {
				const k = key(act[i], act[j]);
				cooccur.set(k, (cooccur.get(k) || 0) + 1);
			}
	}
	const nodes = [];
	for (const [name, n] of activeCount) {
		if (n < minActive) continue;
		const d = dims.find((x) => (x.name || x) === name) || {};
		nodes.push({
			name,
			activeCount: n,
			coverage: Math.round((n / Math.max(1, linesScanned)) * 1000) / 1000,
			keywords: (d.keywords || d.words || []).slice(0, 8),
		});
	}
	const nameSet = new Set(nodes.map((x) => x.name));
	const edges = [];
	for (const [k, cnt] of cooccur) {
		const [a, b] = k.split("\u0000");
		if (!nameSet.has(a) || !nameSet.has(b)) continue;
		const ca = activeCount.get(a) || 0;
		const cb = activeCount.get(b) || 0;
		edges.push({
			from: a,
			to: b,
			cooccurCount: cnt,
			strength: Math.round((cnt / Math.max(1, Math.min(ca, cb))) * 1000) / 1000,
		});
	}
	edges.sort((x, y) => y.strength - x.strength || y.cooccurCount - x.cooccurCount);
	// 加权度中心性
	const weightedDeg = new Map();
	for (const n of nodes) weightedDeg.set(n.name, 0);
	for (const e of edges) {
		weightedDeg.set(e.from, weightedDeg.get(e.from) + e.strength);
		weightedDeg.set(e.to, weightedDeg.get(e.to) + e.strength);
	}
	const topCentral = [...weightedDeg.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 5)
		.map(([name, w]) => `${name}(${Math.round(w * 100) / 100})`);
	return {
		nodes,
		edges,
		stats: {
			linesScanned,
			avgActivePerLine: linesScanned ? Math.round((totalActive / linesScanned) * 100) / 100 : 0,
			graphDensity: nodes.length ? Math.round((edges.length / Math.max(1, nodes.length)) * 100) / 100 : 0,
			topCentralNames: topCentral,
		},
	};
}

/**
 * 图论层级标注（不预设层数，从数据涌现）：
 * 加权度 ≥ P75（且 >0）= hub 基础维度；加权度 ≤ P25 = surface 表层维度；其余 mid。
 * @param {object} graph buildCooccurrenceGraph 输出
 * @param {object} [opts] {hubPct=0.75, surfacePct=0.25}
 */
function inferLayers(graph, opts = {}) {
	const hubPct = opts.hubPct ?? 0.75;
	const surfacePct = opts.surfacePct ?? 0.25;
	const nodes = graph.nodes || [];
	if (!nodes.length)
		return { hubDims: [], midDims: [], surfaceDims: [], stats: { quantiles: { hubThreshold: 0, surfaceThreshold: 0 } } };
	const wdeg = new Map();
	for (const n of nodes) wdeg.set(n.name, 0);
	for (const e of graph.edges || []) {
		wdeg.set(e.from, wdeg.get(e.from) + e.strength);
		wdeg.set(e.to, wdeg.get(e.to) + e.strength);
	}
	const entries = nodes.map((n) => ({ name: n.name, wdeg: wdeg.get(n.name) || 0, coverage: n.coverage || 0 }));
	entries.sort((a, b) => b.wdeg - a.wdeg);
	const quantile = (arr, p) => {
		if (!arr.length) return 0;
		const sorted = [...arr].sort((a, b) => a - b);
		return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
	};
	const degs = entries.map((x) => x.wdeg);
	const hubT = quantile(degs, hubPct);
	const surfT = quantile(degs, surfacePct);
	const hubDims = [];
	const midDims = [];
	const surfaceDims = [];
	for (const x of entries) {
		if (x.wdeg >= hubT && x.wdeg > 0) hubDims.push(x.name);
		else if (x.wdeg <= surfT) surfaceDims.push(x.name);
		else midDims.push(x.name);
	}
	return {
		hubDims,
		midDims,
		surfaceDims,
		stats: { quantiles: { hubThreshold: Math.round(hubT * 1000) / 1000, surfaceThreshold: Math.round(surfT * 1000) / 1000 } },
	};
}

/**
 * 沿图传播：从文本命中的维度出发 BFS，只沿 strength ≥ minStrength 的边传播，
 * 弱边 = 撞墙（信息不足停止加深）。返回传播路径与撞墙深度。
 * @param {string} text 新文本/片段
 * @param {object} graph
 * @param {object} [opts] {minStrength=0.15, maxDepth=5}
 * @returns {{startDims:string[], path:Array<[dim, depth]>, walledAt:number, reachedDims:string[]}}
 */
function propagateFragment(text, graph, opts = {}) {
	const minStrength = opts.minStrength ?? 0.15;
	const maxDepth = opts.maxDepth ?? 5;
	const startDims = activateDims(text, (graph.nodes || []).map((n) => ({ name: n.name, keywords: n.keywords || [] })));
	// 邻接表（无向，只保留可传播的强边）
	const adj = new Map();
	for (const e of graph.edges || []) {
		if (e.strength < minStrength) continue;
		if (!adj.has(e.from)) adj.set(e.from, []);
		if (!adj.has(e.to)) adj.set(e.to, []);
		adj.get(e.from).push({ to: e.to, strength: e.strength });
		adj.get(e.to).push({ to: e.from, strength: e.strength });
	}
	const reached = new Set(startDims);
	const path = startDims.map((d) => [d, 0]);
	let frontier = startDims;
	let depth = 0;
	let walledAt = 0;
	while (frontier.length && depth < maxDepth) {
		const next = [];
		for (const d of frontier) {
			for (const nb of adj.get(d) || []) {
				if (reached.has(nb.to)) continue;
				reached.add(nb.to);
				path.push([nb.to, depth + 1]);
				next.push(nb.to);
			}
		}
		depth += 1;
		if (next.length === 0) {
			walledAt = depth;
			break;
		}
		frontier = next;
	}
	if (walledAt === 0) walledAt = depth;
	return { startDims, path, walledAt, reachedDims: [...reached] };
}

/** 读取语义维度档案（容错，供图构建；与 backtest.loadSemanticDimensions 同路径） */
function loadSemanticDimensions() {
	const candidates = [
		path.join(process.cwd(), "outputs", "user-dimensions-llm.json"),
		path.join(__dirname, "..", "outputs", "user-dimensions-llm.json"),
	];
	for (const f of candidates) {
		if (!fs.existsSync(f)) continue;
		try {
			const arr = JSON.parse(fs.readFileSync(f, "utf8"));
			if (Array.isArray(arr)) return arr;
		} catch {
			/* 损坏则忽略，走下一候选 */
		}
	}
	return [];
}

module.exports = { buildCooccurrenceGraph, inferLayers, propagateFragment, activateDims, loadSemanticDimensions };
