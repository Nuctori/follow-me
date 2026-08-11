// 提灯 — 惯用句式学习（phrases.js，v15）
// 用户固定句式（从语料统计频率 + producer 场景触发方向）：
// 修复 78139af1 类：用户惯用验收句式"交叉审计是否足够简单优雅完备，然后发布"被预测误读为技术追问。
// 零依赖纯函数，可测。
const fs = require("fs");

/** 句式模式表：pattern 在用户回复语料中统计频率；scene 在 producer 文本中触发 */
const PHRASE_PATTERNS = [
	{
		id: "audit-simplicity",
		direction: "minor-change",
		pattern: /交叉审计.{0,24}简单优雅完备|简单优雅完备|足够内敛|正确内聚最简|足够简单优雅/,
		scene: /完成|总结|收尾|发布|交付|审计|验收|还原/,
		hint: "惯用验收句式：要求'交叉审计是否足够简单优雅完备'（先审后发）→ 预测 minor-change（审计检查+发布指令），非技术追问",
	},
	{
		id: "dont-lazy",
		direction: "minor-change",
		pattern: /别偷懒|不要偷懒|完整还原/,
		scene: /完成|实现|还原|总结|收尾/,
		hint: "惯用指令句式：'别偷懒，完整还原'（要求完整实现而非摘要）→ 预测 minor-change（要求补全）",
	},
	{
		id: "by-the-way",
		direction: "major-change",
		pattern: /^对了[，,]/,
		scene: null, // 无场景限制：总是可能转折引入新关切
		hint: "惯用转折句式：'对了，…' 引入新关切/新指令 → 预测 major-change（话题跳跃）或新指令",
	},
	{
		id: "adopt-recommend",
		direction: "accept",
		pattern: /好[，,]?\s*(按|用|就|照|按你)|按照你推荐的做|就用这个方案/,
		scene: /方案|建议|推荐|结论|计划/,
		hint: "惯用采纳句式：'好，按照你推荐的做/用这个方案' → 预测 accept（采纳方案）",
	},
	{
		id: "continue-until",
		direction: "minor-change",
		pattern: /继续.{0,24}直到|直到.{0,16}为止|继续.{0,16}剩下|有解的.{0,16}无解/,
		scene: /剩余|清单|完成|继续|迭代/,
		hint: "惯用持续指令：'继续…直到…'（迭代到收敛条件）→ 预测 minor-change（继续执行指令）",
	},
	{
		id: "subagent-audit",
		direction: "minor-change",
		pattern: /开个\s*subagent|开\s*subagent|并行交叉审计|开一个结对|结对.{0,12}审计/,
		scene: /审计|验证|检查|完成|实现|总结/,
		hint: "惯用委派句式：'开个 subagent 并行交叉审计'（委派审计）→ 预测 minor-change（审计请求+修问题）",
	},
	{
		id: "ask-recommend",
		direction: "guidance",
		pattern: /你推荐呢|你觉得呢|你呢\s*[？?]|你建议|推荐哪个/,
		scene: /方案|选项|对比|选择|候选|推荐/,
		hint: "惯用征询句式：'你推荐呢？'（询问建议）→ 预测 guidance（追问推荐）",
	},
	{
		id: "why-question",
		direction: "guidance",
		pattern: /为什么|为何/,
		scene: null,
		hint: "惯用质疑句式：'为什么…？' → 预测 guidance（追问原因/质问）",
	},
	{
		id: "readiness-gap",
		direction: "guidance",
		pattern: /距离发布|还差什么|生产就绪|能不能发布|可以发布了吗|发布了吗/,
		scene: /完成|发布|交付|收尾|总结/,
		hint: "惯用就绪检查句式：'距离发布还差什么？' → 预测 guidance（追问就绪差距）",
	},
	{
		id: "retry-continue",
		direction: "accept",
		pattern: /卡了\s*继续|网络卡了|继续下一批/,
		scene: null,
		hint: "惯用恢复句式：'卡了 继续'（网络中断后恢复）→ 预测 accept（继续执行）",
	},
];

/**
 * 从用户回复语料统计句式频率。
 * @param {string[]|string} corpusLines 用户回复行数组或文本
 * @returns {Array<{id:string, direction:string, count:number, hint:string}>} 按 count 降序
 */
function learnPhrases(corpusLines) {
	const text = Array.isArray(corpusLines) ? corpusLines.join("\n") : String(corpusLines || "");
	return PHRASE_PATTERNS.map((p) => {
		// matchAll 需要全局正则（clone 补 g flag，不污染原表）
		const re = new RegExp(p.pattern.source, p.pattern.flags.includes("g") ? p.pattern.flags : p.pattern.flags + "g");
		let count = 0;
		for (const _m of text.matchAll(re)) count += 1;
		return { id: p.id, direction: p.direction, count, hint: p.hint };
	})
		.filter((x) => x.count > 0)
		.sort((a, b) => b.count - a.count);
}

/**
 * 从文件加载语料并学习句式（供 emitPredictInput 使用）。
 * @param {string} corpusFile
 * @returns {Array<{id:string, direction:string, count:number, hint:string}>}
 */
function learnPhrasesFromFile(corpusFile) {
	if (!fs.existsSync(corpusFile)) return [];
	const text = fs.readFileSync(corpusFile, "utf8");
	return learnPhrases(text);
}

/**
 * producer 场景触发句式匹配（仅在语料中确证过的句式才命中，防拍脑袋）。
 * @param {string} producerText 代理产出文本
 * @param {Array<{id:string,direction:string,count:number,hint:string}>} phrases learnPhrases 结果
 * @param {object} [opts]
 * @param {number} [opts.minCount=2] 句式最低语料出现次数
 * @returns {Array<{id:string,direction:string,count:number,hint:string}>}
 */
function matchPhrases(producerText, phrases, opts = {}) {
	const s = String(producerText || "");
	if (!s || !Array.isArray(phrases) || phrases.length === 0) return [];
	const minCount = opts.minCount ?? 2;
	const out = [];
	for (const p of PHRASE_PATTERNS) {
		const learned = phrases.find((x) => x.id === p.id && x.count >= minCount);
		if (!learned) continue; // 语料未确证 → 不触发
		if (p.scene && !p.scene.test(s)) continue; // producer 场景不匹配 → 不触发
		out.push({ id: p.id, direction: p.direction, count: learned.count, hint: p.hint });
	}
	return out.slice(0, 4);
}

module.exports = { PHRASE_PATTERNS, learnPhrases, learnPhrasesFromFile, matchPhrases };
