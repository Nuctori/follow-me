
/**
 * 提灯（Lantern）v0.1 — 组件数据契约（FR-02）
 * 5 类最小契约 + 宿主 4 事件。零依赖纯 JS。
 */

/** @typedef {Object} Signal 提取信号（FR-02/FR-18）
 *  @property {string} type 'explicit'|'inferred'
 *  @property {string} layer 'L0'|'L1'|'L3'
 *  @property {string} key 条目键（如 taste.concision）
 *  @property {number} value 信号强度 0..1
 *  @property {number} confidence 0..1
 *  @property {Array<{type:string,quote:string,at:string}>} evidence 证据（quote 供去重，不入模型持久化）
 *  @property {number} ts 时间戳 ms
 *  @property {number} epsilon 提取信道噪声（explicit 0.1 / inferred 0.35）
 */

/** @typedef {Object} Prediction 预测（FR-02/FR-04）
 *  @property {string} id
 *  @property {number} ts
 *  @property {string} topic 检查点主题
 *  @property {string} expectedChoice 'accept'|'minor-change'|'major-change'|'reject'
 *  @property {string[]} basisKeys 预测依据条目集合（FR-08 信用分配）
 *  @property {number} confidence 传播后置信度 0..1
 *  @property {boolean} requireExposure true 时强制走暴露路径（低置信 < 0.5）
 */

/** @typedef {Object} GapEvent 缺口事件（FR-02/FR-05/FR-09）
 *  @property {string} [predictionId]
 *  @property {string} type 'mismatch'|'match'|'timeout'|'unknown'
 *  @property {string} expected
 *  @property {string} actual
 *  @property {string} severity 'blocker'|'high'|'medium'|'low'
 *  @property {number} ts
 *  @property {string} source 'exposure'|'probe'|'acceptance'|'timeout'
 */

/** @typedef {Object} Choice 用户选择（FR-02/FR-06）
 *  @property {string} id
 *  @property {number} ts
 *  @property {string} content
 *  @property {string} source 'typed'|'gap-choice'|'accept-default'|'probe'|'override'
 */

/** @typedef {Object} AuditResult 交付审计（FR-02/FR-11）
 *  @property {string} item 验收项
 *  @property {string[]} passes 通过的检查
 *  @property {string[]} fails 失败的检查
 */

// ---- 宿主 4 事件（FR-01） ----
const HOST_EVENTS = ['task-start', 'checkpoint', 'user-choice', 'deliverable-done'];

const REACTION_CLASSES = ['accept', 'minor-change', 'major-change', 'reject', 'missing-info'];

/** 契约校验：断言对象满足结构（轻量，防 B-05 零契约） */
function checkContract(name, obj, required, optional = []) {
  if (!obj || typeof obj !== 'object') return `[${name}] not an object`;
  for (const k of required) {
    if (obj[k] === undefined || obj[k] === null) return `[${name}] missing required field: ${k}`;
  }
  for (const k of Object.keys(obj)) {
    if (!required.includes(k) && !optional.includes(k)) return `[${name}] unexpected field: ${k}`;
  }
  return null;
}

function checkSignal(s) { return checkContract('Signal', s, ['type', 'layer', 'key', 'value', 'ts'], ['confidence', 'evidence', 'epsilon']); }
function checkPrediction(p) { return checkContract('Prediction', p, ['id', 'ts', 'topic', 'expectedChoice', 'basisKeys', 'confidence'], ['requireExposure']); }
function checkGapEvent(g) { return checkContract('GapEvent', g, ['type', 'expected', 'actual', 'ts'], ['predictionId', 'severity', 'source']); }
function checkChoice(c) { return checkContract('Choice', c, ['id', 'ts', 'content', 'source']); }
function checkAuditResult(a) { return checkContract('AuditResult', a, ['item'], ['passes', 'fails']); }

module.exports = {
  HOST_EVENTS,
  REACTION_CLASSES,
  checkSignal,
  checkPrediction,
  checkGapEvent,
  checkChoice,
  checkAuditResult,
};
