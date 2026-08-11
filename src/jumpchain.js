/**
 * 提灯 — 跳跃推理链建模（jumpchain.js）
 * 用户决策：发散跳跃不是笼统特征——拆解为推理链维度（感知 trigger → 认知动作 → 跳转目标），
 * 且档案 per-user（从该用户语料归纳，文件 outputs/user-critique-jump-profile.json 由管线生成）。
 * jumpChainMatch：检测 producer 是否命中某跳跃的触发模式，返回命中跳跃链（top N）。
 * 纯函数，零依赖，可测。
 */
const fs = require("fs");
const path = require("path");

const STRENGTH_ORDER = { high: 0, medium: 1, low: 2 };

/** 读取 per-user 跳跃档案（容错：缺失/损坏返回空数组） */
function loadJumpProfile() {
	const candidates = [
		path.join(process.cwd(), "outputs", "user-critique-jump-profile.json"),
		path.join(__dirname, "..", "outputs", "user-critique-jump-profile.json"),
	];
	for (const f of candidates) {
		if (!fs.existsSync(f)) continue;
		try {
			const obj = JSON.parse(fs.readFileSync(f, "utf8"));
			if (obj && Array.isArray(obj.jumpProfile)) return obj.jumpProfile;
		} catch {
			/* 损坏则忽略 */
		}
	}
	return [];
}

/**
 * 检测 producer 命中哪些跳跃触发模式（关键词子串匹配 matchKeywords）。
 * 命中条目按 strength（high>medium>low）排序，topN 截断。
 * @param {string} producer 代理产出文本
 * @param {Array<{jumpType, triggerPattern, matchKeywords, reasoningChain, strength}>} [jumpProfile]
 * @param {number} [topN]
 * @returns {Array<{jumpType, trigger, reasoningChain, predictedTarget, strength, matchedKeyword}>}
 */
function jumpChainMatch(producer, jumpProfile, topN = 3) {
	const text = String(producer || "");
	if (!text || !Array.isArray(jumpProfile) || jumpProfile.length === 0) return [];
	const hits = [];
	for (const j of jumpProfile) {
		const kws = Array.isArray(j.matchKeywords) ? j.matchKeywords : [];
		for (const kw of kws) {
			if (!kw) continue;
			if (text.includes(kw)) {
				hits.push({
					jumpType: j.jumpType,
					trigger: (j.reasoningChain && j.reasoningChain.trigger) || j.triggerPattern || "",
					reasoningChain: (j.reasoningChain && j.reasoningChain.chain) || "",
					predictedTarget: (j.reasoningChain && j.reasoningChain.target) || "",
					strength: j.strength || "low",
					matchedKeyword: kw,
				});
				break; // 每条跳跃只记一次（首个命中关键词）
			}
		}
	}
	hits.sort((a, b) => (STRENGTH_ORDER[a.strength] ?? 9) - (STRENGTH_ORDER[b.strength] ?? 9));
	return hits.slice(0, topN);
}

module.exports = { jumpChainMatch, loadJumpProfile };
