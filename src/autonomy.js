
/**
 * 提灯（Lantern）v0.1 — autonomy（FR-12/FR-07）
 * 手动旋钮（试点期）+ 离散操作映射 + 滞回规则（自动调节器后续实现须遵守）
 * + 暴露数下限守卫（近 N 天暴露数 < 阈值 → 不得升档，fail-closed）。
 */
const LEVELS = [
  { level: 0, label: '每次审计 + 执行前确认' },
  { level: 0.3, label: '执行前确认' },
  { level: 0.7, label: '仅交付审计' },
  { level: 1.0, label: '免审计直出验收清单' },
];

const HYSTERESIS = { up: { taskStreak: 3, gapRateBelow: 0.2 }, down: { tasks: 1, gapRateAbove: 0.4 } };

class Autonomy {
  constructor() {
    this.current = 0.3; // 默认浅层（fail-closed 起步）
    this.max = 1.0;
    this.history = [];
  }

  /** 手动旋钮（FR-12 v0.1 试点期） */
  set(level, reason = 'manual', now = Date.now()) {
    if (!LEVELS.some((l) => l.level === level)) throw new Error(`invalid autonomy level: ${level}`);
    if (level > this.max) throw new Error(`exceeds user-set max ${this.max}`);
    const prev = this.current;
    this.current = level;
    this.history.push({ from: prev, to: level, reason, ts: now });
    return { from: prev, to: level };
  }

  setMax(max) { this.max = max; }

  label() { const l = LEVELS.find((x) => x.level === this.current); return l ? l.label : String(this.current); }

  /**
   * 滞回规则（FR-12，纯函数供单测；自动调节器后续实现须遵守）：
   * 升档需连续 3 任务缺口率 < 0.2；降档 1 任务 > 0.4。
   * @param {number[]} recentTaskGapRates 最近任务缺口率序列
   * @param {number} exposureRecent 近 N 天暴露数
   * @param {number} exposureFloor 暴露数下限（FR-07 fail-closed）
   * @returns {'up'|'down'|'hold'}
   */
  static decideMove(recentTaskGapRates, exposureRecent, exposureFloor) {
    if (exposureRecent < exposureFloor) return 'hold'; // 暴露数不足不得升档
    const last = recentTaskGapRates[recentTaskGapRates.length - 1];
    if (last === undefined) return 'hold';
    if (recentTaskGapRates.length >= HYSTERESIS.up.taskStreak &&
        recentTaskGapRates.slice(-HYSTERESIS.up.taskStreak).every((r) => r < HYSTERESIS.up.gapRateBelow)) {
      return 'up';
    }
    if (last > HYSTERESIS.down.gapRateAbove) return 'down';
    return 'hold';
  }
}

module.exports = { Autonomy, LEVELS, HYSTERESIS };
