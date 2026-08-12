/**
 * 提灯数据清洗管线（用户决策：98% 模拟率建立在数据正确清洗后，避免垃圾进垃圾出——先修数据再谈指标）
 * 目标：排除编排 steering / 子代理注入 / 自动化消息 / 空回复 / 坏行，逐配对标注 quality，
 * 输出清洗统计 + clean 子集（供下游重建画像/链/统计）。
 * 注意：不 require backtest（避免循环依赖；collectQAPairs 由调用方/cleanAllSessions 内部 require）。
 * 注意：不 require backtest（避免循环依赖；collectQAPairs 由调用方/cleanAllSessions 内部 require）。
 */
/** 编排器 steering 消息签名（升级版：Task:/Mid-run steering/背景任务/进度更新/审计注入等） */
const STEERING_RE =
  /(Task: You are a delegated|Mid-run steering|Background task completed|Progress update|UPDATE: |你的任务是|以下是你的任务|请执行|请完成|等待你的输出|任务提示|Subagent progress|intercom|acceptance-report|## Acceptance Contract|## 验收契约)/i;

/** 子代理注入消息（含 subagent 完成标记且非用户语义） */
const INJECTION_RE =
  /(subagent 已完成|Subagent finished|子代理完成|后台任务完成|Task completed|任务完成，结果|以下为.*子代理.*输出|子代理已返回|审计器完成)/i;

/** 自动化消息（resume 状态/进度事件/系统事件/同步/重放） */
const AUTOMATED_RE =
  /(resume 状态|Resume 状态|进度事件|系统事件|events processed|已从.*恢复|同步完成|重放完成|loading session|session loaded)/i;

/** 单条回复清洗分类：clean | steering | injection | automated | empty-reply */
function classifyCleanliness(text) {
  if (!text || !String(text).trim()) return "empty-reply";
  const t = String(text);
  if (STEERING_RE.test(t)) return "steering";
  if (INJECTION_RE.test(t)) return "injection";
  if (AUTOMATED_RE.test(t)) return "automated";
  return "clean";
}

/**
 * 逐配对清洗标记：quality = clean|steering|injection|automated|empty-reply|bad-line
 * 清洗只依据"用户回应"（reply）文本——topic 是代理产出，不参与 user 消息清洗。
 * @param {Array} pairs [{topic, reply, label, ...}]
 * @returns {{all: Array, clean: Array, counts: object, cleanRate: number}}
 */
function cleanPairs(pairs) {
  const counts = { clean: 0, steering: 0, injection: 0, automated: 0, "empty-reply": 0, "bad-line": 0 };
  const out = [];
  for (const p of pairs || []) {
    let q = "clean";
    if (!p || typeof p !== "object") {
      q = "bad-line";
    } else {
      const r = String(p.reply || "").trim();
      if (!r) q = "empty-reply";
      else q = classifyCleanliness(r);
    }
    counts[q] = (counts[q] || 0) + 1;
    out.push({ ...p, quality: q });
  }
  const clean = out.filter((p) => p.quality === "clean");
  return { all: out, clean, counts, cleanRate: out.length ? clean.length / out.length : 0 };
}

/**
 * 全量清洗：收集全部会话配对（含嵌套 run-N）→ 逐配对清洗 → 每会话清洗统计。
 * @param {string} sessionsDir
 * @param {object} [opts] {includeNested=true}
 * @returns {{total, badLines, layerCounts, counts, cleanRate, cleanCount, bySession, pairs: clean子集}}
 */
function cleanAllSessions(sessionsDir, opts = {}) {
  // 延迟 require：避免模块加载期循环（backtest 不依赖 dataclean）
  const { collectQAPairs } = require("./backtest");
  const { pairs, badTotal, layerCounts } = collectQAPairs(sessionsDir, null, {
    includeNested: opts.includeNested !== false,
    includeUnobservable: opts.includeUnobservable !== false, // 扩展数据参与清洗统计（unobservable 用户表达也计入）
  });
  const result = cleanPairs(pairs);
  const bySession = {};
  for (const p of result.all) {
    const s = String(p.sessionId || "?").split(/[\\/]/).pop().slice(0, 30);
    bySession[s] = bySession[s] || { total: 0, clean: 0 };
    bySession[s].total += 1;
    if (p.quality === "clean") bySession[s].clean += 1;
  }
  return {
    total: pairs.length,
    badLines: badTotal,
    layerCounts,
    counts: result.counts,
    cleanRate: Math.round(result.cleanRate * 1000) / 1000,
    cleanCount: result.clean.length,
    bySession,
    pairs: result.clean,
  };
}

module.exports = {
  classifyCleanliness,
  cleanPairs,
  cleanAllSessions,
  STEERING_RE,
  INJECTION_RE,
  AUTOMATED_RE,
};
