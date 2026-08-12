/**
 * 提灯（Lantern）v0.1 — gap-detector + 三口径指标（FR-05/FR-07/FR-10）
 * 缺口检测（机械比对）+ 强制探针 10% + 介入地板（每任务 ≥1 次确认）
 * + 三口径（暴露选择缺口率 / 探针缺口率 / 验收拒绝率）+ 结构化事件流。
 * 指标唯一写者 = gap-detector（FR-16）。
 */
const fs = require("fs");
const path = require("path");

const PROBE_RATIO = 0.1; // FR-07：固定探针比例 10%
const TIMEOUT_MS = 5 * 60 * 1000; // FR-05：超时 5 分钟计缺口（fail-closed）

class GapDetector {
	/**
	 * @param {string} eventsFile 结构化事件流文件（JSONL，CI 可断言，FR-10）
	 */
	constructor(eventsFile) {
		this.eventsFile = eventsFile;
		this.metrics = {
			exposure: { total: 0, gaps: 0 }, // 暴露选择缺口率（体验调节）
			probe: { total: 0, gaps: 0 }, // 探针缺口率（收敛判定，与自主度解耦）
			acceptance: { total: 0, rejected: 0 }, // 验收拒绝率（静默错位代理）
			timeouts: 0,
			taskForceConfirm: 0, // 介入地板计数（FR-07）
		};
		this._inTask = false;
		this._taskBase = null; // 任务内计数快照（taskGapRate 增量口径）
	}

	_append(ev) {
		const dir = path.dirname(this.eventsFile);
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(this.eventsFile, `${JSON.stringify(ev)}\n`, "utf8");
	}

	taskStart() {
		this._inTask = true;
		this.metrics.taskForceConfirm = 0;
		this._taskBase = this._snapshot();
	}

	taskEnd() {
		this._inTask = false;
	}

	/** 任务内计数快照（taskGapRate 用增量口径） */
	_snapshot() {
		const m = this.metrics;
		return {
			exp: m.exposure.total,
			prb: m.probe.total,
			gap: m.exposure.gaps + m.probe.gaps,
		};
	}

	/**
	 * 本任务缺口率（v28 回路闭合：任务粒度增量口径，供自主度自动调节/收敛曲线）。
	 * @returns {{gaps:number,total:number,rate:number}|null} 无暴露事件 → null
	 */
	taskGapRate() {
		const m = this.metrics;
		const base = this._taskBase || { exp: 0, prb: 0, gap: 0 };
		const total = m.exposure.total + m.probe.total - base.exp - base.prb;
		const gaps = m.exposure.gaps + m.probe.gaps - base.gap;
		if (total <= 0) return null;
		return { gaps, total, rate: Math.round((gaps / total) * 1000) / 1000 };
	}

	/**
	 * 判定缺口并计数（FR-10：缺口率 = 缺口事件数 / 暴露选择点数，超时计缺口）
	 * @param {Prediction} prediction
	 * @param {string|null} actualLabel 用户实际选择类别；null=超时
	 * @param {object} opts {source:'exposure'|'probe', now}
	 * @returns {GapEvent}
	 */
	detect(prediction, actualLabel, opts = {}) {
		const source = opts.source || "exposure";
		const now = opts.now || Date.now();
		const m =
			this.metrics[source] || (this.metrics[source] = { total: 0, gaps: 0 });
		m.total += 1;

		let gap;
		if (actualLabel === null) {
			// 超时 → 计为缺口（fail-closed，FR-05），不静默放行
			this.metrics.timeouts += 1;
			m.gaps += 1;
			gap = {
				predictionId: prediction.id,
				type: "timeout",
				expected: prediction.expectedChoice,
				actual: "timeout",
				severity: "high",
				ts: now,
				source,
			};
		} else if (actualLabel === "missing-info") {
			// 用户追问 = unknown：模型缺信息，降置信不写入（FR-09）
			m.gaps += 1;
			gap = {
				predictionId: prediction.id,
				type: "unknown",
				expected: prediction.expectedChoice,
				actual: "missing-info",
				severity: "medium",
				ts: now,
				source,
			};
		} else if (actualLabel !== prediction.expectedChoice) {
			m.gaps += 1;
			gap = {
				predictionId: prediction.id,
				type: "mismatch",
				expected: prediction.expectedChoice,
				actual: actualLabel,
				severity: "medium",
				ts: now,
				source,
			};
		} else {
			gap = {
				predictionId: prediction.id,
				type: "match",
				expected: prediction.expectedChoice,
				actual: actualLabel,
				severity: "low",
				ts: now,
				source,
			};
		}
		this._append(gap);
		return gap;
	}

	/** 是否应强制探针（FR-07：10% + 每任务 ≥1 次强制确认的介入地板） */
	shouldProbe(rng = Math.random) {
		const floor = this._inTask && this.metrics.taskForceConfirm === 0; // 介入地板
		if (floor) {
			this.metrics.taskForceConfirm += 1;
			return true;
		}
		return rng() < PROBE_RATIO;
	}

	/** 验收拒绝记录（FR-10 三口径之三；FR-13 触发信任恢复） */
	recordAcceptance(accepted) {
		this.metrics.acceptance.total += 1;
		if (!accepted) this.metrics.acceptance.rejected += 1;
		this._append({ type: "acceptance", accepted, ts: Date.now() });
		return !accepted;
	}

	/** 三口径快照（FR-10） */
	rates() {
		const r = (m) =>
			m.total ? Math.round((m.gaps / m.total) * 1000) / 1000 : 0;
		const acc = this.metrics.acceptance;
		return {
			exposureGapRate: r(this.metrics.exposure),
			probeGapRate: r(this.metrics.probe),
			// Q-01 修复：acceptance 记录的是 rejected 字段（81-86 行），不是 gaps
			acceptanceRejectRate: acc.total
				? Math.round((acc.rejected / acc.total) * 1000) / 1000
				: 0,
			exposureTotal: this.metrics.exposure.total,
			probeTotal: this.metrics.probe.total,
			timeouts: this.metrics.timeouts,
		};
	}
}

module.exports = { GapDetector, PROBE_RATIO, TIMEOUT_MS };
