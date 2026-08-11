/**
 * follow-me 最小宿主集成示例
 *
 * 演示如何把提灯接入任意宿主 agent：
 * 宿主只发 4 个事件（task-start / checkpoint / user-choice / deliverable-done），
 * 提灯返回 意图声明 / 预测 / 缺口 / 审计 结果。
 *
 * 运行: node examples/basic-host.js
 */


const path = require('path');
const os = require('os');
const { Lantern } = require('../src/index');

// 用临时目录隔离本示例的数据（不污染真实模型）
const dataDir = path.join(os.tmpdir(), `follow-me-example-${process.pid}`);
const lantern = new Lantern({ dataDir });

const show = (label, obj) =>
  console.log(`\n[${label}]`, obj && typeof obj === 'object' ? JSON.stringify(obj).slice(0, 300) : obj);

async function main() {
  // ── 事件 1: 任务开始 → 意图声明（目标/验收/品味约束/自主度）
  const start = lantern.emit({
    type: 'task-start',
    goal: '重构导出模块，去掉重复代码',
    acceptance: ['单元测试通过', '无行为回归'],
    confirmed: true,
  });
  show('task-start 意图声明', start.declaration);

  // ── 事件 2: 检查点（交付中间产物）→ 预测用户反应 + 是否需要暴露缺口
  const cp = lantern.emit({
    type: 'checkpoint',
    topic: '导出模块重构方案：删除 120 行重复代码，测试 128/128 通过',
    ctx: { advSeen: 0, guidSeen: 0, stage: 0.3 },
  });
  show('checkpoint 预测', {
    predictedIntent: cp.prediction && cp.prediction.predictedIntent,
    confidence: cp.prediction && cp.prediction.confidence,
    requireExposure: cp.requireExposure,
    source: cp.source,
  });

  // ── 事件 3: 用户选择（真实宿主里来自用户输入；label = 4 类别之一）
  //    主动推翻 = 强证据（FR-06），被动接受 = 弱证据
  const gap = lantern.emit({
    type: 'user-choice',
    prediction: cp.prediction,
    label: 'minor-change', // accept | minor-change | major-change | reject
    source: 'exposure',
  });
  show('user-choice 缺口', gap);

  // ── 事件 4: 交付完成 → 验收审计（fail-closed：缺 accepted 字段即拦下）
  const done = lantern.emit({
    type: 'deliverable-done',
    accepted: true,
    acceptanceItems: ['单元测试通过', '无行为回归'],
    adversarialPoints: ['重构是否超出需求范围？', '是否遗漏验收项？'],
  });
  show('deliverable-done 验收', done);

  // ── 三口径指标（暴露选择缺口率 / 探针缺口率 / 验收拒绝率）
  console.log('\n[指标三口径]', lantern.metrics());

  console.log(`\n✅ 宿主集成示例完成（数据目录: ${dataDir}，可删除）`);
}

main().catch((e) => {
  console.error('示例失败:', e);
  process.exit(1);
});
