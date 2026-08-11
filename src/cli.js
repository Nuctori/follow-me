
/**
 * 提灯（Lantern）v0.1 — CLI 三处提示（FR-03/FR-05/FR-11）
 * ① 任务开始意图声明确认（含验收清单）
 * ② 检查点二选一暴露（含"都不是"逃生口 + 上下文卡片 + 反馈可见性）
 * ③ 交付后验收项清单核对（含对抗性检查点：最可能偏离用户意图的 N 点强制过目）
 * 纯函数，返回用户输入；超时 → 计缺口（fail-closed）。
 */
const readline = require('readline');

const PROMPT_TIMEOUT_MS = 5 * 60 * 1000; // FR-05 超时

/** ① FR-03：意图声明生成与确认 */
function intentDeclaration({ goal, acceptance, tasteConstraints, autonomyLabel }) {
  return {
    goal,
    acceptance,
    tasteConstraints: tasteConstraints || [],
    autonomy: autonomyLabel,
    text: [
      '── 意图声明（FR-03）──',
      `目标: ${goal}`,
      `验收: ${acceptance.join('\n       - ')}`,
      `品味约束: ${tasteConstraints.length ? tasteConstraints.join('; ') : '(无)'}`,
      `自主度: ${autonomyLabel}`,
      '── 确认(回车) / 修改(输入修改内容) / 拒绝(输入"拒绝") ──',
    ].join('\n'),
  };
}

/** ② FR-05：检查点缺口暴露（二选一 + 逃生口 + 上下文卡片）；Q-06a：低置信（requireExposure）→ 直接自由输入 */
function exposurePrompt(prediction, confidenceLabel) {
  // Q-06a 修复（FR-05）：模型置信度 < 阈值（requireExposure）→ 不给 4 选项，直接自由输入
  if (prediction.requireExposure) {
    return {
      card: [
        '── 缺口暴露（FR-05，低置信 → 自由输入）──',
        `预测: 用户会「${prediction.expectedChoice}」(${confidenceLabel})`,
        `依据条目: ${prediction.basisKeys.length ? prediction.basisKeys.join(', ') : '(冷启动 prior)'}`,
        '模型置信度低于阈值——请直接输入你的真实想法、补充或纠正（自由输入，非选项选择）:',
      ].join('\n'),
      opts: [],
      freeInput: true,
    };
  }
  const opts = [
    { cls: 'accept', desc: '接受预测：符合预期，继续' },
    { cls: 'minor-change', desc: '小改：方向对，需微调' },
    { cls: 'major-change', desc: '大改：方向不对，需调整' },
    { cls: 'reject', desc: '拒绝：不是我要的' },
  ];
  const card = [
    '── 缺口暴露（FR-05）──',
    `预测: 用户会「${prediction.expectedChoice}」(${confidenceLabel})`,
    `依据条目: ${prediction.basisKeys.length ? prediction.basisKeys.join(', ') : '(冷启动 prior)'}`,
    `选项后果:`,
    ...opts.map((o, i) => `  ${i + 1}. ${o.cls} — ${o.desc}`),
    `  5. 都不是/自由输入（逃生口）`,
    `反馈如何改变下次行为: 你的选择将作为 ${prediction.requireExposure ? '高权重' : '普通'} 证据回流更新模型`,
  ].join('\n');
  return { card, opts };
}

/** ③ FR-11 简化版：验收项清单核对 + 对抗性检查点 */
function acceptanceChecklist({ items, adversarialPoints }) {
  return {
    items,
    adversarialPoints: adversarialPoints || [],
    text: [
      '── 交付验收（FR-11）──',
      '验收项清单（逐项 通过/不通过）:',
      ...items.map((it, i) => `  ${i + 1}. ${it}`),
      '── 对抗性检查点（强制过目）──',
      '交付物中最可能偏离用户意图的点:',
      ...(adversarialPoints.length ? adversarialPoints.map((a, i) => `  - ${a}`) : ['  (无)']),
      '全部通过输入"通过"；任一项不通过输入该项编号说明问题',
    ].join('\n'),
  };
}

/**
 * 交互执行器（可注入 rl 供测试）
 * @returns {Promise<string|null>} 用户输入；超时返回 null（调用方计缺口）
 */
function promptUser(rl, question, timeoutMs = PROMPT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { done = true; resolve(null); } // 超时 → null（fail-closed）
    }, timeoutMs);
    rl.question(`${question}\n> `, (ans) => {
      if (!done) { done = true; clearTimeout(timer); resolve(ans.trim()); }
    });
  });
}

function makeRL() {
  return readline.createInterface({ input: process.stdin, output: process.stdout });
}

module.exports = { intentDeclaration, exposurePrompt, acceptanceChecklist, promptUser, makeRL, PROMPT_TIMEOUT_MS };
