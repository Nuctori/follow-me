/**
 * 提灯（Lantern）v0.1 — predictor（FR-04/FR-09）
 * 4 类别检索打分预测 + 置信度传播（乘法链）+ 冷启动 prior。
 * 跨层置信 < 0.5 → requireExposure=true（强制走暴露路径，不进直接执行分支）。
 */
const { REACTION_CLASSES } = require("./contracts");
const { classify, DEFAULT_TAU } = require("./classifier");

const COLD_START_PRIOR = 0.3; // FR-09：冷启动预测固定标注 prior
const COLD_START_EVIDENCE_N = 10; // 证据数 < 10 视为冷启动
const EXPOSURE_THRESHOLD = 0.5; // FR-04：跨层置信 < 0.5 不得直接执行

// 关键词 → 类别打分表（v0.1 检索打分，FR-04）
const KEYWORD_MAP = [
	{
		cls: "reject",
		kw: [
			"不要",
			"别",
			"不行",
			"算了",
			"放弃",
			"重来",
			"错了",
			"方向不对",
			"太复杂",
			"过度",
			"yagni",
			"别做",
		],
	},
	{
		cls: "major-change",
		kw: [
			"重写",
			"大改",
			"重新设计",
			"换方案",
			"重构",
			"架构",
			"重新建模",
			"方向",
		],
	},
	{
		cls: "minor-change",
		kw: ["调整", "补充", "微调", "简化", "收敛", "细节", "优化", "修改"],
	},
	{
		cls: "accept",
		kw: [
			"继续",
			"可以",
			"不错",
			"对",
			"好",
			"采纳",
			"批准",
			"开始",
			"跑",
			"验证",
			"落地",
			"做",
			"实现",
		],
	},
];

/** 话题 → 类别打分（0..n 命中数） */
function scoreTopic(topic) {
	const scores = { accept: 0, "minor-change": 0, "major-change": 0, reject: 0 };
	for (const { cls, kw } of KEYWORD_MAP) {
		for (const k of kw) {
			if (topic.includes(k)) scores[cls] += 1;
		}
	}
	return scores;
}

/** 类别 → 自然语言意图描述（FR-21 predictedIntent，judge 评判用） */
const INTENT_TEXT = {
	accept: "用户会接受当前产出并继续执行",
	"minor-change": "用户会接受，但要求小幅调整或补充细节",
	"major-change": "用户会要求方向性调整或重做",
	reject: "用户会拒绝当前方案",
	"missing-info": "用户会追问或要求补充信息",
};
/**
 * @param {object} args {topic, store, evidenceCount, now, nb, tau, ctx}
 *   nb: 离线回测传入的分类器模型（learnNaiveBayes 训练产物，仅训练组参数）；提供且 trained 时优先用分类器（NFR-02 对抗/引导主门）。
 *   tau: 非 accept 后验输出门槛（默认 classifier.DEFAULT_TAU=1.5，保守）
 *   ctx: 会话状态 {advSeen, guidSeen, stage}（诊断修复轮 C，会话状态特征）
 * @returns {Prediction}
/** Q-12：确定性字符串哈希（djb2）——同输入同哈希，重放一致（FR-01） */
function hashString(s) {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function predict({ topic, store, evidenceCount, now = Date.now(), nb, tau = DEFAULT_TAU, ctx }) {
	const topicText = String(topic || "");
	const cold = ((evidenceCount != null ? evidenceCount : (store ? store.evidenceCount() : 0)) < COLD_START_EVIDENCE_N);

	let expectedChoice = "accept";
	let confidence;
	const basisKeys = [];
	if (nb && nb.trained) {
		// 对抗/引导学习路径：后验类别（先验校准 + tau 门槛，低于门槛 accept 兜底）
		const c = classify(nb, topicText, tau, ctx);
		expectedChoice = c.expectedChoice;
		confidence = Math.min(0.9, Math.max(0.1, c.confidence));
		if (cold) confidence = COLD_START_PRIOR; // 冷启动仍固定 prior（FR-09）
	} else {
		const scores = scoreTopic(topicText);
		// 用 L0 品味轴修正：命中条目数作为基础置信度（乘法链简化为条目一致率）
		const active = store ? store.activeTaste() : {};
		let hit = 0;
		for (const [k, e] of Object.entries(active)) {
			const v = e.value;
			if (v >= 0.7) {
				hit += 1;
				basisKeys.push(k);
				// 品味修正：auditability/concision 等高分条目 → 提高 accept 侧预期（用户对符合品味产物接受度高）
				if (
					k.includes("audit") ||
					k.includes("concision") ||
					k.includes("evidence")
				)
					scores.accept += 1;
				if (k.includes("autonomy")) scores.accept += 1;
			}
		}

		// 置信度传播：C_eff = Π C_依赖基（FR-04），v0.1 用 0.5 + 命中率近似
		confidence = cold ? COLD_START_PRIOR : 0.5 + 0.1 * hit;
		confidence = Math.min(0.9, Math.max(0.1, confidence));

		// 最高分类别
		let best = -1;
		for (const cls of REACTION_CLASSES.slice(0, 4)) {
			if (scores[cls] > best) {
				best = scores[cls];
				expectedChoice = cls;
			}
		}
		if (best === 0) expectedChoice = "accept"; // 无关键词命中：默认 accept（保守）
	}

	return {
		id: `p-${now}-${hashString(topicText)}`, // Q-12：确定性 id（同输入同 now 同 id）
		ts: now,
		topic: topicText,
		expectedChoice,
		basisKeys,
		confidence,
		requireExposure: confidence < EXPOSURE_THRESHOLD, // FR-04：低置信强制暴露
		// FR-21：自然语言意图描述（judge 协议输入，judge 据此评一致性）
		predictedIntent:
			(INTENT_TEXT[expectedChoice] || INTENT_TEXT.accept) +
			(confidence < EXPOSURE_THRESHOLD ? "（低置信，需暴露确认）" : ""),
	};
}

/** 机械类别比对（FR-04：类别不一致即缺口） */
function isGap(expectedChoice, actualLabel) {
	return expectedChoice !== actualLabel;
}

module.exports = {
	predict,
	isGap,
	scoreTopic,
	hashString, // Q-12：供重放一致性测试
	COLD_START_PRIOR,
	EXPOSURE_THRESHOLD,
	EXPOSURE_THRESHOLD,
};
