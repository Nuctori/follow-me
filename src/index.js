
/**
 * 提灯（Lantern）v0.1 — 入口 API（FR-01 系统边界）
 * 提灯 = 意图代言层，执行器 = 宿主 agent（外部）。
 * 宿主发 4 事件（task-start/checkpoint/user-choice/deliverable-done），
 * 提灯消费事件、返回预测/缺口/审计结果。
 */
const path = require('path');
const fs = require('fs');
const { IntentStore } = require('./store');
const { predict } = require('./predictor');
const { GapDetector } = require('./gapdetect');
const { Autonomy } = require('./autonomy');
const { intentDeclaration, exposurePrompt, acceptanceChecklist } = require('./cli');
const { HOST_EVENTS } = require('./contracts');

class Lantern {
  /**
   * @param {object} opts {dataDir, modelFile, eventsFile}
   */
  constructor(opts = {}) {
    const dir = opts.dataDir || path.join(process.cwd(), 'data');
    this.dataDir = dir;
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    this.store = new IntentStore(opts.modelFile || path.join(dir, 'model.json'));
    this.gaps = new GapDetector(opts.eventsFile || path.join(dir, 'events.jsonl'));
    this.autonomy = new Autonomy();
    this.cursor = null;
    this.nb = this.store.classifier(); // F-2：生产预测加载持久化分类器（回测学到的参数）
    this._pendingExposures = new Set(); // FR-15：未回收的暴露缺口（Q-02 守卫）
  }

  /** 宿主事件入口（FR-01：4 事件） */
  emit(hostEvent) {
    if (!HOST_EVENTS.includes(hostEvent.type)) throw new Error(`unknown host event: ${hostEvent.type}`);
    switch (hostEvent.type) {
      case 'task-start': return this._onTaskStart(hostEvent);
      case 'checkpoint': return this._onCheckpoint(hostEvent);
      case 'user-choice': return this._onUserChoice(hostEvent);
      case 'deliverable-done': return this._onDeliverable(hostEvent);
    }
  }

  /** 信号入口（宿主或 extractor 均可供）：显式声明等 → 模型更新（FR-06/FR-08） */
  ingest(signal, now = Date.now()) {
    const e = this.store.applySignal(signal, now);
    this.store.commit(now);
    return e;
  }

  /** 对抗/引导分类器重训（F-2：宿主提供 QA 配对 → learnNaiveBayes → 持久化 → 生产预测生效） */
  retrainClassifier(pairs, now = Date.now()) {
    if (!Array.isArray(pairs) || pairs.length === 0) return { trained: false, reason: 'no pairs' };
    const { learnNaiveBayes } = require('./classifier');
    const nb = learnNaiveBayes(pairs);
    this.nb = nb;
    this.store.setClassifier(nb).commit(now);
    return { trained: true, vocabSize: nb.vocabSize };
  }

  _onTaskStart(ev) {
    this.gaps.taskStart();
    const decl = intentDeclaration({
      goal: ev.goal || '(未提供)',
      acceptance: ev.acceptance || ['(未提供验收清单)'],
      tasteConstraints: Object.keys(this.store.activeTaste()),
      autonomyLabel: this.autonomy.label(),
    });
    // 确认动作本身 = explicit 级证据（FR-03）
    // 确认动作本身 = explicit 级证据（FR-03）
    if (ev.confirmed) {
      this.ingest({ type: 'explicit', layer: 'L0', key: 'taste.task-confirmed', value: 0.6, confidence: 0.6, evidence: [{ type: 'explicit', quote: 'task-confirmed', at: 'host' }], ts: ev.ts || Date.now() });
    } else {
      // Q-07 修复（FR-03 fail-closed）：意图声明不确认 → 自主度强制归最低档 0（对齐 NFR-09）
      this.autonomy.set(0, 'intent-declaration unconfirmed (FR-03 fail-closed)', ev.ts || Date.now());
    }
    return { declaration: decl, autonomy: this.autonomy.label() };
  }

  _onCheckpoint(ev) {
    const now = ev.ts || Date.now();
    const evidenceCount = this.store.evidenceCount();
    // F-2 + 诊断修复轮 C：生产预测接通分类器 + 会话状态特征（宿主在 ev.ctx 提供 advSeen/guidSeen/stage）
    const pr = predict({ topic: ev.topic || 'checkpoint', store: this.store, evidenceCount, now, nb: this.nb, ctx: ev.ctx });
    const isProbe = this.gaps.shouldProbe();
    const source = isProbe ? 'probe' : 'exposure';
    // FR-07：介入地板由 shouldProbe 保证（每任务 ≥1 次强制暴露）
    const prompt = exposurePrompt(pr, `conf=${Math.round(pr.confidence * 100)}%`);
    // FR-15（Q-02）：暴露已发出（低置信强制或探针）→ 登记待回收，done 前必须回收
    if (pr.requireExposure || isProbe) this._pendingExposures.add(pr.id);
    return { prediction: pr, source, prompt, requireExposure: pr.requireExposure || isProbe };
  }

  /** 用户选择回流（FR-06/FR-08）：被动接受=弱证据、主动推翻=强证据 */
  _onUserChoice(ev) {
    const prediction = ev.prediction;
    const label = ev.label; // 宿主已把用户输入映射为 4 类别（或 null=超时）
    const gap = this.gaps.detect(prediction, label, { source: ev.source || 'exposure', now: ev.ts || Date.now() });
    // FR-15（Q-02）：回收对应暴露（超时缺口也算回收——缺口已计，未决状态解除）
    if (prediction && prediction.id) this._pendingExposures.delete(prediction.id);
    if (gap.type === 'mismatch') {
      // 主动推翻 = 强证据（FR-06/C-11 折中）
      this.ingest({
        type: 'explicit', layer: 'L0', key: `taste.${prediction.topic.slice(0, 10)}`, value: 0.4,
        confidence: 0.7, evidence: [{ type: 'explicit', quote: `override:${label}`, at: 'choice' }], ts: ev.ts || Date.now(),
      });
    } else if (gap.type === 'match' && ev.source === 'exposure') {
      // 被动接受 = 弱证据（accepted，低权重），不参与 L0 强更新（FR-06）
      // v0.1：仅计数，不入模型（防 Goodhart 自我确认，B-07/B-09）
    }
    return gap;
  }

  /** 交付完成（FR-11/FR-13）：验收项清单 + 对抗性检查点；拒绝 → 缺口事件 + 信任恢复 */
  _onDeliverable(ev) {
    // FR-15（Q-02）：缺口未决时禁止进入 done（fail-closed，对齐 H1：状态不得被覆盖丢失）
    if (this._pendingExposures.size > 0) {
      return {
        blocked: true,
        reason: `仍有 ${this._pendingExposures.size} 个未回收的暴露缺口，请先处理（checkpoint 暴露 → user-choice 回收）再交付`,
        pending: [...this._pendingExposures],
      };
    }
    // Q-14 修复（NFR-09 fail-closed）：宿主漏传 accepted 字段 → 默认未决/不放行，禁止静默按通过
    if (typeof ev.accepted !== 'boolean') {
      return {
        blocked: true,
        reason: 'deliverable-done event missing required boolean field accepted: fail-closed, deliverable not released',
        pending: [...this._pendingExposures],
      };
    }
    const rejected = this.gaps.recordAcceptance(ev.accepted);
    if (rejected) {
      this.gaps._append({ type: 'acceptance-reject', ts: ev.ts || Date.now(), item: ev.item || 'deliverable' });
      // FR-13：验收拒绝 = 最高权重缺口，自主度强制重置到浅层
      this.autonomy.set(0, 'acceptance-reject reset', ev.ts || Date.now());
    }
    this.gaps.taskEnd();
    const checklist = acceptanceChecklist({
      items: ev.acceptanceItems || [],
      adversarialPoints: ev.adversarialPoints || ['交付物是否超出需求范围？', '是否遗漏了验收清单中的任何一项？', '实现是否违背了你的品味约束？'],
    });
    return { rejected, blocked: false, autonomy: this.autonomy.label(), checklist };
  }

  metrics() { return this.gaps.rates(); }

  setAutonomy(level, reason) { return this.autonomy.set(level, reason); }

  setAutonomyMax(max) { this.autonomy.setMax(max); }

  activeTaste() { return this.store.activeTaste(); }
}

module.exports = { Lantern };
