
/**
 * 提灯（Lantern）v0.1 — intent-store（FR-16/FR-19）
 * L0 品味轴 + 事实层。单写者，原子写（temp + fsync + rename），
 * commit 前 mtime 校验（冲突放弃提交），条目上限淘汰，定期重建。
 * 零依赖纯 JS。
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_ENTRIES = 500;
const REBUILD_DEFAULT = { windowDays: 30, windowSessions: 50 };

/** 证据去重指纹（FR-08：以 (type, quote, at) 为键，幂等） */
function evidenceFingerprint(ev) {
  return `${ev.type}|${ev.quote}|${ev.at}`;
}

class IntentStore {
  /**
   * @param {string} modelFile 模型文件路径
   * @param {object} opts { maxEntries, rebuild }
   */
  constructor(modelFile, opts = {}) {
    this.modelFile = modelFile;
    this.maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
    this.rebuildOpts = Object.assign({}, REBUILD_DEFAULT, opts.rebuild || {});
    this.data = null; // 读侧快照语义：load 一次进内存，commit 原子落盘（NFR-10）
    this._mtime = 0;
  }

  load() {
    if (this.data) return this.data;
    let parsed = null;
    if (fs.existsSync(this.modelFile)) {
      try {
        parsed = JSON.parse(fs.readFileSync(this.modelFile, 'utf8'));
      } catch (err) {
        parsed = null; // 损坏模型文件：按全新启动（下次 commit 原子覆盖），不崩宿主
      }
      if (parsed) this._mtime = fs.statSync(this.modelFile).mtimeMs;
    }
    if (!parsed) {
      this.data = {
        version: 2,
        facts: {},   // 事实层：永不重建（FR-19）
        taste: {},   // L0 品味轴 {key: {key, value, nEvidence, lastUpdated, evidenceFingerprints[]}}
        classifier: null, // 对抗/引导分类器参数（F-2：生产路径持久化，learnNaiveBayes 产物）
        recentPairs: [], // v28 回路闭合：用户选择回流累积的 (topic,label) 配对（无参 retrainClassifier 数据源）
        meta: { updatedAt: 0, evidenceCount: 0, rebuildCount: 0 },
      };
    } else {
      this.data = parsed;
    }
    return this.data;
  }

  snapshot() { return this.load(); }

  /**
   * 原子提交（FR-16：temp + fsync + rename，提交前校验 mtime 冲突则放弃）
   * @returns {boolean} true=已落盘，false=冲突放弃（旧模型原样，对齐 NFR-09 update 失败丢弃）
   */
  commit(now = Date.now()) {
    const d = this.load();
    d.meta.updatedAt = now;
    // mtime 校验：磁盘文件若已被其他写者修改则放弃（单写者原则 M3）
    if (fs.existsSync(this.modelFile)) {
      const cur = fs.statSync(this.modelFile).mtimeMs;
      if (this._mtime !== 0 && Math.abs(cur - this._mtime) > 1) return false;
    }
    const dir = path.dirname(this.modelFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.modelFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2), 'utf8');
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.modelFile); // Windows：rename 覆盖已存在文件
    this._mtime = fs.statSync(this.modelFile).mtimeMs;
    return true;
  }

  /**
   * 写入事实层条目（永不重建，FR-19）
   */
  setFact(key, value) {
    const d = this.load();
    d.facts[key] = { key, value, lastUpdated: Date.now() };
    return this;
  }

  /**
   * L0 品味轴更新（FR-08 幂等：重复证据不双重加权；FR-10 C-10 生效门槛：nEvidence≥2）
   * @param {object} signal 提取信号（含 evidence 供去重）
   * @returns {object|null} 更新后的条目，未通过门槛返回 null（已登记证据但不生效）
   */
  applySignal(signal, now = Date.now()) {
    const d = this.load();
    const fp = signal.evidence ? evidenceFingerprint(signal.evidence[0] || { type: signal.type, quote: '', at: '' }) : `${signal.type}|${signal.key}|${now}`;
    let entry = d.taste[signal.key];
    if (!entry) {
      entry = { key: signal.key, value: 0, nEvidence: 0, lastUpdated: now, evidenceFingerprints: [] };
      d.taste[signal.key] = entry;
    }
    if (!entry.evidenceFingerprints.includes(fp)) {
      entry.evidenceFingerprints.push(fp);
      entry.nEvidence += 1;
      d.meta.evidenceCount += 1;
    }
    // value 向信号靠拢（一致率驱动，C-01 实现层裁剪：无衰减数学）
    const w = signal.type === 'explicit' ? 0.5 : 0.3;
    entry.value = Math.min(1, entry.value + w * (signal.value - entry.value));
    entry.lastUpdated = now;
    this._enforceLimit();
    return entry;
  }

  /** 条目超限按 lastUpdated 淘汰（FR-16/NFR-08） */
  _enforceLimit() {
    const d = this.load();
    const keys = Object.keys(d.taste);
    if (keys.length <= this.maxEntries) return;
    keys.sort((a, b) => d.taste[a].lastUpdated - d.taste[b].lastUpdated);
    for (let i = 0; i < keys.length - this.maxEntries; i++) delete d.taste[keys[i]];
  }

  /** 生效条目（独立证据数 ≥2，C-10 裁决） */
  activeTaste() {
    const d = this.load();
    const out = {};
    for (const [k, e] of Object.entries(d.taste)) {
      if (e.nEvidence >= 2) out[k] = e;
    }
    return out;
  }

  evidenceCount() { return this.load().meta.evidenceCount; }

  /**
   * 定期重建（FR-19）：从窗口 QA 数据重建"算法参数"，事实层永不重建。
   * v0.1 重建语义 = 重置 taste 条目权重为窗口内一致率，超窗证据自然遗忘。
   * @param {Array<{signal, ts}>} windowSignals 最近窗口内的信号（含时间戳）
   */
  rebuild(windowSignals, now = Date.now()) {
    const d = this.load();
    const facts = d.facts; // 保留
    const agg = {};
    for (const { signal } of windowSignals) {
      const a = (agg[signal.key] ||= { sum: 0, n: 0, fps: new Set() });
      a.sum += signal.value;
      a.n += 1;
      if (signal.evidence) a.fps.add(evidenceFingerprint(signal.evidence[0] || { type: signal.type, quote: '', at: '' }));
    }
    const newTaste = {};
    for (const [k, a] of Object.entries(agg)) {
      newTaste[k] = {
        key: k,
        value: Math.round((a.sum / a.n) * 100) / 100,
        nEvidence: a.fps.size,
        lastUpdated: now,
        evidenceFingerprints: [...a.fps],
      };
    }
    d.taste = newTaste; // 重建即遗忘：窗口外条目消失
    d.facts = facts;    // 事实层永不重建
    d.meta.rebuildCount += 1;
    return d;
  }

  /** 对抗/引导分类器参数存取（F-2：回测学到的参数持久化 → 生产预测加载） */
  setClassifier(model) {
    const d = this.load();
    d.classifier = model;
    return this;
  }

  classifier() {
    const d = this.load();
    return d.classifier || null;
  }

  /** v28 回路闭合：累积用户选择配对 (topic,label) 供无参 retrainClassifier 重训（上限防无界增长） */
  appendChoicePair(topic, label, ts = Date.now()) {
    const d = this.load();
    if (!Array.isArray(d.recentPairs)) d.recentPairs = [];
    d.recentPairs.push({ topic: String(topic || '').slice(0, 400), label, ts });
    if (d.recentPairs.length > 2000) d.recentPairs.shift();
    this.commit(ts); // review M1：立即落盘——回流配对不随宿主退出静默丢失
    return this;
  }
}

module.exports = { IntentStore, evidenceFingerprint, REBUILD_DEFAULT };
