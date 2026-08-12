/**
 * 提灯（Lantern）— 宿主事件集成类（FR-01 系统边界，可选集成）
 * 提灯 = 意图代言层，执行器 = 宿主 agent（外部）。
 * 宿主发 4 事件（task-start/checkpoint/user-choice/deliverable-done），
 * 提灯消费事件、返回预测/缺口/审计结果。
 * 纯算法库用户可只使用 src/index.js 的 predictReaction/gateDecision/goalAchievement/buildProfile。
 */
const path = require("path");
const fs = require("fs");
const { IntentStore } = require("./store");
const { predict } = require("./predictor");
const { GapDetector } = require("./gapdetect");
const { LABEL_TO_BUCKET } = require("./classifier"); // review L2：标签合法集
const { Autonomy, LEVELS } = require("./autonomy");
const {
	intentDeclaration,
	exposurePrompt,
	acceptanceChecklist,
} = require("./cli");
const { HOST_EVENTS } = require("./contracts");

class Lantern {
	/**
	 * @param {object} opts {dataDir, modelFile, eventsFile, exposureFloor}
	 */
	constructor(opts = {}) {
		const dir = opts.dataDir || path.join(process.cwd(), "data");
		this.dataDir = dir;
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
		this.store = new IntentStore(
			opts.modelFile || path.join(dir, "model.json"),
		);
		this.gaps = new GapDetector(
			opts.eventsFile || path.join(dir, "events.jsonl"),
		);
		this.autonomy = new Autonomy();
		this.cursor = null;
		this.nb = this.store.classifier(); // F-2：生产预测加载持久化分类器（回测学到的参数）
		this._pendingExposures = new Set(); // FR-15：未回收的暴露缺口（Q-02 守卫）
		this.exposureFloor = opts.exposureFloor ?? 3; // 自主度升档的暴露数下限（FR-07 fail-closed）；review L3：显式 0 不被吞
		this.taskGapRates = []; // v28 回路闭合：任务缺口率序列（收敛曲线 + 自主度自动调节）
	}

	/** 宿主事件入口（FR-01：4 事件） */
	emit(hostEvent) {
		if (!HOST_EVENTS.includes(hostEvent.type))
			throw new Error(`unknown host event: ${hostEvent.type}`);
		switch (hostEvent.type) {
			case "task-start":
				return this._onTaskStart(hostEvent);
			case "checkpoint":
				return this._onCheckpoint(hostEvent);
			case "user-choice":
				return this._onUserChoice(hostEvent);
			case "deliverable-done":
				return this._onDeliverable(hostEvent);
		}
	}

	/** 信号入口（宿主或 extractor 均可供）：显式声明等 → 模型更新（FR-06/FR-08） */
	ingest(signal, now = Date.now()) {
		const e = this.store.applySignal(signal, now);
		this.store.commit(now);
		return e;
	}

	/** 对抗/引导分类器重训（F-2：宿主提供 QA 配对 → learnNaiveBayes → 持久化 → 生产预测生效）。
	 *  v28 回路闭合：无参调用 → 用回流累积的 (topic,label) 选择配对重训（用户选择 = 训练信号）。 */
	retrainClassifier(pairs, now = Date.now()) {
		const src =
			Array.isArray(pairs) && pairs.length > 0
				? pairs
				: this.store.load().recentPairs || [];
		if (src.length === 0) return { trained: false, reason: "no pairs" };
		const { learnNaiveBayes } = require("./classifier");
		const nb = learnNaiveBayes(src);
		this.nb = nb;
		this.store.setClassifier(nb).commit(now);
		return { trained: true, vocabSize: nb.vocabSize, n: src.length };
	}

	_onTaskStart(ev) {
		this.gaps.taskStart();
		const decl = intentDeclaration({
			goal: ev.goal || "(未提供)",
			acceptance: ev.acceptance || ["(未提供验收清单)"],
			tasteConstraints: Object.keys(this.store.activeTaste()),
			autonomyLabel: this.autonomy.label(),
		});
		if (ev.confirmed) {
			this.ingest({
				type: "explicit",
				layer: "L0",
				key: "taste.task-confirmed",
				value: 0.6,
				confidence: 0.6,
				evidence: [{ type: "explicit", quote: "task-confirmed", at: "host" }],
				ts: ev.ts || Date.now(),
			});
		} else {
			// Q-07 修复（FR-03 fail-closed）：意图声明不确认 → 自主度强制归最低档 0（对齐 NFR-09）
			this.autonomy.set(
				0,
				"intent-declaration unconfirmed (FR-03 fail-closed)",
				ev.ts || Date.now(),
			);
		}
		return { declaration: decl, autonomy: this.autonomy.label() };
	}

	_onCheckpoint(ev) {
		const now = ev.ts || Date.now();
		const evidenceCount = this.store.evidenceCount();
		const pr = predict({
			topic: ev.topic || "checkpoint",
			store: this.store,
			evidenceCount,
			now,
			nb: this.nb,
			ctx: ev.ctx,
		});
		const isProbe = this.gaps.shouldProbe();
		const source = isProbe ? "probe" : "exposure";
		const prompt = exposurePrompt(
			pr,
			`conf=${Math.round(pr.confidence * 100)}%`,
		);
		if (pr.requireExposure || isProbe) this._pendingExposures.add(pr.id);
		return {
			prediction: pr,
			source,
			prompt,
			requireExposure: pr.requireExposure || isProbe,
		};
	}

	/** 用户选择回流（FR-06/FR-08，v28 修复 Q-03）：
	 *  credit assignment 到预测依据（basisKeys）而非 topic 派生键——
	 *  match → 依据强化（0.8）；mismatch → 依据抑制（0.2）；unknown/timeout 不写入（FR-09）。
	 *  同时累积 (topic,label) 配对供 retrainClassifier() 无参重训。 */
	_onUserChoice(ev) {
		const prediction = ev.prediction;
		const label = ev.label;
		const gap = this.gaps.detect(prediction, label, {
			source: ev.source || "exposure",
			now: ev.ts || Date.now(),
		});
		if (prediction && prediction.id)
			this._pendingExposures.delete(prediction.id);
		if (gap.type === "mismatch" || gap.type === "match") {
			const now = ev.ts || Date.now();
			const slug =
				String(prediction.topic || "")
					.replace(/[^\w\u4e00-\u9fa5]/g, "")
					.slice(0, 12) || "unknown";
			const bases =
				Array.isArray(prediction.basisKeys) && prediction.basisKeys.length > 0
					? prediction.basisKeys
					: [`taste.topic.${slug}`];
			// review M1：quote 带交付 id（Q-12 确定性：同输入同 ts 同 id）——
			// 每次新交付 = 独立证据（C-10 可达），事件重放幂等（FR-08 保持）；
			// 无 id 时回退用事件 ts（重放同 ts 仍幂等）
			const evKey = (prediction && prediction.id) || now;
			for (const k of bases.slice(0, 5)) {
				this.store.applySignal(
					{
						type: "inferred",
						layer: "L0",
						key: k,
						value: gap.type === "match" ? 0.8 : 0.2,
						confidence: 0.5,
						evidence: [
							{
								type: "inferred",
								quote: `${gap.type}:${label}#${evKey}`,
								at: "choice",
							},
						],
						ts: now,
					},
					now,
				);
			}
			this.store.commit(now); // review L1：5 次全量 fsync 合并为 1 次
			// 分类器回流：用户选择即新训练信号（unobservable 不参与分类器训练；
			// review L2：标签须 ∈ 合法集，非法标签不入训练对）
			if (label && LABEL_TO_BUCKET[label] && label !== "missing-info")
				this.store.appendChoicePair(prediction.topic, label, now);
		}
		return gap;
	}

	/** 交付完成（FR-11/FR-13）：验收项清单 + 对抗性检查点；拒绝 → 缺口事件 + 信任恢复 */
	_onDeliverable(ev) {
		if (this._pendingExposures.size > 0) {
			return {
				blocked: true,
				reason: `仍有 ${this._pendingExposures.size} 个未回收的暴露缺口，请先处理（checkpoint 暴露 → user-choice 回收）再交付`,
				pending: [...this._pendingExposures],
			};
		}
		if (typeof ev.accepted !== "boolean") {
			return {
				blocked: true,
				reason:
					"deliverable-done event missing required boolean field accepted: fail-closed, deliverable not released",
				pending: [...this._pendingExposures],
			};
		}
		const rejected = this.gaps.recordAcceptance(ev.accepted);
		if (rejected) {
			this.gaps._append({
				type: "acceptance-reject",
				ts: ev.ts || Date.now(),
				item: ev.item || "deliverable",
			});
			this.autonomy.set(0, "acceptance-reject reset", ev.ts || Date.now());
		}
		this.gaps.taskEnd();
		// v28 回路闭合：任务缺口率入序列（收敛曲线）+ 自主度自动调节（自主度 = f(缺口率)）
		const tr = this.gaps.taskGapRate();
		if (tr) {
			this.taskGapRates.push(tr.rate);
			if (this.taskGapRates.length > 50) this.taskGapRates.shift();
		}
		const auto = this._maybeAdjustAutonomy(ev.ts || Date.now());
		const checklist = acceptanceChecklist({
			items: ev.acceptanceItems || [],
			adversarialPoints: ev.adversarialPoints || [
				"交付物是否超出需求范围？",
				"是否遗漏了验收清单中的任何一项？",
				"实现是否违背了你的品味约束？",
			],
		});
		return {
			rejected,
			blocked: false,
			autonomy: this.autonomy.label(),
			autoAdjust: auto,
			checklist,
		};
	}

	/**
	 * 自主度自动调节（v28：接通 FR-12 滞回规则——连续 3 任务缺口率 <0.2 升档，1 任务 >0.4 降档）。
	 * fail-closed 守卫：暴露数 < exposureFloor 不升档；复位到 0 后不自动爬升（用户手动重新授权）。
	 */
	_maybeAdjustAutonomy(now = Date.now()) {
		const r = this.gaps.rates();
		const exposure = r.exposureTotal + r.probeTotal;
		const move = Autonomy.decideMove(
			this.taskGapRates,
			exposure,
			this.exposureFloor,
		);
		if (move === "hold") return { move, autonomy: this.autonomy.label() };
		if (move === "up" && this.autonomy.current === 0)
			return {
				move: "hold",
				reason: "reset-floor",
				autonomy: this.autonomy.label(),
			};
		const idx = LEVELS.findIndex((l) => l.level === this.autonomy.current);
		const target =
			move === "up"
				? Math.min(idx + 1, LEVELS.length - 1)
				: Math.max(idx - 1, 0);
		// review M2：setAutonomyMax 可为非 LEVEL 值（如 0.5）——钳到 ≤max 的最近合法档；
		// 无合法档则保持不动（fail-closed），不再抛异常打断 deliverable-done
		const reachable = LEVELS.filter((l) => l.level <= this.autonomy.max);
		if (reachable.length === 0)
			return {
				move: "hold",
				reason: "max-below-floor",
				autonomy: this.autonomy.label(),
			};
		const to = Math.min(
			LEVELS[target].level,
			reachable[reachable.length - 1].level,
		);
		const from = this.autonomy.current;
		this.autonomy.set(to, `auto:${move}`, now);
		return { move, from, to, autonomy: this.autonomy.label() };
	}

	/** 指标（v28 加任务缺口率序列 + 收敛趋势：DESIGN §7 验收标准——缺口率呈下降趋势） */
	metrics() {
		const rates = this.gaps.rates();
		const t = this.taskGapRates.slice(-5);
		let gapTrend = null;
		if (t.length >= 3)
			gapTrend =
				t[t.length - 1] < t[0]
					? "down"
					: t[t.length - 1] > t[0]
						? "up"
						: "flat";
		return { ...rates, taskGapRates: this.taskGapRates, gapTrend };
	}

	setAutonomy(level, reason) {
		return this.autonomy.set(level, reason);
	}

	setAutonomyMax(max) {
		this.autonomy.setMax(max);
	}

	activeTaste() {
		return this.store.activeTaste();
	}
}

module.exports = { Lantern };
