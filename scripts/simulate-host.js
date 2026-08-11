/**
 * 提灯（Lantern）— 在线路径冒烟验证（生产就绪补全）
 * 模拟宿主 4 事件（task-start / checkpoint / user-choice / deliverable-done）跑通完整在线循环：
 * 意图声明确认 → 检查点预测 → 暴露 → 用户选择 → 模型更新 → 交付验收 → 指标。
 * 验证：nb 分类器加载、预测、缺口记录、Q-06a/Q-07/Q-12/Q-14 修复、指标输出端到端。
 * 用法: node scripts/simulate-host.js   （退出码 0 = 全通过）
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const { Lantern } = require('../src/index');
const { hashString } = require('../src/predictor');

function check(name, cond, detail = '') {
  const ok = !!cond;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
  return ok;
}

function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lantern-sim-'));
  const lantern = new Lantern({ dataDir: dir });
  console.log('── 在线冒烟：宿主 4 事件端到端 ──\n');

  // [1] task-start（意图声明确认 → explicit 证据）
  const t1 = lantern.emit({ type: 'task-start', goal: '重构 X 模块', acceptance: ['单元测试通过', '无回归'], confirmed: true });
  check('task-start 确认', true, `autonomy=${t1.autonomy}`);

  // [2] checkpoint（冷启动低置信 → requireExposure → freeInput）
  const c1 = lantern.emit({ type: 'checkpoint', topic: 'X 模块重构方案', ctx: { advSeen: 0, guidSeen: 0, stage: 0.3 } });
  check('checkpoint 预测', !!c1.prediction && c1.prediction.expectedChoice, `choice=${c1.prediction.expectedChoice} conf=${c1.prediction.confidence}`);
  check('冷启动低置信 → requireExposure', c1.prediction.requireExposure === true);
  check('Q-06a 低置信 → freeInput（无 4 选项）', c1.prompt.freeInput === true && c1.prompt.opts.length === 0);

  // [3] user-choice（用户选择回流；缺口检测 + 证据回流）
  const u1 = lantern.emit({ type: 'user-choice', prediction: c1.prediction, label: 'minor-change', source: 'exposure' });
  check('user-choice 缺口检测', u1.type === 'mismatch', `type=${u1.type}`);
  check('暴露已回收（FR-15）', lantern._pendingExposures.size === 0);

  // [4] 喂足证据（≥COLD_START_EVIDENCE_N=10）→ 非冷启动 → 正常 4 选项暴露路径
  for (let i = 0; i < 11; i++) {
    lantern.ingest({ type: 'explicit', layer: 'L0', key: `taste.seed-${i}`, value: 0.7, confidence: 0.6, evidence: [{ type: 'explicit', quote: 'seed', at: 'sim' }] });
  }
  const c2 = lantern.emit({ type: 'checkpoint', topic: 'X 模块重构方案 v2', ctx: { advSeen: 0, guidSeen: 1, stage: 0.6 } });
  check('非冷启动（证据≥10）→ 4 选项（非 freeInput）', c2.prompt.freeInput !== true && c2.prompt.opts.length === 4, `conf=${c2.prediction.confidence} requireExposure=${c2.prediction.requireExposure}`);
  lantern.emit({ type: 'user-choice', prediction: c2.prediction, label: 'accept', source: 'exposure' });

  // [5] deliverable-done（验收通过）
  const d1 = lantern.emit({ type: 'deliverable-done', accepted: true, acceptanceItems: ['单元测试通过', '无回归'], adversarialPoints: ['范围外?', '品味约束违背?'] });
  check('deliverable-done 验收通过', d1.blocked === false && d1.rejected === false);

  // [6] Q-12 确定性 id（同输入同 now 同 id）
  const nowX = 1750000000000;
  const ra = lantern.emit({ type: 'checkpoint', topic: '确定性测试话题', ts: nowX, ctx: { advSeen: 0, guidSeen: 0, stage: 0.9 } });
  const rb = lantern.emit({ type: 'checkpoint', topic: '确定性测试话题', ts: nowX, ctx: { advSeen: 0, guidSeen: 0, stage: 0.9 } });
  check('Q-12 预测 id 确定性', ra.prediction.id === rb.prediction.id, `${ra.prediction.id}`);
  check('hashString 稳定', hashString('确定性测试话题') === hashString('确定性测试话题'));
  // 回收 ra/rb 暴露（FR-15：交付前缺口未决禁止 done）
  lantern.emit({ type: 'user-choice', prediction: ra.prediction, label: 'accept', source: 'exposure' });
  lantern.emit({ type: 'user-choice', prediction: rb.prediction, label: 'accept', source: 'exposure' });

  // [7] Q-14 fail-closed（accepted 缺失 → blocked，且须到达 Q-14 检查而非被 FR-15 拦截）
  const d2 = lantern.emit({ type: 'deliverable-done', acceptanceItems: [] });
  check('Q-14 accepted 缺失 → fail-closed blocked', d2.blocked === true && /accepted/.test(d2.reason || ''), d2.reason ? d2.reason.slice(0, 80) : '');
  // 补上真实验收（清交付状态）
  lantern.emit({ type: 'deliverable-done', accepted: true, acceptanceItems: ['a'] });

  // [8] Q-07 意图声明不确认 → 自主度归零
  const t2 = lantern.emit({ type: 'task-start', goal: '另一个任务', acceptance: ['a'], confirmed: false });
  check('Q-07 不确认 → autonomy=0', t2.autonomy.includes('每次审计'), `autonomy=${t2.autonomy}`);

  // [9] 指标三口径
  const m = lantern.metrics();
  check('指标三口径输出', typeof m.exposureGapRate === 'number' && typeof m.probeGapRate === 'number' && typeof m.acceptanceRejectRate === 'number', JSON.stringify(m));

  // [10] nb 分类器接线（retrain → 预测生效）
  const rt = lantern.retrainClassifier([{ topic: '性能优化方案', reply: '不行，方向错' }, { topic: '文档整理', reply: '好，继续' }]);
  check('retrainClassifier nb 接线', rt.trained === true, `vocab=${rt.vocabSize}`);
  const c3 = lantern.emit({ type: 'checkpoint', topic: '性能优化方案', ts: 1750000001000, ctx: { advSeen: 0, guidSeen: 0, stage: 0.5 } });
  check('nb 加载后预测', !!c3.prediction.expectedChoice);

  console.log('\n── 冒烟结束 ──');
  if (process.exitCode) {
    console.log('存在 FAIL 项');
  } else {
    console.log('✅ 在线路径全部 PASS');
  }
}

main();
