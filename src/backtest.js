/**
 * 提灯（Lantern）v0.1 — 离线回测（FR-20/NFR-02）
 * QA 配对 + walk-forward 80/20 + 基线（总猜 accept）+ Wilson 下界 + 定期重建模拟。
 * 不过拟合：模型只在数据组上构建/重建，验证组只评估。
 */
const fs = require("fs");
const path = require("path");
const { IntentStore } = require("./store");
const { extractQAPairs, extractSignals } = require("./extractor");
const { predict, isGap } = require("./predictor");
const { learnNaiveBayes, DEFAULT_TAU } = require("./classifier");
const { learnQuestionEIG, synthesizeConsistency } = require("./scoremath");
const { buildDimensions } = require("./dimensions");
const { computeInfoScore } = require("./infodim");
const { buildHistoryIndex, retrieveRelated } = require("./rag");
const { activateDims } = require("./dimgraph");
const { buildThinkingProfile, detectDirectCmd } = require("./calib");
const {
	jumpChainMatch,
	loadJumpProfile,
	loadCritiqueProfile,
	detectMetaJump,
	detectAdoptExec,
	detectContextJump,
	ADOPT_SHORT_CONFIRM,
	STRONG_CLOSE_WORDS,
} = require("./jumpchain");
const { detectBehaviorSwitch } = require("./switchdetect");
const {
	shouldStop,
	acceptanceChecksCovered,
	PREDICT_FRAME_EFFECTIVENESS,
} = require("./stopdetect");
const { matchPhrases } = require("./phrases");
const { loadSessionChain, summarizeSessionChain } = require("./chainify");
/**
 * LLM AI 维度：predict 推理框架（predict-input 的 predictFrame 字段）。
 * 指导预测器按三步推理：①画像维度激活 ②信息量评估 ③思维模拟预测。
 */
const PREDICT_FRAME = `预测边界规则（最高优先，违反即错位）：①预测对象 = 当前 producer（本轮产出）——预测用户会对'本轮产出'做出什么下一轮反应；②禁止复述/引用上一轮用户回应作为 predictedIntent 内容（若你的预测内容与 sessionContext 中任何一段[用户回应]雷同 = 预测错位，必须重写为对当前 producer 的直接预测）；③sessionContext 中的历史轮次仅用于参考'用户风格与反应模式'，绝不作为预测内容本身；④当 producer 与上一轮话题相关时，预测应聚焦'用户对当前产出新增内容/新状态的即时反应'，而非重复上一轮已发生的事。
推理框架（LLM AI 维度）：按三步推理后输出预测——①画像维度激活：识别与当前产出最相关的用户画像维度（见 profile8L/profileSummary/thinkingProfile/维度层级）并说明它们如何影响用户的反应；②信息量评估：基于 infoScore 与 infoComponents 判断当前输入信息是否充分——不充分时预测 guidance（追问）并说明缺什么信息；③思维模拟：站在该用户的思维模式上（见 thinkingProfile 与 jumpChains——用户可能的批判点与话题跳跃推理链）模拟他会如何反应（接受/小幅调整/方向调整/拒绝/追问），输出 intentCategory + confidence + predictedIntent（一句话） + basis（引用画像维度、跳跃链与信息量证据）。
置信度校准规则（通用机制，acceptPrior 为 per-user 数据统计估计）：accept 类预测 confidence 上限 = min(0.9, acceptPrior + 0.2)——除非 directCmdHint 非空（会话上下文检测到用户执行指令词，如'干/继续修/好，开始/全部一起'，用户正连续下达执行指令）：该场景用户倾向直接执行（accept/minor-change）而非追问，accept/minor-change 置信上限提高至 min(0.9, acceptPrior + 0.35)；直接下令类回复（'干 继续做'/'继续修'/'好，开始'）应预测 accept/minor-change 而非 guidance。questionHint 非空时（会话上下文或产出含质问句式：为什么/为何/能否/能不能/要不要/是否/吗/？等）该场景用户在质疑/追问/批判检查——必须预测 guidance 或 minor-change（批判检查），不得预测 accept；此时 directCmdHint 已被抑制，即使上下文含'好/开始'等词也以质问信号为准。除非当前产出有明确收口信号（验收清单全绿、用户已显式批准）才允许更高；guidance/批判检查类预测置信度不受此限。高置信 accept 必须同时满足：产出完整可验收 + 画像无批判性关切未响应 + acceptPrior 支撑，否则降为 partially-aligned 或 guidance 并暴露。
元层跳转优先规则（v11，最高优先级）：当 metaJump 字段非空时（producer/上下文命中元层跳转方向），用户高概率不顺着产出内容走，而是跳向这些方向——(a) method-critique：产出为设计/方案/框架/维度类 → 预测用户会批判方法论（'不能拍脑袋'、'维度要从真实数据推导'，质疑维度来源/推导依据），预测 guidance 或 major-change 批判；(b) process-challenge：含阻塞/等待/无法中断/为什么语境 → 预测用户质问工作流行为（'为什么阻塞等待'），预测 guidance 方向而非内容话题；(c) new-directive：产出为完成/总结/清单类 → 预测用户下达新指令/授权（预算/范围/新任务），预测 accept 接收+新指令 或 guidance 方向；(d) tool-operation：含 subagent/中断/查看/如何语境 → 预测用户转向工具操作疑问。
方向优先规则（v11）：无法可靠预测具体话题时（信息不足 infoScore low、或元层跳转风险高），预测 guidance（'用户会追问或转向新关切'）方向即可——不要硬猜具体 minor 修改话题（v10 教训：26 例 misaligned 中过半是'猜具体话题 vs 用户实际跳转'）；具体话题预测仅在 infoScore mid/high 且相关历史（relatedHistory）强相关时输出。
短接受识别（v11）：priorUserReaction/会话链显示用户有短确认习惯（'好'/'继续'/'，继续'）且当前产出无批判性关切时，accept/minor-change 置信可高于 acceptPrior 基线（用户短确认 = 放行，不应预测为追问）。
行为切换命中时，预测必须落在切换后的行为模式上，不得沿用上一轮的行为模式。
档案接受/委托条目三重门（v21，最高优先级）：档案中接受/委托类条目（长程自主委托/睡觉前长程委托声明/验收式短评 等）**仅作背景参考**，预测 accept 必须同时满足三重门——①强收口：产出完整可验收（验收清单全绿/CI 通过/无未决待办）；②无批判：产出无批判性关切未响应（测试覆盖/审计/优雅完备/精度/数学解 等关切已回应或产出不含此类主题）；③当前轮非问题语境：用户当前轮不是质问/追问/质疑语境（上下文无怎么/能否/为什么/吗/？等质问词）。三条件缺一 → 不得预测 accept，降为 guidance 或 partially-aligned 并暴露。
话题跳跃优先规则（v22，topic-jump 命中且无强批判时最高优先）：producer 为完成/解决/调研结论/修复完成类（完成/修复/解决/结论/收尾/最终/交付/收官等）且无强批判（无明确否定、无'为什么'产出自问、无方法批判命中）→ 用户高概率跳向全新话题（新库发现/新数据问题/产品之问/新方向）——预测 guidance（'用户会追问或跳向新关切'方向）并**必须给出 1-2 个最可能的具体跳转候选**（v23：格式'最可能为 X 或 Y'，X/Y 从 topicJumpCandidates 字段选取具体话题词，如'新库调研''相关数据问题'，带'基于用户历史 X 领域高频'依据）；绝不给出单一具体话题作硬预测；topicJumpCandidates 为空时预测 guidance 方向即可（信息缺失，暴露兜底）。`;

/** v22：topic-jump 命中时的候选方向提示（并入 predictFrame，供 LLM 生成候选跳转方向） */
/** v23：topic-jump 命中时的候选话题提示（并入 predictFrame，供 LLM 生成具体跳转候选） */
const PREDICT_FRAME_TOPIC_JUMP = `话题跳跃候选方向（topic-jump 命中时最高优先）：预测 guidance 方向的同时，必须给出 1-2 个最可能的具体跳转候选——格式："会跳向新关切，最可能为 X 或 Y（基于用户历史 X 领域高频）"；候选从 topicJumpCandidates 字段（用户历史高频话题域/相关历史主题）选取，X/Y 必须是具体话题词（如"新库调研""相关数据问题""流程质问"）而非泛泛描述；无法从候选识别具体话题时，预测 guidance 方向并说明缺失信息（暴露兜底）。`;

/**
 * v23：topic-jump 候选话题生成——从画像主导领域 + relatedHistory 主题提取具体跳转候选。
 * 目的：v22 只预测"会跳向新关切"方向（partially 多、mean 低），候选让 judge 判 partially→consistent。
 * @param {Array} related RAG 相关历史配对 [{producerSnippet,...}]
 * @param {Array<string>} dominantTopics 画像主导领域词 ["代码(341)",...]
 * @param {number} n 返回候选数
 * @returns {string} 逗号分隔的具体话题候选（空串 = 无可识别候选）
 */
function buildTopicJumpCandidates(related, dominantTopics, n = 5) {
	// 噪音 4-gram 过滤（无信息量组合，如"完成还原""进行内容"）
	const NOISE_GRAM =
		/完成|进行|内容|相关|部分|已经|需要|可以|这个|一个|还有|然后|因为|所以|如果|虽然|全部|没有|这里|目前|当前|问题|方法/;
	const freq = new Map();
	const count = (w, weight = 1) => {
		if (!w || w.length < 2) return;
		freq.set(w, (freq.get(w) || 0) + weight);
	};
	// 1. 画像主导领域词（用户历史高频话题域，权重 3——画像覆盖跨会话高频）
	for (const d of dominantTopics || []) {
		if (typeof d !== "string") continue;
		const word = d.replace(/\(\d+\)$/, "").trim();
		count(word, 3);
	}
	// 2. relatedHistory producer 摘要中的中文 4-gram（当前场景具体主题信号，噪音组合跳过）
	for (const r of related || []) {
		const cjk = String(r.producerSnippet || "").replace(
			/[^\u4e00-\u9fff]/g,
			"",
		);
		if (cjk.length >= 4) {
			for (let i = 0; i <= cjk.length - 4; i++) {
				const g = cjk.slice(i, i + 4);
				if (!NOISE_GRAM.test(g)) count(g, 1);
			}
		}
	}
	return [...freq.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, n)
		.map(([w]) => w)
		.join(", ");
}

/**
 * v27：痛点候选生成（方向+候选策略推广）——partially 45 中 topic 12 + granularity 15 的根因 =
 * 具体追问/批判点依赖用户对产出的具体观察（信息缺失），但痛点方向可预测。
 * 对任意追问/批判场景生成"最可能具体点候选"：
 *   (a) 批判档案 top 关切（critiqueType 关键词 × producer 命中 + triggerPattern 弱命中 + high 加权）取前 3；
 *   (b) relatedHistory 用户具体措辞（4-gram 去噪）补充最多 2 个；
 *   (c) 输出前 3 候选 + 来源标注（档案/用户历史措辞）。
 * 纯函数零依赖。候选为空 = 方向级 guidance（暴露兜底，不硬猜）。
 * @param {string} producer 当前产出
 * @param {Array<{critiqueType:string,strength?:string,triggerPattern?:string}>} [critiqueProfile] 批判档案（用户痛点）
 * @param {Array<{userReply?:string}>} [related] 相关历史配对
 * @returns {{painPoints:string[], phrases:string[], candidates:string, sourceNote:string}}
 */
function painPointCandidates(producer, critiqueProfile = [], related = []) {
	const text = String(producer || "");
	// 1. 批判档案关切相关性（critiqueType 分词组 × producer 命中 + triggerPattern 弱命中 + high 加权）
	const scored = [];
	for (const c of critiqueProfile || []) {
		const type = String((c && c.critiqueType) || "");
		if (!type) continue;
		const words = type
			.split(/[/、/]/)
			.map((w) => w.trim())
			.filter((w) => w && w.length >= 2);
		let score = 0;
		for (const w of words) {
			if (text.includes(w)) score += 3;
		}
		const trigger = String((c && c.triggerPattern) || "");
		if (trigger) {
			const triggerWords = trigger
				.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, " ")
				.split(/\s+/)
				.filter((w) => w.length >= 2);
			let trigHits = 0;
			for (const w of triggerWords) {
				if (text.includes(w)) trigHits += 1;
			}
			score += Math.min(trigHits, 2);
		}
		if (String((c && c.strength) || "").includes("high")) score += 1;
		scored.push({ type, score });
	}
	scored.sort((a, b) => b.score - a.score);
	const topConcerns = scored.slice(0, 3).filter((x) => x.score > 0);
	const painPoints = topConcerns.map((x) => x.type);
	// 2. relatedHistory 用户具体措辞补充（当前场景用户实际表达的关切短语，去噪 4-gram）
	const NOISE_PHRASE =
		/完成|进行|内容|相关|部分|已经|需要|可以|这个|一个|还有|然后|因为|所以|如果|虽然|全部|没有|这里|目前|当前|问题|方法|我们|你们|他们|还是|以及|或者|以及|继续|应该|是否|怎么|什么/;
	const freq = new Map();
	for (const r of related || []) {
		const reply = String((r && r.userReply) || "");
		const cjk = reply.replace(/[^\u4e00-\u9fff]/g, "");
		if (cjk.length >= 4) {
			for (let i = 0; i <= cjk.length - 4; i++) {
				const g = cjk.slice(i, i + 4);
				if (!NOISE_PHRASE.test(g)) freq.set(g, (freq.get(g) || 0) + 1);
			}
		}
	}
	const topPhrases = [...freq.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 2)
		.map(([g]) => g);
	// 3. 组装（前 3 候选：痛点优先，不足由历史措辞补位）
	const candidates = [...painPoints, ...topPhrases].slice(0, 3).join("、");
	const sourceNote =
		topConcerns.length && topPhrases.length
			? `候选来源：批判档案 ${topConcerns.length} 项 + 用户历史措辞(${topPhrases.join(" / ")})`
			: topConcerns.length
				? `候选来源：批判档案 ${topConcerns.length} 项`
				: topPhrases.length
					? `候选来源：用户历史措辞(${topPhrases.join(" / ")})`
					: "";
	return { painPoints, phrases: topPhrases, candidates, sourceNote };
}

/** Wilson score 下界（95%） */
function wilsonLower(p, n) {
	if (n === 0) return 0;
	const z = 1.96;
	const denom = 1 + (z * z) / n;
	const center = (p + (z * z) / (2 * n)) / denom;
	const margin =
		(z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
	return Math.max(0, center - margin);
}

/**
 * FR-22：LLM 预测类别 → 正则标签映射（机械比对仅展示，主指标 = judge 意图一致性）。
 * LLM 预测器类别：accept / minor-change / major-change / reject / guidance（追问/补充）。
 */
const CATEGORY_TO_LABEL = {
	accept: "accept",
	"minor-change": "minor-change",
	"major-change": "major-change",
	reject: "reject",
	guidance: "missing-info",
};
const VALID_CATEGORIES = new Set(Object.keys(CATEGORY_TO_LABEL));

/**
 * FR-21：读回 judge-output.jsonl（LLM 评判器产物）计算 NFR-02 主指标。
 * 扫描会话树递归提取 QA 配对（FR-20，FR-21 数据扩展）
 * 递归遍历 sessionsDir 下全部 *.jsonl（含嵌套 run-N 子代理会话，includeNested=true 默认）。
 * 跨文件去重 = 消息级 msgId（resume/fork 重复序列化保留原始事件 id）。
 * 绝不按内容/文本去重——同一用户对同一 topic 的多次真实回应（不同消息 id）必须全部保留。
 * 分层统计：root=根层平铺文件、topLevel=一层目录下平铺、nested=更深嵌套（run-N 子代理会话）。
 * @param {string} sessionsDir
 * @param {(fp:string)=>string} [sessionIdOf]
 * @param {object} [opts] {includeNested=true}
 */
function collectQAPairs(sessionsDir, sessionIdOf, opts = {}) {
	const includeNested = opts.includeNested !== false;
	const includeUnobservable = !!opts.includeUnobservable;
	const all = [];
	let badTotal = 0;
	const seen = new Set(); // 全局消息 id 去重（不绑 sessionId：resume 重复序列化在不同文件，sessionId 不同）
	const layerCounts = { root: 0, topLevel: 0, nested: 0 };
	const push = (p, layer) => {
		if (!p.msgId) return; // extractor 保证 msgId 必有（无 id 行有 fallback 指纹）
		if (!seen.has(p.msgId)) {
			seen.add(p.msgId);
			all.push(p);
			layerCounts[layer] = (layerCounts[layer] || 0) + 1;
		}
	};
	const walk = (dir, depth) => {
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of entries) {
			const fp = path.join(dir, ent.name);
			if (ent.isFile() && ent.name.endsWith(".jsonl")) {
				const layer =
					depth === 0 ? "root" : depth === 1 ? "topLevel" : "nested";
				const { pairs, badLines } = extractQAPairs(
					fp,
					sessionIdOf ? sessionIdOf(fp) : fp,
					{ includeUnobservable },
				);
				for (const q of pairs) push(q, layer);
				badTotal += badLines.length;
			} else if (ent.isDirectory() && includeNested) {
				walk(fp, depth + 1);
			}
		}
	};
	walk(sessionsDir, 0);
	return { pairs: all, badTotal, layerCounts };
}

/**
 * FR-22 补充：用户画像构建（充分建模——LLM 预测器的建模依据，模拟用户思维）。
 * 扫全部历史会话，输出描述性聚合画像。泄漏红线：画像不含任何"配对的具体标签结果"
 * （无逐对答案/无按配对 id 的标签）——只有全局聚合比例与风格统计。在线部署时用户模型
 * 就是建在所有历史上的，含验证组会话的画像构建等价于部署形态。
 * @param {string} sessionsDir
 * @param {object} [opts] {includeNested=true}
 * @returns {{l0Entries, reactionStats, styleNotes, dominantTopics, pairCount, badLines}}
 */
function buildUserProfile(sessionsDir, opts = {}) {
	const { pairs, badTotal } = collectQAPairs(sessionsDir, null, {
		includeNested: opts.includeNested !== false,
		includeUnobservable: opts.includeUnobservable !== false, // 画像构建默认用全部配对（含 unobservable 用户表达——扩训练数据）
	});
	// v24 train-only（测量可信度）：cutoffTs 只统计时间序切分点之前的配对（验证组会话不参与画像，
	// 消除同源偏差——此前画像含验证组会话文本，follow_me 会话评估虚高 83.7 vs 62.1）
	const cutoffTs = Number.isFinite(Number(opts.cutoffTs))
		? Number(opts.cutoffTs)
		: null;
	const trainPairs =
		cutoffTs != null ? pairs.filter((p) => !(p.ts >= cutoffTs)) : pairs;
	let profilePairs = trainPairs;
	let cleanInfo = null;
	if (!opts.skipClean) {
		const { cleanPairs } = require("./dataclean");
		const res = cleanPairs(trainPairs);
		profilePairs = res.clean;
		cleanInfo = {
			total: trainPairs.length,
			clean: res.clean.length,
			cleanRate: Math.round(res.cleanRate * 1000) / 1000,
			counts: res.counts,
		};
	}
	// 1. L0 品味条目：从用户回复提取信号（extractSignals），按 key 累积证据数
	const l0 = new Map();
	for (const p of profilePairs) {
		if (!p.reply || typeof p.reply !== "string") continue;
		const sigs = extractSignals({
			content: p.reply,
			ts: p.ts,
			sessionId: p.sessionId,
		});
		for (const s of sigs) {
			const cur = l0.get(s.key);
			if (cur) {
				cur.nEvidence += 1;
				cur.value = Math.max(cur.value, s.value);
			} else {
				l0.set(s.key, { key: s.key, value: s.value, nEvidence: 1 });
			}
		}
	}
	const l0Entries = [...l0.values()]
		.sort((a, b) => b.nEvidence - a.nEvidence)
		.slice(0, 15);
	// 2. 反应分布（描述性聚合，来自全部配对标签——非逐对答案）
	let accept = 0,
		guidance = 0,
		adversarial = 0,
		unobservable = 0;
	for (const p of profilePairs) {
		if (p.label === "accept") accept += 1;
		else if (p.label === "missing-info") guidance += 1;
		else if (["reject", "minor-change", "major-change"].includes(p.label))
			adversarial += 1;
		else unobservable += 1;
	}
	const n = profilePairs.length || 1;
	const reactionStats = {
		acceptRate: Math.round((accept / n) * 1000) / 1000,
		guidanceRate: Math.round((guidance / n) * 1000) / 1000,
		adversarialRate: Math.round((adversarial / n) * 1000) / 1000,
		unobservableRate: Math.round((unobservable / n) * 1000) / 1000,
		n: profilePairs.length,
	};
	// 3. 语言风格：短确认词率 / 提问率 / 指令性表达率 + 常用追问词
	const CONFIRM = new Set([
		"好",
		"可以",
		"ok",
		"OK",
		"对",
		"同意",
		"继续",
		"就这样",
		"开始",
		"批准",
		"采纳",
		"行",
		"好，开始",
	]);
	const INSTRUCTION = /^(请|帮我|把|需要|必须|要|不要|先|然后|对了)/;
	const QUESTION_WORDS = [
		"为什么",
		"怎么",
		"什么",
		"说明",
		"具体",
		"举例",
		"细节",
		"是否",
	];
	const questionWords = new Map();
	let confirmFreq = 0,
		questionFreq = 0,
		instructionFreq = 0,
		replies = 0;
	for (const p of profilePairs) {
		const r = (p.reply || "").trim();
		if (!r) continue;
		replies += 1;
		if (CONFIRM.has(r) || (r.length <= 4 && CONFIRM.has(r))) confirmFreq += 1;
		if (/[?？]/.test(r)) {
			questionFreq += 1;
			for (const w of QUESTION_WORDS)
				if (r.includes(w))
					questionWords.set(w, (questionWords.get(w) || 0) + 1);
		}
		if (INSTRUCTION.test(r)) instructionFreq += 1;
	}
	const styleNotes = {
		replies,
		confirmShortWordRate: replies
			? Math.round((confirmFreq / replies) * 1000) / 1000
			: 0,
		questionRate: replies
			? Math.round((questionFreq / replies) * 1000) / 1000
			: 0,
		instructionRate: replies
			? Math.round((instructionFreq / replies) * 1000) / 1000
			: 0,
		topQuestionWords: [...questionWords.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 5)
			.map(([w]) => w),
	};
	// 4. 主要领域词（producer + reply 高频领域词）
	const DOMAIN = [
		"代码",
		"插件",
		"建模",
		"审计",
		"测试",
		"重构",
		"优化",
		"部署",
		"配置",
		"数据",
		"设计",
		"文档",
		"脚本",
		"接口",
		"架构",
		"会话",
		"成本",
		"质量",
		"错误",
		"日志",
	];
	const topicCounts = new Map();
	for (const p of profilePairs) {
		const text = String(p.topic || "") + " " + String(p.reply || "");
		for (const w of DOMAIN)
			if (text.includes(w)) topicCounts.set(w, (topicCounts.get(w) || 0) + 1);
	}
	const dominantTopics = [...topicCounts.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 6)
		.map(([w, c]) => `${w}(${c})`);
	// 5. 自动维度发现（FR-23）：用户回复语料 → 启发式聚类维度（词云簇，不手动预设）
	const userReplies = profilePairs
		.map((p) => p.reply)
		.filter((r) => r && typeof r === "string" && r.trim().length >= 2);
	let dimensions = [];
	if (userReplies.length >= 8) {
		try {
			dimensions = buildDimensions(userReplies, {
				minClusters: 10,
				maxClusters: 40,
				maxClustersTop: 15,
			});
		} catch {
			dimensions = []; // 维度发现失败不阻断画像
		}
	}
	// v28 哲学接线：per-user 学习产物直接来自该用户语料（非任何预设档案）——
	// 分类器（对抗/引导主门）、EIG 表（追问必要性）、taste 映射（L0 证据 → 预测器可消费形态）。
	const nb = learnNaiveBayes(profilePairs);
	const eigTable = learnQuestionEIG(profilePairs);
	const taste = {};
	for (const e of l0Entries)
		taste[e.key] = { key: e.key, value: e.value, nEvidence: e.nEvidence };
	return {
		l0Entries,
		reactionStats,
		styleNotes,
		dominantTopics,
		dimensions,
		// v28：per-user 学习产物（nb/eigTable/taste 均只来自该用户自身语料）
		nb,
		eigTable,
		taste,
		pairCount: profilePairs.length,
		badLines: badTotal,
		cleanInfo,
		// v24 train-only provenance（诚实标注测量口径）：trainOnly=是否用切分点过滤、trainN/totalN=过滤前后配对数
		provenance: {
			trainOnly: cutoffTs != null,
			trainN: trainPairs.length,
			totalN: pairs.length,
			cutoffTs,
		},
	};
}

/** FR-22 补充：画像 → 紧凑文本摘要（predict-input 的 userModelSummary）。
 *  @param {boolean} [skipSemanticDims=false] v28：buildProfile 传 true——语义维度档案属显式补充通道，
 *  不在 opts 传入时不得混入摘要（防预设档案泄漏）；离线评估路径保持默认。 */
function summarizeUserProfile(profile, skipSemanticDims = false) {
	if (!profile) return "（无画像）";
	const parts = [];
	if (profile.l0Entries && profile.l0Entries.length) {
		parts.push(
			`L0品味: ${profile.l0Entries.map((e) => `${e.key}(v=${e.value},n=${e.nEvidence})`).join("; ")}`,
		);
	} else {
		parts.push("L0品味: 暂无");
	}
	const r = profile.reactionStats || {};
	if (profile.pairCount) {
		parts.push(
			`用户反应风格: accept=${r.acceptRate} 追问=${r.guidanceRate} 对抗=${r.adversarialRate} 未观测=${r.unobservableRate} (配对n=${profile.pairCount})`,
		);
	}
	const s = profile.styleNotes || {};
	if (s.replies) {
		parts.push(
			`语言风格: 短确认词率=${s.confirmShortWordRate} 提问率=${s.questionRate} 指令率=${s.instructionRate} 常用追问词=[${(s.topQuestionWords || []).join(",")}]`,
		);
	}
	if (profile.dominantTopics && profile.dominantTopics.length) {
		parts.push(`主要领域: ${profile.dominantTopics.join(", ")}`);
	}
	if (profile.dimensions && profile.dimensions.length) {
		parts.push(
			`自动维度: ${profile.dimensions
				.slice(0, 6)
				.map(
					(d) =>
						`${d.name}[${(d.words || []).slice(0, 4).join(" ")}](cov=${d.coverage})`,
				)
				.join("; ")}`,
		);
	}
	// FR-23 语义维度通道：LLM 从用户语料归纳的语义维度（若存在则并入画像）
	// v28：skipSemanticDims=true 时不并入（buildProfile 防预设档案泄漏）
	if (!skipSemanticDims) {
		const semDims = loadSemanticDimensions();
		if (semDims.length) {
			parts.push(
				`语义维度: ${semDims
					.slice(0, 12)
					.map((d) => `${d.name}(${d.description})`)
					.join(" | ")}`,
			);
		}
	}
	return parts.join(" | ");
}

/**
 * FR-23：读取 LLM 语义维度档案（outputs/user-dimensions-llm.json，容错：缺失/损坏返回空数组）
 * @returns {Array<{name, description, keywords, coverage, reactionPattern}>}
 */
function loadSemanticDimensions(file) {
	const candidates = file
		? [file]
		: [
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

/**
 * 8 层画像（outputs/user-8layer-profile.json：L1..L8 每层 pattern 数组）读取，容错。
 * @returns {object|null} {layers: {L1:[{name,strength,conf,description,example}],...}} 或 null
 */
function loadProfile8L(file) {
	const candidates = file
		? [file]
		: [
				path.join(process.cwd(), "outputs", "user-8layer-profile.json"),
				path.join(__dirname, "..", "outputs", "user-8layer-profile.json"),
			];
	for (const f of candidates) {
		if (!fs.existsSync(f)) continue;
		try {
			const obj = JSON.parse(fs.readFileSync(f, "utf8"));
			if (obj && obj.layers && typeof obj.layers === "object") return obj;
		} catch {
			/* 损坏则忽略 */
		}
	}
	return null;
}

/**
 * 8 层画像 → 紧凑摘要（predict-input 的 profile8L 字段）。
 * 相关性排序：条目 name/description 与 producer 或激活维度名子串包含 → 【相关】排前；
 * 每层取 top ≤2 条，格式 `L2【相关】:条目名(强度/conf)`。
 * @param {string} producer
 * @param {object|null} profile8
 * @param {string[]} activeDims 激活的语义维度名
 * @returns {string} 摘要文本（无画像返回空串）
 */
function summarizeProfile8L(producer, profile8, activeDims) {
	if (!profile8 || !profile8.layers) return "";
	const text = String(producer || "");
	const parts = [];
	for (const layer of ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"]) {
		// 兼容两种形态：layers.L1 = [pattern...]（数组）或 layers.L1 = {styleProfile: [pattern...]}（对象套数组）
		let items = profile8.layers[layer];
		if (items && !Array.isArray(items)) {
			items = Object.values(items).find((v) => Array.isArray(v)) || [];
		}
		if (!Array.isArray(items) || items.length === 0) continue;
		const scored = items.map((it) => {
			const name = String(it.name || "");
			const desc = String(it.description || "");
			const related =
				(text && name && text.includes(name)) ||
				(text &&
					desc &&
					text.length >= 8 &&
					desc.slice(0, 60).includes(text.slice(0, 8))) ||
				(Array.isArray(activeDims) &&
					activeDims.some((d) => name.includes(d) || (d && d.includes(name))));
			return { it, related };
		});
		scored.sort((a, b) => (b.related ? 1 : 0) - (a.related ? 1 : 0));
		for (const { it, related } of scored.slice(0, 2)) {
			parts.push(
				`${layer}${related ? "【相关】" : ""}:${it.name || ""}(${it.strength || "?"}/${it.conf ?? "?"})`,
			);
		}
	}
	return parts.join(" | ");
}

/**
 * 读取数据驱动维度图层级（outputs/dimension-graph.json）容错。
 * @returns {{hubDims:string[],midDims:string[],surfaceDims:string[]}|null}
 */
function loadDimGraphLayers(file) {
	const candidates = file
		? [file]
		: [
				path.join(process.cwd(), "outputs", "dimension-graph.json"),
				path.join(__dirname, "..", "outputs", "dimension-graph.json"),
			];
	for (const f of candidates) {
		if (!fs.existsSync(f)) continue;
		try {
			const obj = JSON.parse(fs.readFileSync(f, "utf8"));
			if (obj && obj.layers) return obj.layers;
		} catch {
			/* 损坏则忽略 */
		}
	}
	return null;
}

/**
 * 激活维度的层级标注（predict-input 的 dimLayer 字段）。
 * @param {string[]} activeDims activateDims 输出
 * @param {object|null} layers loadDimGraphLayers 输出
 * @returns {{activeDims:string[], layerMap:object, summary:string}}
 */
function buildDimLayer(activeDims, layers) {
	const layerMap = { hub: [], mid: [], surface: [], unknown: [] };
	const empty = { hubDims: [], midDims: [], surfaceDims: [] };
	const L = layers || empty;
	for (const d of activeDims || []) {
		if (L.hubDims && L.hubDims.includes(d)) layerMap.hub.push(d);
		else if (L.midDims && L.midDims.includes(d)) layerMap.mid.push(d);
		else if (L.surfaceDims && L.surfaceDims.includes(d))
			layerMap.surface.push(d);
		else layerMap.unknown.push(d);
	}
	const summary = `激活维度=${(activeDims || []).length} hub=${layerMap.hub.length} mid=${layerMap.mid.length} surface=${layerMap.surface.length} unknown=${layerMap.unknown.length}`;
	return { activeDims: activeDims || [], layerMap, summary };
}

/**
 * 结构化画像（USP 式：OF 客观事实 / SC 主观特征 / bigFive / values）读取。
 * 结构化画像（USP 式：OF 客观事实 / SC 主观特征 / bigFive / values）读取。
 * 文件 outputs/user-profile-structured.json 由 LLM 从语料样本提取（父会话执行）。
 * 容错：缺失/损坏返回 null。
 * @returns {object|null}
 */
function loadStructuredProfile() {
	const candidates = [
		path.join(process.cwd(), "outputs", "user-profile-structured.json"),
		path.join(__dirname, "..", "outputs", "user-profile-structured.json"),
	];
	for (const f of candidates) {
		if (!fs.existsSync(f)) continue;
		try {
			const obj = JSON.parse(fs.readFileSync(f, "utf8"));
			if (obj && typeof obj === "object") return obj;
		} catch {
			/* 损坏则忽略，走下一候选 */
		}
	}
	return null;
}

/**
 * 结构化画像 → 紧凑文本摘要（predict-input 的 profileSummary；不存在时回退 userModelSummary）。
 * 覆盖 OF/SC/bigFive/values 四段，长值截断 60 字符。
 * @param {object|null} sp
 * @returns {string|null} 无法摘要返回 null
 */
function summarizeStructuredProfile(sp) {
	if (!sp) return null;
	const fmt = (v) => {
		const s = typeof v === "string" ? v : JSON.stringify(v);
		return s && s.length > 60 ? s.slice(0, 60) + "…" : s;
	};
	const parts = [];
	for (const [layer, label] of [
		["OF", "客观事实(OF)"],
		["SC", "主观特征(SC)"],
		["bigFive", "大五人格"],
		["values", "价值观"],
	]) {
		const v = sp[layer];
		if (!v || typeof v !== "object" || Object.keys(v).length === 0) continue;
		parts.push(
			`${label}: ${Object.entries(v)
				.map(([k, val]) => `${k}=${fmt(val)}`)
				.join("; ")}`,
		);
	}
	return parts.length ? parts.join(" | ") : null;
}

/**
 * 自动选 tau（诊断修复轮：F-3 归一化 + 高 prior 桶使固定 tau=1.5 数学不可达——prior>0.67 时 LR=post/prior 恒 <1.5）。
 * 用 train 内部分割（前 80% 训练、后 20% 选 tau），walk-forward 合法——验证组永远最后用，严禁验证组调参。
 * 用 train 内部分割（前 80% 训练、后 20% 选 tau），walk-forward 合法——验证组永远最后用，严禁验证组调参。
 * 指标 = min(advGuidAcc, passAcc)：防单一桶过拟合（guidance 占多数时全猜 guidance 得高分但 pass 崩）。
 * tau 语义 = LR 门槛（后验/先验），必须 ≥1：LR<1 表示特征把该桶压到先验以下（特征反对），不应输出该桶——
 * 修复前扫描含 0.5..0.9（LR<1 也输出），guidance 先验 0.647 主导下恒输出 guidance（R-1 单模板退化的直接机制）。
 */
function selectTau(train, fallback) {
	const split = Math.floor(train.length * 0.8);
	const subTrain = train.slice(0, split);
	const subVal = train.slice(split);
	if (subVal.length < 10) return fallback;
	const nbSub = learnNaiveBayes(subTrain);
	let best = { tau: fallback, acc: -1 };
	for (const tau of [1.0, 1.2, 1.5, 2.0, 2.5]) {
		let advGuidC = 0,
			advGuidN = 0,
			passC = 0,
			passN = 0;
		for (const p of subVal) {
			if (p.label === "unobservable") continue;
			const pr = predict({
				topic: p.topic,
				store: {},
				evidenceCount: 999,
				now: p.ts,
				nb: nbSub,
				tau,
			});
			const hit = !isGap(pr.expectedChoice, p.label);
			if (p.label === "accept") {
				passN += 1;
				if (hit) passC += 1;
			} else {
				advGuidN += 1;
				if (hit) advGuidC += 1;
			}
		}
		const advGuidAcc = advGuidN > 0 ? advGuidC / advGuidN : 0;
		const passAcc = passN > 0 ? passC / passN : 0;
		const score = Math.min(advGuidAcc, passAcc);
		if (score > best.acc) best = { tau, acc: score };
	}
	return best.tau;
}

/**
 * walk-forward 回测
 * @param {object} opts {pairs, splitRatio=0.8, windowDays=30, windowSessions=50, seedSignals=[], modelFile=tmp}
 */
function runBacktest(opts) {
	const splitRatio = opts.splitRatio ?? 0.8;
	const windowDays = opts.windowDays ?? 30;
	const windowSessions = opts.windowSessions ?? 50;
	// 自动选 tau（train 内部分割，验证组不参与——严禁验证组调参）
	const classifyTau =
		opts.classifyTau ??
		(opts.pairs && opts.pairs.length > 0
			? selectTau(
					opts.pairs
						.slice()
						.sort((a, b) => (a.ts || 0) - (b.ts || 0))
						.slice(0, Math.floor(opts.pairs.length * splitRatio)),
					DEFAULT_TAU,
				)
			: DEFAULT_TAU);
	const pairs = opts.pairs.slice().sort((a, b) => a.ts - b.ts); // 时间序（防泄漏）
	if (pairs.length === 0) return { total: 0, error: "no QA pairs" };

	const splitAt = Math.floor(pairs.length * splitRatio);
	const train = pairs.slice(0, splitAt);
	const test = pairs.slice(splitAt);
	if (train.length === 0 || test.length === 0)
		return { total: pairs.length, error: "split empty" };
	// v24 train-only：cutoff = 最后一个 train 配对的 ts（验证组配对 ts >= cutoffTs——
	// 画像/链只统计 cutoffTs 之前的配对，消除同源偏差）
	const cutoffTs =
		train.length > 0 && Number.isFinite(train[train.length - 1].ts)
			? train[train.length - 1].ts
			: null;

	// 数据组：构建模型（种子证据 + 定期重建模拟 FR-19 + 对抗/引导分类器学习）
	const store = new IntentStore(
		opts.modelFile ||
			path.join(require("os").tmpdir(), `lantern-bt-${process.pid}.json`),
	);
	for (const s of opts.seedSignals || [])
		store.applySignal(s, train[0]?.ts ?? Date.now());
	// 分类器：仅在训练组学习（验证组只读，walk-forward 防泄漏）。粗特征 + Laplace，参数见 classifier.js
	const nb = learnNaiveBayes(train);
	// EIG 表（diag-math §1）：追问-答案条件分布，仅 train 段学习（防泄漏），原子写 outputs/question-eig-table.json
	const eigTable = learnQuestionEIG(train);
	if (opts.eigTableFile) {
		try {
			const tmp = `${opts.eigTableFile}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(eigTable));
			fs.renameSync(tmp, opts.eigTableFile);
		} catch (e) {
			/* 表写入失败不阻塞回测（评分侧冷启动全 EIG=0） */
		}
	}
	let rebuiltAt = 0;
	for (const p of train) {
		// 重建点模拟：窗口内（windowDays 天 / windowSessions 会话）信号累积 → 重建
		if (p.ts - rebuiltAt > windowDays * 86400000) {
			const windowSignals = [];
			for (const q of train)
				if (p.ts - q.ts <= windowDays * 86400000)
					windowSignals.push({
						signal: {
							type: "inferred",
							layer: "L0",
							key: "taste.rebuild",
							value: 0.5,
							confidence: 0.4,
							evidence: [
								{ type: "inferred", quote: "window", at: q.sessionId },
							],
							ts: q.ts,
						},
						ts: q.ts,
					});
			store.rebuild(windowSignals.slice(0, windowSessions), p.ts);
			rebuiltAt = p.ts;
		}
	}

	// 验证组：只评估（不过拟合）；会话状态跟踪（诊断修复轮 C：advSeen/guidSeen/stage 特征，无泄漏）
	let correct = 0;
	let last10Correct = 0;
	let observed = 0;
	let baselineCorrect = 0;
	const last10 = [];
	// 分层桶（NFR-02 对抗/引导主门；pass 受默认效应不作门）
	let advCorrect = 0,
		advN = 0,
		guidCorrect = 0,
		guidN = 0,
		passCorrect = 0,
		passN = 0;
	const sessTotal = {};
	for (const p of test)
		sessTotal[p.sessionId] = (sessTotal[p.sessionId] || 0) + 1;
	const sessState = new Map(); // sessionId -> {adv, guid, pass, idx}
	const adoptExecStat = { hit: 0, total: 0 }; // v13：adoptExecHint 命中率统计（emitPredictInput）
	const behaviorSwitchStat = { hit: 0, total: 0 }; // v17：行为切换检测命中率统计
	const topicJumpStat = { hit: 0, total: 0 }; // v22：topic-jump 话题跳跃检测命中率统计（emitPredictInput）
	const judgeLines = [];
	const unjudgeableIds = [];
	let judgeId = 0;
	// FR-22：predict 协议输入收集 + LLM 预测回读比对（机械比对仅展示）
	const predictLines = [];
	let pairCount = 0;
	const sessPairs = new Map(); // sessionId -> 此前配对（含 unobservable 的真实用户回应，交互风格上下文）
	const userModelSummary = opts.userProfile
		? summarizeUserProfile(opts.userProfile)
		: (() => {
				const t = store.load().taste || {};
				const keys = Object.keys(t);
				if (keys.length === 0) return "冷启动（无 L0 条目）";
				return keys
					.slice(0, 20)
					.map((k) => `${k}(v=${t[k].value},n=${t[k].nEvidence})`)
					.join("; ");
			})();
	// 核心维度升级（用户决策：信息量维度 + LLM AI 维度 + USP 式结构化画像）
	// - profileSummary：结构化画像（OF/SC/bigFive/values）摘要，不存在则回退 userModelSummary
	// - infoProfile：供 computeInfoScore 提取主题关键词（画像维度 + 语义维度），构建一次避免每对重读
	const structuredSummary = summarizeStructuredProfile(loadStructuredProfile());
	const infoProfile = {
		...(opts.userProfile || {}),
		semanticDims: loadSemanticDimensions(),
	};
	// RAG 相关历史检索（引用增强，用户决策 + 研究启发式 SeCom/PTKB）：
	// 索引只含数据组（train）配对——验证组 reply 是答案，检索到即泄漏。
	// 8 层画像 + 维度图层级（数据驱动）：producer 激活维度 → 相关层条目 + 层级标注。
	const ragIndex =
		opts.enableRag !== false ? buildHistoryIndex(train) : { docs: [] };
	const profile8 = loadProfile8L();
	const dimGraphLayers = loadDimGraphLayers();
	const semDimsForActivate = loadSemanticDimensions();
	// 置信度先验校准（用户决策：数据驱动 acceptPrior，非恒定 0.15）：
	// acceptPrior = 反应统计的可观测 accept 率（accept/(accept+guidance+adversarial)，≈0.3），
	// 无统计时默认 0.3；再按执行指令场景逐行提升（adjustAcceptPriorForDirectCmd）。
	const rs = (opts.userProfile && opts.userProfile.reactionStats) || null;
	let statsPrior = null;
	if (rs && typeof rs.acceptRate === "number") {
		const observed =
			rs.acceptRate + (rs.guidanceRate || 0) + (rs.adversarialRate || 0);
		if (observed > 0) statsPrior = rs.acceptRate / observed; // 可观测归一（unobservable 不稀释先验）
	}
	const acceptPrior =
		statsPrior != null && statsPrior > 0 && statsPrior <= 0.9
			? Math.min(0.6, Math.max(0.2, statsPrior))
			: 0.3;
	const thinkingProfile = buildThinkingProfile(profile8);
	// 跳跃推理链（per-user 档案）：全局加载一次，每行按 producer 匹配（发散跳跃拆解为推理链维度）
	const jumpProfile = loadJumpProfile();
	// v27：批判档案（用户痛点关切——painPointCandidates 候选来源；与 jumpProfile 同文件不同键）
	const critiqueProfile = loadCritiqueProfile();
	const chainsDir = opts.chainsDir || path.join(process.cwd(), "chains");
	const chainCache = new Map(); // sessionId|cutoff -> 链摘要（避免重复读文件）
	const chainSummaryOf = (sessionId, cutoff = null) => {
		if (!sessionId) return null;
		const key = `${sessionId}|${cutoff ?? ""}`;
		if (!chainCache.has(key)) {
			chainCache.set(
				key,
				summarizeSessionChain(
					loadSessionChain(sessionId, chainsDir),
					3,
					cutoff,
				),
			);
		}
		return chainCache.get(key);
	};
	let predictRows = null;
	let predictById = null;
	if (opts.predictOutput) {
		predictRows = readPredictOutput(opts.predictOutput, opts.emitPredictInput);
		predictById = predictRows && !predictRows.error ? predictRows.byId : null;
	}
	let llmCorrect = 0,
		llmObserved = 0,
		llmPassC = 0,
		llmPassN = 0,
		llmAdvGuidC = 0,
		llmAdvGuidN = 0;
	for (const p of test) {
		const st = sessState.get(p.sessionId) || {
			adv: 0,
			guid: 0,
			pass: 0,
			idx: 0,
		};
		const ctx = {
			advSeen: st.adv,
			guidSeen: st.guid,
			stage: st.idx / Math.max(1, sessTotal[p.sessionId] || 1),
		};
		st.idx += 1; // 配对序号推进（含 unobservable，stage 反映真实对话位置）
		// FR-22：会话交互风格上下文（本会话此前配对，含 unobservable 的真实用户回应；最多 3 个，producer/reply 各截断 150）
		// 边界标注（预测错位修复）：明确这些是历史轮次（上一轮等），仅作风格参考；预测对象 = 当前 producer 本轮内容
		const hist = sessPairs.get(p.sessionId) || [];
		const histStart = Math.max(0, hist.length - 2);
		const sessionContext = hist
			.slice(-2)
			.map(
				(h, i) =>
					`[轮 ${histStart + i + 1} 仅参考]\n[产出] ${String(h.topic || "").slice(0, 50)}\n[回应] ${String(h.reply || "").slice(0, 50)}`,
			)
			.join("\n");
		hist.push({ topic: p.topic, reply: p.reply });
		sessPairs.set(p.sessionId, hist);
		if (p.label === "unobservable") continue; // 无法判定不计（FR-17）
		const pairId = p.msgId || `pair-${++pairCount}`;
		const pr = predict({
			topic: p.topic,
			store,
			evidenceCount: store.evidenceCount(),
			now: p.ts,
			nb,
			tau: classifyTau,
			ctx,
		});
		if (opts.emitJudgeInput) {
			// 数据清洗（GIGO 修复）：predictedIntent 必须从 LLM predict-output 按 id 合并（judge 评判对象 = LLM 预测）。
			// 缺失预测标 MISSING_PREDICTION 且该行 unjudgeable——禁止用贝叶斯 pr.predictedIntent 生成单模板占位
			// （旧实现 105 行全'用户会追问或要求补充信息'即占位污染）。
			const replyTxt = String(p.reply || "").trim();
			const llmPred = predictById ? predictById.get(pairId) : null;
			const hasPrediction =
				!!llmPred && typeof llmPred.predictedIntent === "string";
			if (!replyTxt || !hasPrediction) {
				unjudgeableIds.push(pairId);
			} else {
				judgeId += 1;
				judgeLines.push(
					JSON.stringify({
						id: pairId,
						producer: String(p.topic || "").slice(0, 800),
						reply: String(p.reply || "").slice(0, 800),
						predictedIntent: llmPred.predictedIntent,
						intentCategory: llmPred.intentCategory || null,
						confidence: Number.isFinite(Number(llmPred.confidence))
							? Math.round(Number(llmPred.confidence) * 100) / 100
							: null,
						sessionId: p.sessionId,
						ts: p.ts,
					}),
				);
			}
		}
		// FR-22：predict-input 行（LLM 预测器输入：产出 + 会话上下文 + 用户模型摘要 + 会话内先验反应
		// + 核心维度升级：infoScore 信息量维度 + profileSummary 结构化画像 + predictFrame LLM-AI 推理框架
		// + RAG 相关历史（relatedHistory）+ 8 层画像相关层（profile8L）+ 激活维度层级（dimLayer））
		if (opts.emitPredictInput) {
			const info = computeInfoScore(String(p.topic || ""), infoProfile);
			// RAG 相关历史（引用增强）：此前类似场景下用户怎么反应——索引只含 train（无泄漏）
			const related = ragIndex
				? retrieveRelated(String(p.topic || ""), ragIndex, 3)
				: [];
			const activeDims = activateDims(
				String(p.topic || ""),
				semDimsForActivate,
			);
			const profile8Summary = summarizeProfile8L(
				String(p.topic || ""),
				profile8,
				activeDims,
			);
			const dimLayerInfo = buildDimLayer(activeDims, dimGraphLayers);
			// 跳跃推理链（per-user 档案）：producer 命中触发模式 → 预测可能的话题跳跃（发散跳跃拆解为推理链）
			const jumpChains = jumpChainMatch(String(p.topic || ""), jumpProfile, 3);
			// 会话链（用户决策：会话抽象成链，预测注入相关链供 AI 参考思维模式）：
			// sessionChain = 当前预测所在会话的链摘要；relatedChains = RAG 相关历史配对所在会话的思维链摘要
			// v24 train-only：cutoffTs 过滤段内未来（验证组会话链只含当前预测之前的段）
			const sessionChain =
				chainSummaryOf(p.sessionId, cutoffTs) || "本会话未抽象";
			const relatedChainParts = [];
			for (const r of related) {
				const cs = chainSummaryOf(r.sessionId, cutoffTs);
				if (cs) relatedChainParts.push(`[#${r.rank} 会话链] ${cs}`);
			}
			// 采纳执行模式（v13：采纳习惯学习 + 阈值放宽——v12 分析 adoptExecHint 16/107 太保守，
			// 用户'好，继续'/'列出了全部执行'类采纳+指令场景未识别；metaCritique 命中才阻止）
			const metaJump = detectMetaJump(
				String(p.topic || ""),
				sessionContext || "",
			);
			// v24：冒烟测试反馈（用户洞察——实现类产出 → 用户测试产物并反馈 bug，可预测流程模式；
			// metaJump 已含 smoke-test-feedback 类型，此布尔字段供统计与 PREDICT_FRAME 明确引用）
			const smokeTestHint = metaJump.some(
				(m) => m.type === "smoke-test-feedback",
			);
			// v23：topic-jump 候选话题（具体跳转候选——画像主导领域 + relatedHistory 主题；
			// 让预测从"会跳向新关切"方向升级为"方向 + 最可能的具体话题"，judge partially→consistent）
			const topicJumpCandidates = metaJump.some((m) => m.type === "topic-jump")
				? buildTopicJumpCandidates(
						related,
						opts.userProfile && opts.userProfile.dominantTopics,
					)
				: "";
			// v27：痛点候选（方向+候选策略推广——partially 45 中 topic 12 + granularity 15：
			// 具体追问/批判点依赖用户对产出的具体观察（信息缺失）但痛点方向可预测；
			// 具体追问/批判点依赖用户对产出的具体观察（信息缺失）但痛点方向可预测；
			// 对任意追问/批判场景生成最可能具体点候选，供 PREDICT_FRAME 引用）
			const painCands = painPointCandidates(
				String(p.topic || ""),
				critiqueProfile,
				related,
			);
			// v15：短确认习惯检测收紧——近因（会话上下文最后 120 字符）+ 独立词（'好'前后非中文/字母/数字，
			const ctxTail = (sessionContext || "").slice(-120);
			const confirmHabit = ADOPT_SHORT_CONFIRM.some((w) =>
				new RegExp(
					`(^|[^\\u4e00-\\u9fa5a-zA-Z0-9])${w}($|[^\\u4e00-\\u9fa5a-zA-Z0-9])`,
				).test(ctxTail),
			);
			const adoptExec = detectAdoptExec(
				String(p.topic || ""),
				sessionContext || "",
				{
					acceptSeen: st.pass,
					metaCritique: metaJump.some((m) => m.type === "method-critique"),
					confirmHabit,
				},
			);
			adoptExecStat.total += 1;
			if (adoptExec && adoptExec.hit) adoptExecStat.hit += 1;
			// 执行指令检测（directCmdHint，v8 收紧：质问信号/技术实现类产出抑制，防'为什么切换不了 max'等误判）：
			// 从会话上下文用户回应（全词表）+ 当前产出前部（强指令子集，防'发布/提交'等产出描述词误报）
			const directCmd = detectDirectCmd(
				sessionContext || "",
				String(p.topic || "").slice(0, 80),
			);
			const directCmdHint = directCmd.hit
				? `检测到执行指令词"${directCmd.word}"（会话上下文/产出显示用户正连续下达执行指令——该场景倾向直接执行 accept/minor-change 而非追问）`
				: "";
			// v11 回退：移除 v15 adoptPriority 仲裁——questionHint 直接由质问句式决定（软先验：
			// 质问信号存在即不得预测 accept；adoptExec 不再覆盖质问信号）
			const questionHint = directCmd.question
				? `检测到质问/追问句式（会话上下文或产出含"为什么/为何/能否/能不能/可不可以/要不要/是否/吗/呢/？"等——该语境用户在质疑/追问/批判检查，须预测 guidance 或 minor-change 批判检查，不得预测 accept）`
				: "";
			// 收口信号（v11 参考：置信度校准规则中'产出有明确收口信号才允许高置信 accept'的判据）
			const strongClose = STRONG_CLOSE_WORDS.some((w) =>
				String(p.topic || "").includes(w),
			);
			// v11 回退：contextJumpHint/phraseHints 不再作为强制方向信号输出
			// （检测函数保留，字段仅作参考提示，PREDICT_FRAME 无对应强制规则）
			const ctxJump = detectContextJump(
				String(p.topic || ""),
				sessionContext || "",
			);
			const contextJumpHintRef =
				ctxJump && ctxJump.hit ? `上下文跳跃：${ctxJump.basis}` : "";
			const phraseHits =
				opts.phrases && opts.phrases.length
					? matchPhrases(String(p.topic || ""), opts.phrases)
					: [];
			const phraseHintsRef = phraseHits.length
				? `惯用句式命中：${phraseHits.map((h) => `[${h.id}×${h.count}]${h.hint}`).join("；")}`
				: "";
			// v17：行为切换检测（锚点协议稳定测量下主要失分：accept-to-critique / blocked-query /
			// question-to-accept / sleep-delegate——用户行为模式轮次间切换，预测需落在切换后的模式上）
			const behaviorSwitch = detectBehaviorSwitch(
				String(p.topic || ""),
				sessionContext || "",
				{
					guidSeen: st.guid,
					acceptSeen: st.pass,
					advSeen: st.adv,
				},
				strongClose,
			);
			behaviorSwitchStat.total += 1;
			behaviorSwitchStat.total += 1;
			if (behaviorSwitch.hit) behaviorSwitchStat.hit += 1;
			// v25：停机判断（追问有效度①——该停就停：完整可验收 + 批判关切覆盖 + 无未决追问 → 预测收口不追问）
			const stopRes = shouldStop(
				String(p.topic || ""),
				opts.userProfile && opts.userProfile.critiqueProfile,
				{ guidSeen: st.guid, acceptSeen: st.pass },
			);
			// v26：验收检查点覆盖检测（用户收口前常驻检查：简单/优雅/完备/干净/收敛）——未覆盖 → 收口=接受+追加验收审计（minor）
			const accChecks = acceptanceChecksCovered(String(p.topic || ""));
			// v26：shouldStopHint 文本（独立计算，避免嵌套三元）——收口模式：预测 minor-change（接受+追加指令）
			let shouldStopText = "";
			if (stopRes.stop) {
				const accNote = accChecks.covered
					? "验收检查点已覆盖（简单/优雅/完备/干净/收敛）"
					: `验收检查点未覆盖（${accChecks.missing.slice(0, 5).join("、")}）——追加验收审计的 minor`;
				const priorNote =
					opts.userProfile &&
					opts.userProfile.reactionStats &&
					opts.userProfile.reactionStats.acceptRate > 0.35
						? "；用户历史纯收口倾向高，可预测 accept（置信≤0.35）"
						: "；用户历史收口常伴随追加指令，纯 accept 需强证据";
				shouldStopText = `该停（${String(stopRes.reason || "").slice(0, 40)}）→ 收口模式：预测 minor-change（接受+追加指令/验收审计）${accNote}${priorNote}`;
			} else if (stopRes.parts.unresolved.length) {
				shouldStopText = `未到停机：批判关切未响应（${stopRes.parts.unresolved.join("、")}）——追问应指向这些痛点方向`;
			} else if (stopRes.parts.pending) {
				shouldStopText =
					"未到停机：会话内连续追问未收口——预测用户继续追问/批判检查";
			}
			predictLines.push(
				JSON.stringify({
					id: pairId,
					producer: String(p.topic || "").slice(0, 180),
					sessionContext: sessionContext || "",
					sessionChain: String(sessionChain || "").slice(0, 130),
					relatedChains:
						relatedChainParts.slice(0, 1).join("\n").slice(0, 130) || "",
					relatedHistory: related.length
						? related
								.slice(0, 1)
								.map(
									(r) =>
										`[#${r.rank}] 产出: ${String(r.producerSnippet || "").slice(0, 80)}\n  回应: ${String(r.userReply || "").slice(0, 40)}`,
								)
								.join("\n")
						: "",
					profile8L: String(profile8Summary || "").slice(0, 160),
					dimLayer: JSON.stringify(dimLayerInfo).slice(0, 110),
					jumpChains: JSON.stringify(jumpChains).slice(0, 110),
					metaJump:
						JSON.stringify(metaJump.slice(0, 2).map((m) => m.type)).slice(
							0,
							60,
						) +
						JSON.stringify(
							metaJump
								.slice(0, 2)
								.map((m) => String(m.chain || "").slice(0, 40)),
						).slice(0, 50),
					smokeTestHint: smokeTestHint
						? `冒烟测试反馈（v24：实现/修复/构建类产出 → 用户测试产物并反馈 bug——预测 guidance/minor 方向）`
						: "",
					adoptExecHint:
						adoptExec && adoptExec.hit
							? `采纳执行：${String(adoptExec.basis).slice(0, 120)}`
							: "",
					userModelSummary: String(userModelSummary || "").slice(0, 240),
					profileSummary: String(
						structuredSummary || userModelSummary || "",
					).slice(0, 120),
					infoScore: info.score,
					infoComponents: info.components,
					infoEvidence: String(info.evidence || "").slice(0, 120),
					topicJumpCandidates: topicJumpCandidates
						? `若跳转最可能向：${topicJumpCandidates}`
						: "",
					painPointCandidates: painCands.candidates
						? `追问/批判方向候选：${painCands.candidates}（${painCands.sourceNote}）`
						: "",
					thinkingProfile: String(thinkingProfile || "").slice(0, 100),
					acceptPrior,
					directCmdHint: String(directCmdHint || "").slice(0, 150),
					questionHint: String(questionHint || "").slice(0, 150),
					contextJumpHint: String(contextJumpHintRef || "").slice(0, 150),
					phraseHints: String(phraseHintsRef || "").slice(0, 90),
					version: "v11-config",
					strongClose: strongClose ? "强收口" : "",
					shouldStopHint: shouldStopText,
					predictFrame: [
						metaJump.some((m) => m.type === "topic-jump")
							? `${PREDICT_FRAME.slice(0, 170)}\n${PREDICT_FRAME_TOPIC_JUMP}`
							: PREDICT_FRAME.slice(0, 170),
						painCands.candidates
							? `痛点候选（${painCands.sourceNote}）：${painCands.candidates}——追问/批判预测必须引用这些候选作为'最可能具体点'（Y 或 Z）`
							: "",
						PREDICT_FRAME_EFFECTIVENESS,
					]
						.join("\n")
						.slice(0, 460),
					behaviorSwitch: behaviorSwitch.hit
						? `${String(behaviorSwitch.switchType).slice(0, 60)}：${String(behaviorSwitch.evidence).slice(0, 100)}`
						: "",
					priorUserReaction: `advSeen=${st.adv},guidSeen=${st.guid},acceptSeen=${st.pass},stage=${(st.idx / Math.max(1, sessTotal[p.sessionId] || 1)).toFixed(2)}`,
					sessionId: String(p.sessionId || "")
						.split(/[\\\\/]/)
						.pop()
						.slice(0, 90),
					ts: p.ts,
				}),
			);
		}
		// FR-22：LLM 预测机械比对（仅展示不设门；主指标 = judge 意图一致性）
		if (predictById) {
			const prr = predictById.get(pairId);
			if (prr) {
				const cat = CATEGORY_TO_LABEL[prr.intentCategory];
				if (cat) {
					const lhit = cat === p.label;
					if (p.label !== "missing-info") {
						llmObserved += 1;
						if (lhit) llmCorrect += 1;
					}
					if (p.label === "accept") {
						llmPassN += 1;
						if (lhit) llmPassC += 1;
					} else {
						llmAdvGuidN += 1;
						if (lhit) llmAdvGuidC += 1;
					}
				}
			}
		}
		const hit = !isGap(pr.expectedChoice, p.label); // 机械类别比对（FR-04）
		if (p.label !== "missing-info") {
			if (hit) {
				correct += 1;
				last10Correct += 1;
			}
			observed += 1;
			if (p.label === "accept") baselineCorrect += 1; // 基线：总猜 accept
			last10.push(hit);
			if (last10.length > 10) {
				const shifted = last10.shift();
				if (shifted) last10Correct -= 1;
			}
		}
		// 分层口径（NFR-02）：对抗 = 用户推翻/修改；引导 = 追问/补充；pass = accept
		if (p.label === "accept") {
			if (hit) passCorrect += 1;
			passN += 1;
			st.pass += 1;
		} else if (p.label === "missing-info") {
			if (hit) guidCorrect += 1;
			guidN += 1;
			st.guid += 1; // 预测后才更新会话状态（模拟在线：选择发生后再学习）
		} else {
			if (hit) advCorrect += 1;
			advN += 1;
			st.adv += 1;
		}
		sessState.set(p.sessionId, st);
	}
	// FR-21：judge 输入落盘（验证组全部配对，judge 只读文本不依赖正则标签）
	if (opts.emitJudgeInput && judgeLines.length > 0) {
		try {
			fs.mkdirSync(path.dirname(opts.emitJudgeInput), { recursive: true });
			fs.writeFileSync(opts.emitJudgeInput, judgeLines.join("\n") + "\n");
		} catch (e) {
			return {
				total: pairs.length,
				error: `judge input write failed: $e.message`,
			};
		}
	}
	// FR-22：predict 输入落盘（LLM 预测器输入）
	if (opts.emitPredictInput && predictLines.length > 0) {
		try {
			fs.mkdirSync(path.dirname(opts.emitPredictInput), { recursive: true });
			fs.writeFileSync(opts.emitPredictInput, predictLines.join("\n") + "\n");
		} catch (e) {
			return {
				total: pairs.length,
				error: `predict input write failed: $e.message`,
			};
		}
	}
	if (observed === 0)
		return { total: pairs.length, error: "no observed test pairs" };

	const accuracy = correct / observed;
	const advGuidN = advN + guidN;
	const advGuidAcc = advGuidN > 0 ? (advCorrect + guidCorrect) / advGuidN : 0;
	// 主门：对抗+引导合并样本准确率 ≥ 0.5 且样本数 ≥ 20；不足 → 门挂起（不 pass 不 fail）
	let mainGate;
	if (advGuidN < 20)
		mainGate = {
			status: "suspended",
			acc: Math.round(advGuidAcc * 1000) / 1000,
			n: advGuidN,
		};
	else
		mainGate = {
			status: advGuidAcc >= 0.5 ? "passed" : "failed",
			acc: Math.round(advGuidAcc * 1000) / 1000,
			n: advGuidN,
		};
	return {
		total: pairs.length,
		train: train.length,
		test: test.length,
		observed,
		accuracy: Math.round(accuracy * 1000) / 1000,
		baseline: Math.round((baselineCorrect / observed) * 1000) / 1000,
		wilsonLower: Math.round(wilsonLower(accuracy, observed) * 1000) / 1000,
		last10Accuracy: Math.round((last10Correct / 10) * 1000) / 1000,
		// 分层信号准确率（NFR-02）
		adversarialAcc: advN ? Math.round((advCorrect / advN) * 1000) / 1000 : 0,
		adversarialN: advN,
		guidanceAcc: guidN ? Math.round((guidCorrect / guidN) * 1000) / 1000 : 0,
		guidanceN: guidN,
		passAcc: passN ? Math.round((passCorrect / passN) * 1000) / 1000 : 0,
		passN,
		mainGate,
		gates: {
			aboveBaseline: accuracy > baselineCorrect / observed,
			last10AtLeast60: last10Correct / 10 >= 0.6,
			wilsonLower: Math.round(wilsonLower(accuracy, observed) * 1000) / 1000,
		},
		badLines: opts.badLines ?? 0,
		// FR-21：judge 协议输出元信息
		judgeInputPath: opts.emitJudgeInput || null,
		judgeInputCount: opts.emitJudgeInput ? judgeLines.length : 0,
		unjudgeableCount: opts.emitJudgeInput ? unjudgeableIds.length : 0,
		unjudgeableIds,
		// FR-22：predict 协议输出元信息 + LLM 机械比对（仅展示）
		predictInputPath: opts.emitPredictInput || null,
		predictInputCount: opts.emitPredictInput ? predictLines.length : 0,
		llmAccuracy: llmObserved
			? Math.round((llmCorrect / llmObserved) * 1000) / 1000
			: null,
		llmPassAcc: llmPassN
			? Math.round((llmPassC / llmPassN) * 1000) / 1000
			: null,
		llmAdvGuidAcc: llmAdvGuidN
			? Math.round((llmAdvGuidC / llmAdvGuidN) * 1000) / 1000
			: null,
		llmObserved,
		llmPassN,
		llmAdvGuidN,
		llmMissing: predictRows ? predictRows.missing.length : 0,
		// v13：采纳执行模式命中率统计（emitPredictInput 时）
		adoptExecCount: opts.emitPredictInput ? adoptExecStat.hit : 0,
		adoptExecTotal: opts.emitPredictInput ? adoptExecStat.total : 0,
		// v17：行为切换检测命中率统计（emitPredictInput 时）
		behaviorSwitchHit: opts.emitPredictInput ? behaviorSwitchStat.hit : 0,
		behaviorSwitchTotal: opts.emitPredictInput ? behaviorSwitchStat.total : 0,
		// v22：topic-jump 话题跳跃检测命中率统计（emitPredictInput 时）
		topicJumpHit: opts.emitPredictInput ? topicJumpStat.hit : 0,
		topicJumpTotal: opts.emitPredictInput ? topicJumpStat.total : 0,
	};
}

/** NFR-02 门判定：主门（对抗/引导）+ 辅门（整体 vs 基线） */
function evaluateGates(result) {
	if (!result || result.error)
		return { pass: false, reason: result?.error || "no result" };
	const main = result.mainGate || {};
	let mainPass, mainReason;
	if (main.status === "suspended") {
		mainPass = false;
		mainReason = `样本不足，门挂起（n=$main.n<20）`;
	} else {
		mainPass = main.status === "passed";
		mainReason = `mainGate=${main.status}（acc=${main.acc}, n=${main.n}）`;
	}
	const auxPass = result.gates.aboveBaseline && result.gates.last10AtLeast60;
	const pass = mainPass && auxPass;
	return {
		pass,
		mainGate: main.status,
		reason: pass
			? "gates passed"
			: `gates failed: ${mainReason}; aboveBaseline=${result.gates.aboveBaseline}, last10=${result.gates.last10AtLeast60} (acc=${result.accuracy}, base=${result.baseline})`,
	};
}

/**
 * FR-21：读回 judge-output.jsonl（LLM 评判器产物）计算 NFR-02 主指标。
 * 输入行：{id, consistency: 0-100, verdict: consistent|partially-aligned|misaligned|under-specified, mismatchDims[], comment, sessionId?}
 * verdict 缺省时按 consistency 推断。主门：n≥50 且 均值≥70 且 misaligned 占比 ≤30%（不足 → suspended）。
 */
function readJudgeOutput(file) {
	if (!fs.existsSync(file)) return { n: 0, error: "judge output not found" };
	let rows;
	try {
		rows = fs
			.readFileSync(file, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l));
	} catch (e) {
		return { n: 0, error: `judge output parse failed: ${e.message}` };
	}
	let sum = 0;
	let n = 0;
	const verdictDist = {};
	const bySession = {};
	for (const r of rows) {
		// anchors-v1-fixed：行含三维子分时按修正公式重算 consistency
		// （非追问预测 followupScore=0/null → consistency=matchScore，避免结构性压分）
		let c = Number(r.consistency);
		let recomputed = false;
		if (r.matchScore != null && Number.isFinite(Number(r.matchScore))) {
			c = synthesizeConsistency(
				r.matchScore,
				r.followupScore,
				r.answerExpectationScore,
			);
			if (c === null) c = Number(r.consistency);
			else recomputed = true;
		}
		if (!Number.isFinite(c)) continue;
		sum += c;
		n += 1;
		// anchors-v1-fixed：重算过 consistency 的行，verdict 也按重算值推断（旧公式 verdict 已过时）
		const v = recomputed
			? c > 80
				? "consistent"
				: c >= 50
					? "partially-aligned"
					: "misaligned"
			: r.verdict ||
				(c > 80 ? "consistent" : c >= 50 ? "partially-aligned" : "misaligned");
		verdictDist[v] = (verdictDist[v] || 0) + 1;
		const s = r.sessionId || "?";
		bySession[s] = bySession[s] || { sum: 0, n: 0 };
		bySession[s].sum += c;
		bySession[s].n += 1;
	}
	const mean = n ? sum / n : 0;
	const misalignedRate = n ? (verdictDist.misaligned || 0) / n : 0;
	const underRate = n ? (verdictDist["under-specified"] || 0) / n : 0;
	const mainGatePass = n >= 50 && mean >= 70 && misalignedRate <= 0.3;
	const bySessionMean = {};
	for (const [k, v] of Object.entries(bySession))
		bySessionMean[k] = Math.round((v.sum / v.n) * 10) / 10;
	return {
		n,
		meanConsistency: Math.round(mean * 10) / 10,
		verdictDist,
		misalignedRate: Math.round(misalignedRate * 1000) / 1000,
		underSpecifiedRate: Math.round(underRate * 1000) / 1000,
		mainGate: mainGatePass ? "passed" : n < 50 ? "suspended" : "failed",
		mainGatePass,
		bySession: bySessionMean,
	};
}
/**
 * FR-22：读回 predict-output.jsonl（LLM 预测器产物）。
 * 输入行：{id, intentCategory: accept|minor-change|major-change|reject|guidance, confidence 0-1, predictedIntent, basis}
 * 校验：id 完整性（与 predict-input 全量 id 比对，缺失列入 missing）+ intentCategory 合法性（非法列入 invalid）。
 * @param {string} file predict-output.jsonl 路径
 * @param {string} [inputFile] predict-input.jsonl 路径（缺省则不查 id 完整性）
 * @returns {{n, valid, invalid: string[], missing: string[], byId: Map}}
 */
function readPredictOutput(file, inputFile) {
	if (!fs.existsSync(file))
		return { n: 0, error: "predict output not found", byId: new Map() };
	let rows;
	try {
		rows = fs
			.readFileSync(file, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l));
	} catch (e) {
		return {
			n: 0,
			error: `predict output parse failed: ${e.message}`,
			byId: new Map(),
		};
	}
	const byId = new Map();
	const invalid = [];
	for (const r of rows) {
		if (!r.id || typeof r.id !== "string") {
			invalid.push("row-without-id");
			continue;
		}
		if (!VALID_CATEGORIES.has(r.intentCategory)) {
			invalid.push(`${r.id}:bad-category:${r.intentCategory}`);
			continue;
		}
		byId.set(r.id, r);
	}
	const missing = [];
	if (inputFile && fs.existsSync(inputFile)) {
		const ids = new Set();
		for (const l of fs.readFileSync(inputFile, "utf8").split("\n")) {
			if (!l.trim()) continue;
			try {
				const obj = JSON.parse(l);
				if (obj && typeof obj.id === "string") ids.add(obj.id);
			} catch {
				/* 坏行跳过 */
			}
		}
		for (const id of ids) if (!byId.has(id)) missing.push(id);
	}
	return { n: rows.length, valid: byId.size, invalid, missing, byId };
}

module.exports = {
	runBacktest,
	evaluateGates,
	wilsonLower,
	collectQAPairs,
	readJudgeOutput,
	readPredictOutput,
	buildUserProfile,
	summarizeUserProfile,
	loadSemanticDimensions,
	loadStructuredProfile,
	summarizeStructuredProfile,
	loadProfile8L,
	summarizeProfile8L,
	loadDimGraphLayers,
	buildDimLayer,
	PREDICT_FRAME,
	PREDICT_FRAME_TOPIC_JUMP,
	buildTopicJumpCandidates,
	painPointCandidates,
};
