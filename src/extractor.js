
/**
 * 提灯（Lantern）v0.1 — signal-extractor（FR-01/FR-17/FR-18/FR-20）
 * 信号源 = 宿主事件流（非会话 JSONL 正则反解，正则仅作 QA 配对佐证路径）。
 * 增量游标 cursor.json（单写者）。坏行跳过 + 标记未观测（FR-17）。
 * 提取信道噪声 ε：explicit 0.1 / inferred 0.35（FR-18）。
 */
const fs = require('fs');

const EPSILON = { explicit: 0.1, inferred: 0.35 };
const NOISE = { polite: ['谢谢', '感谢', '辛苦了', '麻烦'], emotion: ['哈哈', '哎', '唉', '无语', '离谱'], context: ['这次', '这个项目', '当前'] };

/** 噪声分类折扣（FR-06 噪声分类表） */
function noiseClass(text) {
  for (const n of NOISE.polite) if (text.includes(n)) return 'polite';
  for (const n of NOISE.emotion) if (text.includes(n)) return 'emotion';
  for (const n of NOISE.context) if (text.includes(n)) return 'context';
  return null;
}

/** 从宿主事件提取信号（FR-01：事件为主信号路径） */
function extractSignals(hostEvent) {
  const signals = [];
  if (!hostEvent || typeof hostEvent !== 'object') return signals;
  const ts = hostEvent.ts || Date.now();
  const text = String(hostEvent.content || hostEvent.text || '').trim();
  if (!text) return signals;

  const cls = noiseClass(text);
  let discount = 1;
  if (cls === 'context') discount = 0.7; // 上下文限定语：打折入库（FR-06）
  if (cls === 'polite' || cls === 'emotion') return signals; // 客套/情绪语：不提取

  // 显式偏好声明：我更喜欢/要/不要/别/必须/习惯/倾向
  const explicit = /(我|咱|我们)?(更)?(喜欢|偏好|要|不要|别|必须|习惯|倾向|坚持|希望|总是|从来)([^。！？\n]{1,40})/.exec(text);
  if (explicit) {
    signals.push({
      type: 'explicit',
      layer: 'L0',
      key: `taste.${explicit[0].slice(0, 12)}`, // key 由声明内容派生（简化；完整 NLP 后续）
      value: 0.7,
      confidence: 0.6,
      evidence: [{ type: 'explicit', quote: explicit[0], at: hostEvent.sessionId || 'host' }],
      ts,
      epsilon: EPSILON.explicit,
    });
  }
  // 行为推断：工具/动作词（decision/signoff/audit/简化/收敛）
  const behavior = /(决策|审计|签名|签核|简化|收敛|重写|重构|验证|测试|拆分|合并|砍掉|不做)/.exec(text);
  if (behavior) {
    signals.push({
      type: 'inferred',
      layer: 'L0',
      key: `taste.${behavior[1]}`,
      value: 0.5,
      confidence: 0.4,
      evidence: [{ type: 'inferred', quote: behavior[0], at: hostEvent.sessionId || 'host' }],
      ts,
      epsilon: EPSILON.inferred,
    });
  }
  return signals;
}

/**
 * 增量游标（FR-16 单写者：signal-extractor 独有 cursor.json）
 * @param {string} cursorFile
 * @param {string} sessionFile
 * @returns {{file: string, offset: number}} 上次合法点
 */
class SessionCursor {
  constructor(cursorFile) {
    this.cursorFile = cursorFile;
    this.state = { file: null, offset: 0 };
    if (fs.existsSync(cursorFile)) {
      try { this.state = JSON.parse(fs.readFileSync(cursorFile, 'utf8')); } catch { /* 损坏则从头 */ }
    }
  }

  /** 校验 cursor 与文件实际行数，不一致则从上次合法点重放（FR-16） */
  validFor(sessionFile) {
    if (this.state.file !== sessionFile) return false;
    if (!fs.existsSync(sessionFile)) return false;
    const actualLines = fs.readFileSync(sessionFile, 'utf8').split('\n').length - 1;
    return this.state.offset <= actualLines;
  }

  save(sessionFile, offset) {
    this.state = { file: sessionFile, offset };
    const tmp = `${this.cursorFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state));
    fs.renameSync(tmp, this.cursorFile);
  }

  get offset() { return this.state.offset; }
}

/** 读取 JSONL，坏行跳过 + 记录（FR-17） */
function readJsonL(file, offset = 0) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out = [];
  const bad = [];
  for (let i = offset; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      out.push({ line: i + 1, obj: JSON.parse(line) });
    } catch {
      bad.push(i + 1); // 坏行：跳过 + 标记未观测（对应预测不计分子分母）
    }
  }
  return { rows: out, badLines: bad };
}

// ---- QA 配对提取（FR-20 离线回测用；正则仅作佐证路径，JD-10） ----

// 正则收紧（诊断修复轮，label-check.md 4.2-4.5）：
//  - 单字/子串误命中全部加语境约束（'别'→否决组合、'对'/'好'→带标点、'重新'→动作词）
//  - MISSING 补全中文疑问标记（吗/呢/是否/有没有/怎么…）
const ACCEPT_RE = /(很好|可以[，。！]|OK|ok|不错|没问题|继续|对[，。！]|(?<!不是)对的|好啊|好的|好[，。！]|就这样|同意|批准|采纳|(?<!不)好$|keep)/;
const MINOR_RE = /(小改|微调|调整|补充|加一点|细节|顺便|简单改|优化一下)/;
const MAJOR_RE = /(不对|不是这样|方向错|重新(做|写|设计|规划|搞|来|建模)|重做|重写|大改|根本|彻底|换一个|从头(来|做|写|设计|规划))/;
const REJECT_RE = /(不行|不要(做|这|那|用)|算了|(?<!不是)放弃|停(下|止|工|手|掉)|别(做|要|用|碰|改|动|再|这样|急|偷懒|直接|停|换)|取消|pass\s*掉|不做(考虑|了|这个|那个|这种)|太复杂|砍掉|真的复杂)/;
const MISSING_RE = /(\?|？|吗|呢|是否|能否|能不能|可否|有没有|要不要|需不需要|什么意思|为什么|怎么做|怎么|如何|哪些|什么|具体是什么|具体怎么做|说明一下|举例)/;
/** 语境例外：含继续/别停/不停/不然/就算了 且无强否决词 → 跳过 REJECT 判定（label-check 4.3） */
const CONTINUE_CTX = /继续|别停|不停|不然|就算了/;
const STRONG_REJECT = /不行|砍掉|取消|pass\s*掉|放弃/;
/** 确认式疑问例外（诊断修复轮收窄 guidance 桶）：句尾吗/呢 + 前有 accept 动词（可以/行/好/能…）→ 确认意图，走 accept 链而非 missing-info。
 *  例：'可以发社区了吗'→确认；'为什么验证太慢，剪枝不够快吗'→真引导（带为什么）。 */
const CONFIRM_ACCEPT_VERB = /(可以|行|好|能|没问题|对吧|是吧|行不行|好不好|对不对)/;
const REAL_QUESTION_MARK = /为什么|什么意思|怎么做|如何|哪些|什么|怎么|具体|说明|举例/;

function isConfirmQuestion(text) {
  if (!/[吗呢]$/.test(text)) return false; // 仅句尾吗/呢
  if (REAL_QUESTION_MARK.test(text)) return false; // 真引导标记不豁免
  return CONFIRM_ACCEPT_VERB.test(text);
}

const statsig = require('./statsig');

/** 用户下一轮回应 → 4 类别标签 + missing-info（无法判定 → unobservable）
 *  去模式匹配化：missing-info 主判定 = statsig.questionProb（语料统计概率 ≥0.6），正则 MISSING_RE 降级 fallback。 */
function labelUserReply(text) {
  if (!text || !text.trim()) return 'unobservable';
  const qProb = statsig.questionProb(text);
  if ((qProb >= 0.6 || MISSING_RE.test(text)) && !isConfirmQuestion(text)) return 'missing-info';
  if (!(CONTINUE_CTX.test(text) && !STRONG_REJECT.test(text))) {
    if (REJECT_RE.test(text)) return 'reject';
  }
  if (MAJOR_RE.test(text)) return 'major-change';
  if (MINOR_RE.test(text)) return 'minor-change';
  if (ACCEPT_RE.test(text)) return 'accept';
  return 'unobservable';
}

/**
 * 标签二次校验（数据清洗：降低已知正则误标模式——label-check 实测对抗样本 65% 误标）。
 * 保留原始 label 与 cleaned 双字段；cleaned 优先修正已知模式，其余与 label 相同。
 * 已知误标模式：
 *  - '不错'/'没问题'/'还可以' 开头 → accept（非 reject）
 *  - '继续'/'接着'/'往下'（且非'别停/先停'）→ accept 执行指令（非 reject）
 *  - 质疑/追问句式（为什么/能否/是不是/怎么/如何/什么 开头）→ missing-info
 *  - '不要紧'/'别担心'/'没关系' → accept 语境（非 reject）
 * @param {string} label labelUserReply 原始标签
 * @param {string} reply 用户回应原文
 * @returns {{label: string, cleaned: string}}
 */
function tagCleaned(label, reply) {
  if (!reply || !String(reply).trim()) return { label, cleaned: label };
  const r = String(reply).trim();
  let cleaned = label;
  if ((label === 'reject' || label === 'major-change') && /^(不错|没问题|还可以|挺好的|很可以)/.test(r)) {
    cleaned = 'accept';
  } else if (label === 'reject' && /(继续|接着|往下|接着做|继续做)/.test(r) && !/(别停|先停|别继续|不要再)/.test(r)) {
    cleaned = 'accept';
  } else if (label === 'reject' && /(不要紧|别担心|没关系|不碍事)/.test(r)) {
    cleaned = 'accept';
  } else if (label !== 'missing-info' && /^(为什么|为何|能否|能不能|可不可以|要不要|是否|怎么|如何|什么|哪些|哪个)/.test(r)) {
    cleaned = 'missing-info';
  }
  return { label, cleaned };
}

/** 自动化/编排注入消息标记（诊断修复轮：子代理 fork 注入、结对审计自动消息、代理输出混入 user 行） */
const ORCHESTRATION_RE =
  /Task: You are a delegated subagent|## Acceptance Contract|acceptance-report|结对审计|审计未通过|Background task completed|核实完毕|已发布。|蔼石:|^✅|^⚠/;

/**
 * 从 pi 会话 JSONL 提取 QA 配对：代理产出 → 用户下一轮回应（FR-20）
 * 支持两种行格式：
 *  - 简单：{role:'user'|'assistant', content/text, ts?}
 *  - pi 事件流：{type:'message', timestamp:ISO, message:{role, content:[{type:'text',text}], timestamp:ms}}
 * 诊断修复轮：排除带 parentId 的 fork 注入行、编排/审计自动化行。
 * 消息级去重依据：每行事件顶层 id 唯一（同文件内），resume/fork 重复序列化保留原始 id
 * （跨文件同 id = 同一消息，需去重）。pair 携带 msgId = 用户回应事件 id；同 topic 多次真实回应（不同消息）id 不同，必须保留。
 * @returns {Array<{topic:string, reply:string, label:string, ts:number, sessionId:string, msgId:string}>}
 */
function extractQAPairs(sessionFile, sessionId, opts = {}) {
  const includeUnobservable = !!opts.includeUnobservable;
  const { rows, badLines } = readJsonL(sessionFile);
  const pairs = [];
  let pendingProducer = null;
  for (const { obj } of rows) {
    // pi 事件格式适配：message 事件 → 内部 message 对象
    const ev = obj.type === 'message' && obj.message && typeof obj.message === 'object' ? obj.message : obj;
    const role = ev.role || (obj.type === 'user' ? 'user' : 'assistant');
    let text = ev.content || ev.text || '';
    if (Array.isArray(text)) {
      // content 数组：只取 text 块（FR-17 坏内容不参与）
      text = text
        .filter((c) => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join(' ');
    }
    if (typeof text !== 'string') continue;
    const rawTs = ev.timestamp ?? ev.ts ?? obj.timestamp ?? obj.ts;
    const ts = typeof rawTs === 'number' ? rawTs : (rawTs ? Date.parse(rawTs) : 0) || 0;
    if (role === 'user' || obj.type === 'user') {
      // 诊断修复轮：编排/审计自动化消息（子代理 fork 注入、结对审计自动消息）→ 跳过，不打断配对。
      // 注：pi 会话所有消息顶层均带 parentId（消息树结构），不能作为 fork 标记——仅用文本特征识别。
      if (ORCHESTRATION_RE.test(text)) continue;
      if (pendingProducer) {
        const label = labelUserReply(text);
        if (label !== 'unobservable' || includeUnobservable) {
          // 数据清洗：标签二次校验（cleaned），保留原始 label 双字段
          const { cleaned } = tagCleaned(label, text);
          // msgId = 用户回应事件顶层 id（消息级唯一）；无 id 的简单格式 → fallback 指纹
          const msgId = obj.id || `no-id:${sessionId}:${ts}:${text.slice(0, 80)}`;
          pairs.push({
            topic: pendingProducer.topic || pendingProducer.text,
            reply: text,
            label,
            cleaned: label === 'unobservable' ? 'unobservable' : cleaned,
            ts: ts || pendingProducer.ts || 0,
            sessionId,
            msgId,
          });
        }
        pendingProducer = null;
      }
    } else if (role === 'assistant' && text.trim()) {
      // 有产出（文本）→ 记为待配对代理产出；空产出（error/timeout）忽略
      pendingProducer = { text: text.slice(0, 400), ts, topic: ev.topic }; // 截断 200→400（F-5：len:long 可达）
    }
  }
  return { pairs, badLines };
}

module.exports = { extractSignals, noiseClass, SessionCursor, readJsonL, extractQAPairs, labelUserReply, tagCleaned, EPSILON };
