#!/usr/bin/env node
/**
 * follow-me CLI 入口（bin）
 * 用法：
 *   follow-me                 # 帮助信息
 *   follow-me demo            # 运行自检
 *   follow-me backtest        # 真实会话回测
 */


const path = require('path');

function help() {
  console.log(`
follow-me（提灯）v0.1 — 用户意图代言人

用法:
  follow-me demo           运行自检（测量系统验证，node demo.js）
  follow-me backtest       真实会话回测（node run-backtest-real.js [--predict|--judge|--score|--clean]）
  follow-me init           初始化数据目录（创建 ./data/model.json）

宿主集成（Node API）:
  const { Lantern } = require('follow-me');
  const lantern = new Lantern({ dataDir: './data' });
  lantern.handle('task-start', { task: '...' });        // 任务开始 → 意图声明
  lantern.handle('checkpoint', { deliverable: '...' }); // 检查点 → 预测+暴露
  lantern.handle('user-choice', { choice: '...' });     // 用户选择 → 更新模型
  lantern.handle('deliverable-done', { accepted: true }); // 交付 → 验收审计

文档: README.md / DESIGN.md / REQUIREMENTS.md / VERIFICATION.md
`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'help';
  switch (cmd) {
    case 'demo': {
      const { spawnSync } = require('child_process');
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'demo.js')], { stdio: 'inherit' });
      process.exit(r.status ?? 1);
      break;
    }
    case 'backtest': {
      const { spawnSync } = require('child_process');
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'run-backtest-real.js'), ...args.slice(1)], { stdio: 'inherit' });
      process.exit(r.status ?? 1);
      break;
    }
    case 'init': {
      const { Lantern } = require('../src/index');
      const dir = args[1] || './data';
      const l = new Lantern({ dataDir: dir });
      l.store.commit();
      console.log(`[follow-me] 已初始化数据目录: ${dir}`);
      break;
    }
    default:
      help();
  }
}

main().catch((e) => {
  console.error('[follow-me] 错误:', e.message);
  process.exit(1);
});
