/**
 * 提灯（Lantern）— 用户意图代言算法库入口
 *
 * 定位：纯预测 + 代言算法库（不捆绑宿主）。供任意宿主（agent/CLI/服务）集成：
 *   - 预测用户反应（LLM 模拟用户思维）
 *   - 代言门禁决策（该收口/该追问/该暴露）
 *   - 目标达成评估（追问/收口决策对用户目标的推进度）
 *   - 用户模型构建（per-user 管线）
 *
 * 可选集成：Lantern 类（宿主 4 事件 API，见 contracts.HOST_EVENTS）。
 */
// ---- 算法核心依赖 ----
const {
	predict,
	COLD_START_PRIOR,
	EXPOSURE_THRESHOLD,
} = require("./predictor");
const { GapDetector, PROBE_RATIO, TIMEOUT_MS } = require("./gapdetect");
const { Autonomy, LEVELS, HYSTERESIS } = require("./autonomy");
const { shouldStop } = require("./stopdetect");
const {
	jumpChainMatch,
	loadCritiqueProfile,
	detectMetaJump,
	detectAdoptExec,
	detectContextJump,
} = require("./jumpchain");
const { detectBehaviorSwitch } = require("./switchdetect");
const {
	buildUserProfile,
	collectQAPairs,
	buildTopicJumpCandidates,
	painPointCandidates,
	summarizeUserProfile,
	loadSemanticDimensions,
	loadProfile8L,
	loadDimGraphLayers,
} = require("./backtest");
const { computeInfoScore } = require("./infodim");
const { retrieveRelated, buildHistoryIndex } = require("./rag");
const {
	buildCooccurrenceGraph,
	inferLayers,
	activateDims,
} = require("./dimgraph");
const { cleanPairs, cleanAllSessions } = require("./dataclean");
const {
	learnQuestionEIG,
	eigScore,
	eigForType,
	painPoint,
	answerQuality,
	evaluatePredictions,
	buildConcernProfile,
} = require("./scoremath");
const { estimateAcceptPrior } = require("./calib");
const {
	checkSignal,
	checkPrediction,
	checkGapEvent,
	checkChoice,
	checkAuditResult,
	REACTION_CLASSES,
} = require("./contracts");

/**
 * (a) 预测用户反应 — 纯算法核心
 *
 * 两种模式：
 *   - 贝叶斯快速预测（默认，零依赖即用）：基于用户模型 + 会话状态统计打分
 *   - LLM 模拟思维：传入 { llm: true } 返回 predict-input 行结构（含完整画像/上下文/痛点候选），
 *     宿主送 LLM 后可用 buildPredictionFromLlm() 或 readPredictOutput() 回读。
 *
 * @param {object} input { producer, sessionContext, sessionId, ts, profile?, opts? }
 *   producer: 代理产出文本（当前轮）
 *   sessionContext: 会话历史（此前轮次）
 *   profile: buildProfile() 的产物（含 taste/reactionStats/dimensions 等）；省略则冷启动
 * @returns {object} { intentCategory, confidence, predictedIntent, requireExposure, infoScore, painPointCandidates, llmInput? }
 */
function predictReaction(input) {
	const producer = String(input.producer || "");
	const now = input.ts || Date.now();
	const store = (input.profile && input.profile._store) || null;
	const ctx = {
		advSeen: (input.ctx && input.ctx.advSeen) || 0,
		guidSeen: (input.ctx && input.ctx.guidSeen) || 0,
		stage: (input.ctx && input.ctx.stage) || 0,
	};
	const pr = predict({
		topic: producer,
		store,
		evidenceCount: store ? store.evidenceCount() : 0,
		now,
		nb: (input.profile && input.profile.nb) || null,
		ctx,
	});
	const info = computeInfoScore(
		producer,
		input.profile ? summarizeForInfo(input.profile) : null,
	);
	const critiqueProfile =
		(input.profile && input.profile.critiqueProfile) ||
		loadCritiqueProfile(input.profile && input.profile.critiqueFile);
	const candidates = painPointCandidates(producer, critiqueProfile);
	const result = {
		id: pr.id,
		intentCategory: pr.expectedChoice || "guidance",
		confidence: pr.confidence,
		predictedIntent: pr.predictedIntent,
		requireExposure: pr.requireExposure,
		infoScore: info,
		painPointCandidates: candidates,
	};
	if (input.llm) {
		// LLM 模式：返回 predict-input 行结构（宿主送 LLM 模拟用户思维）
		result.llmInput = buildPredictInput(input, info, candidates);
	}
	return result;
}

/** LLM 模式辅助：构造 predict-input 行（与 run-backtest-real.js --predict 同构，含画像/上下文/候选） */
function buildPredictInput(input, info, candidates) {
	const profile = input.profile || {};
	return {
		id:
			input.id ||
			`reaction-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		producer: String(input.producer || "").slice(0, 800),
		sessionContext: String(input.sessionContext || "").slice(0, 600),
		userModelSummary: profile.summaryText || "冷启动（无画像）",
		infoScore: info,
		priorUserReaction: `advSeen=${(input.ctx && input.ctx.advSeen) || 0},guidSeen=${(input.ctx && input.ctx.guidSeen) || 0}`,
		painPointCandidates: candidates,
		sessionId: input.sessionId || "",
		ts: input.ts || Date.now(),
	};
}

function summarizeForInfo(profile) {
	return profile.taste
		? Object.keys(profile.taste)
				.slice(0, 20)
				.map((k) => `${k}(n=${profile.taste[k].nEvidence})`)
		: null;
}

/**
 * (b) 代言门禁决策 — 该收口 / 该追问 / 该暴露
 *
 * @param {object} input { producer, sessionContext, profile?, autonomyLevel?, opts? }
 * @returns {object} {
 *   shouldStop: boolean,          // 该收口（producer 完整可验收 + 无未决关切）
 *   action: 'stop'|'question'|'expose',
 *   question: string|null,        // 应追问的痛点方向（来自批判档案/候选）
 *   painPointCandidates: string[],
 *   exposeOptions: string[],      // 暴露选项（缺口二选一 + 逃生口）
 *   requireExposure: boolean,     // 低置信强制暴露 / 探针
 * }
 */
function gateDecision(input) {
	const producer = String(input.producer || "");
	const sessionContext = String(input.sessionContext || "");
	const profile = input.profile || {};
	const now = input.ts || Date.now();
	// 1) 停机判断（该收口）：批判档案数组（用户痛点）+ 会话先验
	const critiqueProfile =
		profile.critiqueProfile || loadCritiqueProfile(profile.critiqueFile);
	const stop = shouldStop(producer, critiqueProfile, {
		guidSeen: (input.ctx && input.ctx.guidSeen) || 0,
		acceptSeen: (input.ctx && input.ctx.acceptSeen) || 0,
	});
	// 2) 元层/行为切换跳转检测（用户可能不顺着产出走）
	const metaJump = detectMetaJump(producer, sessionContext);
	const behaviorSwitch = detectBehaviorSwitch(sessionContext, producer);
	const adoptExec = detectAdoptExec(metaJump, sessionContext);
	// 3) 暴露判定：低置信（predictReaction.requireExposure）或探针（每任务 ≥1）
	const probe = new GapDetector(input.eventsFile).shouldProbe();
	const reaction = predictReaction({
		producer,
		sessionContext,
		ts: now,
		profile,
		ctx: input.ctx,
	});
	const candidates = reaction.painPointCandidates || [];
	const shouldExpose = reaction.requireExposure || probe;

	let action = "stop";
	if (shouldExpose) action = "expose";
	else if (!stop || metaJump.length > 0 || behaviorSwitch) action = "question";

	return {
		shouldStop: stop && !metaJump.length && !behaviorSwitch,
		action,
		question:
			action === "question"
				? candidates[0] || "追问用户当前产出的未决关切"
				: null,
		painPointCandidates: candidates,
		exposeOptions:
			action === "expose"
				? ["接受当前产出", "需要修改（给出具体点）", "都不是/自由输入"]
				: [],
		requireExposure: shouldExpose,
		metaJump,
		behaviorSwitch,
		adoptExec,
	};
}

/**
 * (c) 目标达成评估 — 追问/收口决策对用户目标的推进度
 *
 * 纯数学模式（默认）：scoremath 计算（EIG 必要性 × 痛点 PMI × 回答质量）
 * LLM judge 模式：传入 { llm: true } 返回 judge-input 行（宿主送 LLM 评 matchScore/followupScore/goalAchievementScore）
 *
 * @param {object} input { producer, predictedIntent, reply, profile?, llm? }
 * @returns {object} { score, verdict, dims, math?, llmInput? }
 */
function goalAchievement(input) {
	const producer = String(input.producer || "");
	const predictedIntent = String(input.predictedIntent || "");
	const reply = String(input.reply || "");
	if (!reply.trim()) {
		return { score: 0, verdict: "unjudgeable", dims: ["empty-reply"] };
	}
	if (input.llm) {
		return {
			score: null,
			verdict: "pending-llm-judge",
			dims: [],
			llmInput: {
				id: `judge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
				producer: producer.slice(0, 800),
				reply: reply.slice(0, 800),
				predictedIntent: predictedIntent.slice(0, 400),
			},
		};
	}
	// 数学评分：EIG 必要性（per-user EIG 表，缺表=冷启动 0）+ 痛点 PMI + 回答质量
	const profile = input.profile || {};
	const concerns = buildConcernProfile(profile);
	const eigRes = eigScore(predictedIntent, {
		eigTable: profile.eigTable || null,
	});
	const necessity = eigRes.eig;
	const painRaw = painPoint(predictedIntent, concerns) ?? 0;
	const aqRaw = answerQuality(reply, producer) ?? 0;
	const pain =
		typeof painRaw === "number"
			? painRaw
			: painRaw && typeof painRaw.pain === "number"
				? painRaw.pain
				: 0;
	const aq =
		typeof aqRaw === "number"
			? aqRaw
			: aqRaw && typeof aqRaw.quality === "number"
				? aqRaw.quality
				: 0;
	const score =
		Math.round(Math.min(100, 60 * necessity + 30 * pain + 10 * aq) * 10) / 10;
	return {
		score,
		verdict:
			score >= 70 ? "advancing" : score >= 45 ? "partial" : "not-advancing",
		dims: [
			necessity < 0.4 ? "low-necessity" : "necessary",
			pain < 0.3 ? "pain-point-missed" : "pain-point-hit",
		],
		math: { necessity, pain, answerQuality: aq, eigBasis: eigRes.basis },
	};
}

/**
 * (d) 用户模型构建 — per-user 管线入口
 *
 * @param {string} sessionsDir 用户会话目录（JSONL）
 * @param {object} opts { includeUnobservable=true, trainOnlyCutoffTs?, seedSignals? }
 * @returns {object} 用户模型：{ summaryText, reactionStats, taste, acceptPrior, dimensions, profile8L, dimLayers, chains, cleaning }
 */
function buildProfile(sessionsDir, opts = {}) {
	const includeUnobservable = opts.includeUnobservable !== false;
	const result = buildUserProfile(sessionsDir, {
		includeUnobservable,
		trainOnlyCutoffTs: opts.trainOnlyCutoffTs,
	});
	// v28 哲学接线：nb/eigTable/taste/dimensions 全部只来自该用户自身语料。
	// 显式传入的档案文件（opts.*File）为可选补充通道；不传则绝不扫描默认档案（杜绝预设档案泄漏）。
	const taste = result.taste || null;
	const rs = result.reactionStats;
	const observed = rs
		? rs.acceptRate + (rs.guidanceRate || 0) + (rs.adversarialRate || 0)
		: 0;
	const acceptPrior =
		observed > 0 ? Math.round((rs.acceptRate / observed) * 1000) / 1000 : null;
	const totalEvidence = taste
		? Object.values(taste).reduce((a, e) => a + (e.nEvidence || 0), 0)
		: 0;
	const profile = {
		summaryText: summarizeUserProfile(result, true), // v28：不并入默认语义维度档案（per-user 摘要只来自该用户语料）
		reactionStats: rs,
		taste,
		acceptPrior,
		// 数据驱动维度优先（用户语料聚类）；显式语义维度文件为补充通道
		dimensions:
			result.dimensions && result.dimensions.length
				? result.dimensions
				: opts.dimensionsFile
					? loadSemanticDimensions(opts.dimensionsFile)
					: [],
		profile8L: opts.profile8LFile ? loadProfile8L(opts.profile8LFile) : null,
		dimLayers: opts.dimGraphFile ? loadDimGraphLayers(opts.dimGraphFile) : null,
		critiqueProfile: opts.critiqueFile
			? loadCritiqueProfile(opts.critiqueFile)
			: null,
		critiqueFile: opts.critiqueFile || null,
		nb: result.nb || null,
		eigTable: result.eigTable || null,
		// review M2：合成 store 的 activeTaste 与 IntentStore 同语义——过滤 nEvidence≥2（C-10），
		// 避免单证据高值条目被关键词路径误作 basis 命中
		_store: taste
			? {
					activeTaste: () => {
						const out = {};
						for (const [k, e] of Object.entries(taste))
							if (e.nEvidence >= 2) out[k] = e;
						return out;
					},
					evidenceCount: () => totalEvidence,
				}
			: null,
	};
	// 清洗统计（GIGO）
	const cleaned = cleanAllSessions(sessionsDir, { includeUnobservable });
	profile.cleaning = {
		total: cleaned.total,
		cleanCount: cleaned.cleanCount,
		cleanRate: cleaned.cleanRate,
		excluded: cleaned.counts,
	};
	return profile;
}

// ---- 可选集成：宿主 4 事件 API（保留）----
const { Lantern } = require("./lantern");

module.exports = {
	// 纯算法核心
	predictReaction,
	gateDecision,
	goalAchievement,
	buildProfile,
	// 底层工具（高级用法）
	buildPredictInput,
	collectQAPairs,
	cleanPairs,
	cleanAllSessions,
	learnQuestionEIG,
	eigForType,
	painPoint,
	answerQuality,
	evaluatePredictions,
	buildConcernProfile,
	estimateAcceptPrior,
	computeInfoScore,
	jumpChainMatch,
	detectMetaJump,
	detectBehaviorSwitch,
	detectAdoptExec,
	detectContextJump,
	shouldStop,
	buildTopicJumpCandidates,
	retrieveRelated,
	buildHistoryIndex,
	buildCooccurrenceGraph,
	inferLayers,
	activateDims,
	buildUserProfile,
	// 常量
	REACTION_CLASSES,
	PROBE_RATIO,
	TIMEOUT_MS,
	EXPOSURE_THRESHOLD,
	COLD_START_PRIOR,
	// 可选集成（宿主事件）
	Lantern,
	HOST_EVENTS: require("./contracts").HOST_EVENTS,
	Autonomy,
	GapDetector,
	LEVELS,
	HYSTERESIS,
	// 校验
	checkSignal,
	checkPrediction,
	checkGapEvent,
	checkChoice,
	checkAuditResult,
};
