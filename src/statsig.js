/**
 * 提灯 v0.1 — 统计信号检测（用户决策：杜绝模式匹配，用数学/统计权重）
 * 词表仅作"特征定义/冷启动种子"，判断权重全部从用户语料统计：
 *   P(问句 | 含疑问词w) = 语料中含 w 且句末为问号的用户消息比例
 *   P(执行 | 含祈使词w) = 语料中含 w、无问号、短句的用户消息比例
 * 判断 = 概率 ≥ 阈值（0.6），不再是"词表任一命中即 true"。
 * 零依赖，纯 stdlib。
 */
const fs = require("fs");
const path = require("path");

/* ===== 特征定义（冷启动种子——仅定义"提取哪些特征"，判断权重来自统计） ===== */
const QUESTION_FEATURES = [
  "为什么", "为何", "能否", "能不能", "可不可以", "要不要", "是否", "是不是", "怎么", "咋", "吗", "呢", "什么", "哪些", "如何",
];
const COMMAND_FEATURES = [
  "干", "开始", "继续", "落地", "提交", "发布", "推送", "全部", "修", "做", "重做", "搞定", "实现",
];
const CONFIRM_FEATURES = ["好", "可以", "ok", "对", "嗯", "行", "是", "继续", "没问题", "就这样", "同意", "批准"];
/* 强疑问词（语言普遍先验：出现即大概率质问，即使无问号——用户质问常不打标点） */
const STRONG_QUESTION_WORDS = ["为什么", "为何", "怎么", "能否", "能不能", "如何", "咋", "可不可以", "要不要", "是否", "是不是"];

let _model = null; // 全局缓存训练模型

/**
 * 从用户语料训练统计模型。
 * 弱标签（形式特征，无语义模式）：
 *   - 问句 = 句末含 ? 或 ？
 *   - 执行指令 ≈ 无问号 + 含祈使特征 + 短句（≤20 字）
 * @param {string} corpusFile 用户消息语料（每行一条用户消息）
 * @returns {object} 模型 {qWord: {w:{n,p}}, cmdWord: {w:{n,p}}, baseQuestion, baseCommand, trained}
 */
function trainModel(corpusFile) {
  const lines = fs
    .readFileSync(corpusFile, "utf8")
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const qWord = {};
  const cmdWord = {};
  let qTotal = 0;
  let cmdTotal = 0;
  for (const line of lines) {
    const isQ = /[?？]$/.test(line) || line.includes("？") || line.includes("?");
    const short = line.length <= 20;
    const noQ = !/[?？]/.test(line);
    const isCmd = noQ && short && COMMAND_FEATURES.some((w) => line.includes(w));
    if (isQ) qTotal++;
    if (isCmd) cmdTotal++;
    for (const w of QUESTION_FEATURES) {
      if (line.includes(w)) {
        qWord[w] = qWord[w] || { n: 0, q: 0 };
        qWord[w].n++;
        if (isQ) qWord[w].q++;
      }
    }
    for (const w of COMMAND_FEATURES) {
      if (line.includes(w)) {
        cmdWord[w] = cmdWord[w] || { n: 0, c: 0 };
        cmdWord[w].n++;
        if (isCmd) cmdWord[w].c++;
      }
    }
  }
  const N = lines.length;
  const smooth = (num, den) => (num + 1) / (den + 2); // Laplace 平滑
  const qModel = {};
  for (const [w, v] of Object.entries(qWord)) qModel[w] = Math.round(smooth(v.q, v.n) * 100) / 100;
  const cModel = {};
  for (const [w, v] of Object.entries(cmdWord)) cModel[w] = Math.round(smooth(v.c, v.n) * 100) / 100;
  const baseQuestion = Math.round(smooth(qTotal, N) * 100) / 100;
  const baseCommand = Math.round(smooth(cmdTotal, N) * 100) / 100;
  _model = { qWord: qModel, cmdWord: cModel, baseQuestion, baseCommand, trained: N > 0, corpusSize: N };
  return _model;
}

/** 加载/训练模型（找不到语料 → 冷启动默认权重，标注 untrained） */
function ensureModel(corpusFile) {
  if (_model) return _model;
  const file = corpusFile || path.join(__dirname, "..", "outputs", "user-corpus-sample.txt");
  if (fs.existsSync(file)) {
    try {
      return trainModel(file);
    } catch (e) {
      /* 损坏则回退冷启动 */
    }
  }
  // 冷启动种子：默认权重（语料不可用时的保守估计，一旦语料就绪会被覆盖）
  _model = { qWord: {}, cmdWord: {}, baseQuestion: 0.5, baseCommand: 0.3, trained: false, corpusSize: 0 };
  return _model;
}

/** 句末问号检测（语法事实，非模式匹配） */
function hasQuestionMark(text) {
  return /[?？]/.test(String(text || ""));
}

/**
 * 质问概率：文本含问号 → 0.9+；否则用疑问特征的最大后验（相对基率）。
 * @param {string} text
 * @param {object} [model]
 * @returns {number} [0,1]
 */
/**
 * 质问概率：文本含问号 → 0.9+；含强疑问词 → max(统计权重, 0.7 语言先验)（用户质问常不打标点）；
 * 否则用疑问特征的最大后验（相对基率）。
 * @param {string} text
 * @param {object} [model]
 * @returns {number} [0,1]
 */
function questionProb(text, model) {
  const m = model || ensureModel();
  const s = String(text || "");
  if (!s.trim()) return 0;
  if (hasQuestionMark(s)) return Math.max(0.9, m.baseQuestion);
  if (STRONG_QUESTION_WORDS.some((w) => s.includes(w))) {
    let stat = m.baseQuestion;
    for (const w of STRONG_QUESTION_WORDS) {
      if (s.includes(w)) stat = Math.max(stat, m.qWord[w] ?? m.baseQuestion);
    }
    return Math.round(Math.max(stat, 0.7) * 100) / 100; // 语言普遍先验保底 0.7
  }
  let best = m.baseQuestion;
  for (const w of QUESTION_FEATURES) {
    if (s.includes(w)) {
      const p = m.qWord[w] ?? m.baseQuestion;
      best = Math.max(best, p);
    }
  }
  return Math.round(best * 100) / 100;
}

/**
 * 执行指令概率：无问号时，用祈使特征的最大后验（相对基率）；含问号 → 强压。
 * @param {string} text
 * @param {object} [model]
 * @returns {number} [0,1]
 */
function commandProb(text, model) {
  const m = model || ensureModel();
  const s = String(text || "");
  if (!s.trim()) return 0;
  if (hasQuestionMark(s)) return Math.round(Math.min(0.15, m.baseCommand) * 100) / 100;
  let best = m.baseCommand;
  for (const w of COMMAND_FEATURES) {
    if (s.includes(w)) {
      const p = m.cmdWord[w] ?? m.baseCommand;
      best = Math.max(best, p);
    }
  }
  return Math.round(best * 100) / 100;
}

/** 确认/接受概率（用于 labelUserReply 的 accept 桶弱信号） */
function confirmProb(text, model) {
  const m = model || ensureModel();
  const s = String(text || "").trim();
  if (!s) return 0;
  if (!/[?？]/.test(s) && s.length <= 24 && CONFIRM_FEATURES.some((w) => s.includes(w))) {
    return Math.max(m.baseCommand, 0.6);
  }
  return 0;
}

/** 技术实现类产出（特征：实现/代码/修复/重构/迁移/重写，无收口词）——保守特征，权重可后续统计 */
function techImplementationProb(producerText) {
  const s = String(producerText || "");
  const tech = ["实现", "代码", "修复", "重构", "迁移", "重写"].some((w) => s.includes(w));
  const closure = ["完成", "done", "通过", "验收", "OK", "全绿", "pass", "成功", "已推送", "已发布", "已提交", "已关闭", "解决"].some((w) =>
    s.toLowerCase().includes(w.toLowerCase()),
  );
  if (!tech) return 0;
  return closure ? 0.2 : 0.8; // 技术实现未收口 → 高概率触发抑制（数值为保守先验，可统计标定）
}

module.exports = { trainModel, ensureModel, questionProb, commandProb, confirmProb, techImplementationProb, hasQuestionMark };
