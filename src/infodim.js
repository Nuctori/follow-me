/**
 * 提灯 v0.1 — 信息量维度（用户决策：信息量是预测核心维度之一，LLM AI 维度之外）
 * computeInfoScore(producer, profile)：评估预测输入的可用信息量。
 * 三个分量：goal（目标明确性）、detail（细节丰富度）、relevance（画像相关性）。
 * score = 0.4*goal + 0.35*detail + 0.25*relevance，各分量 0-1。
 * 用途：信息足 → 高置信可直接执行；信息不足 → 低置信强制暴露（EIG 决策，
 * "追问话题不精确"的解法：预测器在低信息量时明确预测'追问'并说明缺什么）。
 */
const GOAL_RE = /(目标|验收|完成|标准|要求|必须|清单|范围|交付|实现|需要做到|满足|搞定)/g;
const GOAL_LINE_RE = /(目标|验收|完成|标准|要求|必须|清单|范围|交付)/;
const DETAIL_NUM_RE = /\d/;
const CODE_BLOCK_RE = /```/;
const INLINE_CODE_RE = /`[^`]{2,}`/;
const LIST_RE = /(^|\n)[-*•]\s|\n\d+[.、)）]/;
const HASH_RE = /[0-9a-f]{7,40}\b/i;

const clamp01 = (v) => Math.max(0, Math.min(1, v));

/**
 * 从画像对象/数组提取主题关键词集合（语义维度 keywords、自动维度 words、
 * L0 条目 key、结构化画像 OF/SC/bigFive/values 的键与短值）
 * @param {object|string[]} profile
 * @returns {string[]} 去重且长度 ≥2 的关键词
 */
function extractProfileKeywords(profile) {
  const keys = new Set();
  if (Array.isArray(profile)) {
    for (const k of profile) {
      if (typeof k === "string" && k.trim().length >= 2) keys.add(k.trim());
    }
    return [...keys];
  }
  if (!profile || typeof profile !== "object") return [];
  const push = (v) => {
    if (typeof v === "string" && v.trim().length >= 2 && v.length <= 40) keys.add(v.trim());
  };
  // 语义维度（user-dimensions-llm.json 形态：{name, description, keywords[]}）
  for (const listName of ["semanticDims", "llmDims"]) {
    const list = profile[listName];
    if (Array.isArray(list)) {
      for (const d of list) {
        push(d && d.name);
        if (d && Array.isArray(d.keywords)) for (const k of d.keywords) push(k);
      }
    }
  }
  // 自动维度（dimensions.js 产物：{name, words[]}）
  if (Array.isArray(profile.dimensions)) {
    for (const d of profile.dimensions) {
      push(d && d.name);
      if (d && Array.isArray(d.words)) for (const w of d.words) push(w);
    }
  }
  // L0 条目（store 形态：{key}）
  if (Array.isArray(profile.l0Entries)) {
    for (const e of profile.l0Entries) {
      if (e && typeof e.key === "string") push(e.key.replace(/^taste\./, ""));
    }
  }
  // 结构化画像（user-profile-structured.json 形态：{OF, SC, bigFive, values}）
  for (const layer of ["OF", "SC", "bigFive", "values"]) {
    const v = profile[layer];
    if (!v || typeof v !== "object") continue;
    for (const [k, val] of Object.entries(v)) {
      push(k);
      push(val);
    }
  }
  return [...keys];
}

/**
 * 信息量评估（三个分量合成为 0-1 分数）
 * @param {string} producer 代理产出文本（预测点上下文）
 * @param {object|string[]} [profile] 用户画像（结构化对象或关键词数组），缺失则 relevance=0
 * @returns {{score:number, components:{goal:number,detail:number,relevance:number}, evidence:object}}
 */
function computeInfoScore(producer, profile) {
  const text = String(producer || "");
  // (a) 目标明确性：目标/验收/约束类词命中 + 含目标词的行数（两路取高）
  const gm = text.match(GOAL_RE) || [];
  const goalHits = gm.length;
  const goalLines = text.split("\n").filter((l) => GOAL_LINE_RE.test(l)).length;
  const goal = clamp01(Math.max(goalHits >= 3 ? 1 : goalHits / 3, Math.min(1, goalLines / 3)));
  // (b) 细节丰富度：长度分段 + 数字/代码块/列表/commit hash
  let detail = 0;
  if (text.length >= 800) detail += 0.4;
  else if (text.length >= 300) detail += 0.25;
  else if (text.length >= 100) detail += 0.12;
  if (DETAIL_NUM_RE.test(text)) detail += 0.15;
  if (CODE_BLOCK_RE.test(text) || INLINE_CODE_RE.test(text)) detail += 0.15;
  if (LIST_RE.test(text)) detail += 0.15;
  if (HASH_RE.test(text)) detail += 0.15;
  const detailScore = clamp01(detail);
  // (c) 画像相关性：producer 命中画像主题关键词的比例（命中 1/3 关键词即满）
  const kws = extractProfileKeywords(profile);
  let keywordHits = 0;
  const hitList = [];
  if (kws.length > 0) {
    for (const k of kws) {
      if (text.includes(k)) {
        keywordHits += 1;
        hitList.push(k);
      }
    }
  }
  const relevance = clamp01((keywordHits / Math.max(1, Math.min(kws.length, 24))) * 3);
  const score = clamp01(0.4 * goal + 0.35 * detailScore + 0.25 * relevance);
  return {
    score: Math.round(score * 100) / 100,
    components: {
      goal: Math.round(goal * 100) / 100,
      detail: Math.round(detailScore * 100) / 100,
      relevance: Math.round(relevance * 100) / 100,
    },
    evidence: {
      goalHits,
      goalLines,
      length: text.length,
      hasNumber: DETAIL_NUM_RE.test(text),
      hasCodeBlock: CODE_BLOCK_RE.test(text) || INLINE_CODE_RE.test(text),
      hasList: LIST_RE.test(text),
      hasHash: HASH_RE.test(text),
      keywordHits,
      keywordTotal: kws.length,
      hitKeywords: hitList.slice(0, 8),
    },
  };
}

module.exports = { computeInfoScore, extractProfileKeywords };
