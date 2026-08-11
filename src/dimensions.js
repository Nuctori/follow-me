/**
 * 提灯 v0.1 — FR-23 启发式维度发现（用户建模升级）
 * 维度不手动预设：从用户语料自动发现（词云/主题簇），维度数自适应（10~40），
 * 随定期重建重新发现。零依赖统计：
 *   分句 → 停用词过滤 → 2-gram 特征词（df 过滤 2<df<80%）→ 同句共现图
 *   → 贪心聚类（共现强度阈值自适应）→ 每簇 {name, words 词云, coverage, reactionStats}
 */
const { labelUserReply } = require("./extractor");

// 停用词：中文虚词/礼貌词/通用动词（按 2-gram 与 ascii 词匹配）
const STOPWORDS = new Set([
  // 礼貌/客套
  "谢谢", "感谢", "辛苦了", "麻烦", "抱歉", "不好意思", "多谢", "帮忙",
  // 指示词/代词
  "这个", "那个", "这些", "那些", "我们", "你们", "他们", "咱们", "这里", "那里", "自己",
  "一个", "一种", "一些", "这次", "这个项目", "当前",
  // 虚词/功能词
  "一下", "什么", "怎么", "怎样", "如何", "为什么", "是否", "可以", "应该", "需要",
  "没有", "不是", "就是", "还是", "但是", "因为", "所以", "如果", "那么", "然后",
  "现在", "已经", "之前", "之后", "时候", "地方", "东西", "事情", "情况", "结果",
  "方式", "方法", "最后", "首先", "真的", "觉得", "感觉", "认为", "看到", "知道",
  "希望", "想要", "进行", "来说", "一样", "每次", "这些", "那种", "很", "都",
  // 单字（对 ascii/噪声）
  "的", "了", "是", "在", "有", "和", "就", "都", "而", "及", "与", "着", "或",
  "很", "最", "被", "把", "让", "向", "从", "对", "为", "于",
]);

const SENT_SPLIT = /[。！？!?；;\n]/;
const TOKEN_RE = /[\u4e00-\u9fa5]+|[A-Za-z0-9_]{2,}/g;

/**
 * 分词 → 2-gram 特征集合（CJK 运行取全部 2-gram；ascii 词整词小写）
 * @param {string} text
 * @returns {string[]} 去重 gram 列表
 */
function tokenize(text) {
  if (!text || typeof text !== "string") return [];
  const grams = new Set();
  for (const sent of text.split(SENT_SPLIT)) {
    const tokens = sent.match(TOKEN_RE) || [];
    for (const tok of tokens) {
      if (STOPWORDS.has(tok)) continue;
      if (/^[\u4e00-\u9fa5]+$/.test(tok)) {
        if (tok.length < 2) continue;
        for (let i = 0; i + 1 < tok.length; i++) {
          const g = tok.slice(i, i + 2);
          if (!STOPWORDS.has(g)) grams.add(g);
        }
      } else {
        const g = tok.toLowerCase();
        if (g.length >= 2 && !STOPWORDS.has(g)) grams.add(g);
      }
    }
  }
  return [...grams];
}

/** 并查集（阈值聚类用） */
class UnionFind {
  constructor() {
    this.parent = new Map();
  }
  add(x) {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }
  find(x) {
    let r = x;
    while (this.parent.get(r) !== r) r = this.parent.get(r);
    let cur = x;
    while (this.parent.get(cur) !== r) {
      const next = this.parent.get(cur);
      this.parent.set(cur, r);
      cur = next;
    }
    return r;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

/** 给定共现边权重阈值 → 簇（≥2 个 gram） */
function clustersAt(edges, vocab, threshold) {
  const uf = new UnionFind();
  for (const g of vocab) uf.add(g);
  for (const e of edges) if (e.w >= threshold) uf.union(e.a, e.b);
  const groups = new Map();
  for (const g of vocab) {
    const r = uf.find(g);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(g);
  }
  return [...groups.values()].filter((c) => c.length >= 2);
}

/**
 * 从用户消息语料发现维度簇（FR-23）
 * @param {string[]} messages 用户回复文本数组（仅用户回复，非代理产出）
 * @param {object} [opts] {minClusters=10, maxClusters=40, maxClustersTop=15}
 * @returns {Array<{name:string, words:string[], coverage:number, reactionStats:object}>}
 *   name=簇内最高 tf-idf gram；words=词云 top 10；coverage=覆盖消息比例；
 *   reactionStats=簇覆盖消息的 accept/guidance/adversarial 粗标分布。
 */
function buildDimensions(messages, opts = {}) {
  const minClusters = opts.minClusters ?? 10;
  const maxClusters = opts.maxClusters ?? 40;
  const maxClustersTop = opts.maxClustersTop ?? 15;
  // 1. 文档 = 每消息 gram 集合；df 统计
  const docs = [];
  const df = new Map();
  for (const m of messages) {
    const gs = tokenize(m);
    if (gs.length < 2) continue;
    const set = new Set(gs);
    docs.push({ set, text: m });
    for (const g of set) df.set(g, (df.get(g) || 0) + 1);
  }
  if (docs.length < 5) return [];
  const n = docs.length;
  // 2. df 过滤：2 < df < 80% 文档
  const dfMin = 3;
  const dfMax = Math.max(dfMin, Math.ceil(0.8 * n));
  const vocab = [...df.keys()].filter((g) => df.get(g) >= dfMin && df.get(g) <= dfMax);
  if (vocab.length < 4) return [];
  const vocabSet = new Set(vocab);
  const docGrams = docs.map((d) => ({ set: new Set([...d.set].filter((g) => vocabSet.has(g))), text: d.text }));
  // 3. idf（用于簇命名：簇内最高 idf gram = 最具区分度词）
  const idf = new Map();
  for (const g of vocab) idf.set(g, Math.log((n + 1) / (df.get(g) + 1)) + 1);
  // 4. 同句共现边（同文档内 gram 两两共现）
  const edgeW = new Map();
  const key = (a, b) => (a < b ? a + "\u0000" + b : b + "\u0000" + a);
  for (const d of docGrams) {
    const arr = [...d.set];
    for (let i = 0; i < arr.length; i++)
      for (let j = i + 1; j < arr.length; j++) {
        const k = key(arr[i], arr[j]);
        edgeW.set(k, (edgeW.get(k) || 0) + 1);
      }
  }
  const edges = [...edgeW.entries()].map(([k, w]) => ({ a: k.split("\u0000")[0], b: k.split("\u0000")[1], w }));
  if (!edges.length) return [];
  // 大数组禁用 ... 展开进 Math.max（栈溢出）；循环求最大权重
  let maxW = 1;
  for (const e of edges) if (e.w > maxW) maxW = e.w;
  // 5. 自适应阈值：从高到低找首个簇数 ≤ maxClusters 的阈值；不足 minClusters 则继续降低
  const weights = new Set();
  for (const e of edges) weights.add(e.w);
  weights.add(1);
  const thresholds = [...weights].sort((a, b) => b - a).slice(0, 30);
  let clusters = clustersAt(edges, vocab, maxW);
  for (const t of thresholds) {
    clusters = clustersAt(edges, vocab, t);
    if (clusters.length <= maxClusters) break;
  }
  if (clusters.length < minClusters) {
    for (const t of thresholds) {
      clusters = clustersAt(edges, vocab, t);
      if (clusters.length >= minClusters) break;
    }
  }
  // 6. 每簇 → {name, words, coverage, reactionStats}
  const result = clusters
    .map((c) => {
      const topByTfidf = c
        .map((g) => ({ g, v: idf.get(g) }))
        .sort((a, b) => b.v - a.v);
      const name = topByTfidf[0].g;
      const words = topByTfidf.slice(0, 10).map((x) => x.g);
      const covered = docGrams.filter((d) => c.some((g) => d.set.has(g)));
      const stats = { accept: 0, guidance: 0, adversarial: 0, other: 0 };
      for (const d of covered) {
        const lab = labelUserReply(d.text);
        if (lab === "accept") stats.accept += 1;
        else if (lab === "missing-info") stats.guidance += 1;
        else if (["reject", "minor-change", "major-change"].includes(lab)) stats.adversarial += 1;
        else stats.other += 1;
      }
      const tot = covered.length || 1;
      return {
        name,
        words,
        coverage: Math.round((covered.length / n) * 1000) / 1000,
        reactionStats: {
          acceptRate: Math.round((stats.accept / tot) * 1000) / 1000,
          guidanceRate: Math.round((stats.guidance / tot) * 1000) / 1000,
          adversarialRate: Math.round((stats.adversarial / tot) * 1000) / 1000,
          n: covered.length,
        },
      };
    })
    .sort((a, b) => b.coverage - a.coverage);
  return result.slice(0, maxClustersTop);
}

module.exports = { buildDimensions, tokenize, STOPWORDS };
