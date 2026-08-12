/**
 * follow-me（提灯）纯算法库最小示例
 *
 * 演示 4 个核心算法 API（不依赖 CLI/宿主）：
 *   buildProfile / predictReaction / gateDecision / goalAchievement
 * 附：Lantern 宿主 4 事件集成（可选）。
 *
 * 运行: node examples/basic-host.js
 */
const path = require('path');
const os = require('os');
const { buildProfile, predictReaction, gateDecision, goalAchievement, Lantern } = require('../src/index');

const show = (label, obj) =>
  console.log(`\n[${label}]`, obj && typeof obj === 'object' ? JSON.stringify(obj).slice(0, 400) : obj);

async function main() {
  // ── 1. 用户模型构建（per-user 管线；sessionsDir 可指向任意用户会话目录）
  //    无会话目录时省略 → 冷启动（predictReaction 仍可用，低置信走暴露）
  const profile = { /* 冷启动 */ };

  // ── 2. 预测用户反应（LLM 模拟用户思维；llm:true 时返回 llmInput 供宿主送 LLM）
  const reaction = predictReaction({
    producer: '导出模块重构方案：删除 120 行重复代码，测试 128/128 通过',
    sessionContext: '用户此前要求重构并强调测试覆盖',
    profile,
    llm: true,
  });
  show('predictReaction', {
    intentCategory: reaction.intentCategory,
    confidence: reaction.confidence,
    predictedIntent: reaction.predictedIntent,
    requireExposure: reaction.requireExposure,
    infoScore: reaction.infoScore && reaction.infoScore.score,
    painPointCandidates: reaction.painPointCandidates && reaction.painPointCandidates.candidates,
  });

  // ── 3. 代言门禁决策（该收口 / 该追问 / 该暴露）
  const gate = gateDecision({
    producer: '导出模块重构方案：删除 120 行重复代码，测试 128/128 通过',
    sessionContext: '',
    profile,
  });
  show('gateDecision', {
    action: gate.action,
    shouldStop: gate.shouldStop,
    question: gate.question,
    requireExposure: gate.requireExposure,
  });

  // ── 4. 目标达成评估（数学评分；llm:true 返回 judge-input 行）
  const ga = goalAchievement({
    producer: '导出模块重构方案',
    predictedIntent: reaction.predictedIntent,
    reply: '测试覆盖够了吗？补 E2E',
    llm: true,
  });
  show('goalAchievement(LLM 模式)', { verdict: ga.verdict, llmInput: ga.llmInput });

  // ── 附：Lantern 宿主 4 事件集成（可选）
  const dataDir = path.join(os.tmpdir(), `follow-me-example-${process.pid}`);
  const lantern = new Lantern({ dataDir });
  lantern.emit({ type: 'task-start', goal: '重构导出模块', acceptance: ['单元测试通过'], confirmed: true });
  const cp = lantern.emit({ type: 'checkpoint', topic: '重构完成，128/128 通过', ctx: { advSeen: 0, guidSeen: 0, stage: 0.5 } });
  show('Lantern checkpoint', { predicted: cp.prediction && cp.prediction.predictedIntent, requireExposure: cp.requireExposure });
  lantern.emit({ type: 'user-choice', prediction: cp.prediction, label: 'minor-change', source: 'exposure' });
  const done = lantern.emit({ type: 'deliverable-done', accepted: true, acceptanceItems: ['单元测试通过'] });
  show('Lantern 验收', done);
  console.log('\n✅ 算法库示例完成');
}

main().catch((e) => {
  console.error('示例失败:', e);
  process.exit(1);
});
