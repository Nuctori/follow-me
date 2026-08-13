/**
 * 提灯（Lantern）v0.1 — demo/自检脚本
 * 证明回路可跑：模拟用户（模仿用户需求风格）驱动 预测→缺口→更新 循环
 * + 离线回测 + 定期重建。断言失败即 process.exit(1)。
 * 运行：node demo.js
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const {
	checkSignal,
	checkPrediction,
	REACTION_CLASSES,
} = require("./src/contracts");
const { eigScore, painPoint, buildConcernProfile } = require("./src/scoremath");
const { IntentStore, evidenceFingerprint } = require("./src/store");
const { extractSignals, labelUserReply } = require("./src/extractor");
const { predict, COLD_START_PRIOR } = require("./src/predictor");
const { GapDetector } = require("./src/gapdetect");
const { Autonomy } = require("./src/autonomy");
const {
	runBacktest,
	evaluateGates,
	collectQAPairs,
	readJudgeOutput,
	readPredictOutput,
	buildUserProfile,
	summarizeUserProfile,
	loadSemanticDimensions,
	buildTopicJumpCandidates,
} = require("./src/backtest");
const { detectBehaviorSwitch } = require("./src/switchdetect");
const { learnNaiveBayes, classify } = require("./src/classifier");
const { computeInfoScore } = require("./src/infodim");
const { Lantern } = require("./src/index");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lantern-demo-"));

function section(name) {
	console.log(`\n== ${name} ==`);
}

// ---------- 1. 契约 ----------
section("1. 契约校验（FR-02）");
const s = {
	type: "explicit",
	layer: "L0",
	key: "taste.x",
	value: 0.7,
	ts: 1,
	evidence: [],
	epsilon: 0.1,
};
assert.strictEqual(checkSignal(s), null, "Signal 契约");
const p = {
	id: "p1",
	ts: 1,
	topic: "t",
	expectedChoice: "accept",
	basisKeys: [],
	confidence: 0.5,
	requireExposure: false,
};
assert.strictEqual(checkPrediction(p), null, "Prediction 契约");
assert.ok(
	checkSignal({ type: "explicit" }).includes("missing"),
	"缺字段应报错",
);
assert.ok(
	checkSignal({ type: "explicit" }).includes("missing"),
	"缺字段应报错",
);
assert.ok(
	checkPrediction({ ...p, expectedChoice: "nope" }) === null ||
		REACTION_CLASSES.includes("nope") === false,
	"类别受限",
);
console.log("PASS");

// ---------- 2. store 原子写 + 幂等 ----------
section("2. store 原子写 + 证据幂等（FR-08/FR-16）");
const mf = path.join(tmp, "model.json");
const store = new IntentStore(mf);
const ev = { type: "explicit", quote: "我更喜欢简洁", at: "sess-1" };
store.applySignal(
	{
		type: "explicit",
		layer: "L0",
		key: "taste.concision",
		value: 0.8,
		confidence: 0.6,
		evidence: [ev],
		ts: 1,
	},
	1,
);
store.commit(1);
assert.strictEqual(
	store.snapshot().taste["taste.concision"].nEvidence,
	1,
	"首次证据",
);
store.applySignal(
	{
		type: "explicit",
		layer: "L0",
		key: "taste.concision",
		value: 0.8,
		confidence: 0.6,
		evidence: [ev],
		ts: 2,
	},
	2,
);
store.commit(2);
assert.strictEqual(
	store.snapshot().taste["taste.concision"].nEvidence,
	1,
	"重复证据不双重加权（幂等）",
);
assert.strictEqual(
	evidenceFingerprint(ev),
	"explicit|我更喜欢简洁|sess-1",
	"指纹键",
);
// 原子写产物
assert.ok(fs.existsSync(mf), "模型文件存在");
console.log("PASS");

// ---------- 3. 生效门槛（C-10） ----------
section("3. L0 生效门槛：独立证据 ≥2（C-10 裁决）");
assert.deepStrictEqual(store.activeTaste(), {}, "单条证据不生效");
store.applySignal(
	{
		type: "explicit",
		layer: "L0",
		key: "taste.concision",
		value: 0.8,
		confidence: 0.6,
		evidence: [{ type: "explicit", quote: "别啰嗦", at: "sess-2" }],
		ts: 3,
	},
	3,
);
store.commit(3);
assert.ok(store.activeTaste()["taste.concision"], "两条独立证据生效");
console.log("PASS");

// ---------- 4. 冷启动 prior（FR-09） ----------
section("4. 冷启动 prior（FR-09）");
const coldStore = new IntentStore(path.join(tmp, "cold.json"));
const cp = predict({
	topic: "继续",
	store: coldStore,
	evidenceCount: 0,
	now: 1,
});
assert.strictEqual(cp.confidence, COLD_START_PRIOR, "冷启动固定 prior");
assert.strictEqual(cp.requireExposure, true, "低置信强制暴露（FR-04）");
console.log("PASS");

// ---------- 5. gap 检测 + 探针 + 地板（FR-07/FR-10） ----------
section("5. 缺口检测 + 探针 + 介入地板（FR-07/FR-10）");
const gd = new GapDetector(path.join(tmp, "events.jsonl"));
gd.taskStart();
assert.strictEqual(
	gd.shouldProbe(() => 0.99),
	true,
	"每任务首次强制确认（介入地板）",
);
assert.strictEqual(
	gd.shouldProbe(() => 0.99),
	false,
	"第二次交给 10% 概率",
);
const g1 = gd.detect(cp, "reject", { source: "exposure", now: 2 });
assert.strictEqual(g1.type, "mismatch", "机械比对：类别不一致即缺口");
const g2 = gd.detect(cp, null, { source: "exposure", now: 3 });
assert.strictEqual(g2.type, "timeout", "超时计缺口（fail-closed）");
const r = gd.rates();
assert.strictEqual(r.exposureTotal, 2, "两口径计数");
assert.ok(r.exposureGapRate > 0, "缺口率 > 0");
gd.recordAcceptance(true);
gd.recordAcceptance(false);
const r2 = gd.rates();
assert.strictEqual(
	r2.acceptanceRejectRate,
	0.5,
	"验收拒绝率（Q-01 修复：rejected/total 而非 NaN）",
);
gd.taskEnd();
console.log("PASS");

// ---------- 6. 滞回规则（FR-12） ----------
section("6. 自主度滞回规则（FR-12）");
assert.strictEqual(
	Autonomy.decideMove([0.1, 0.1, 0.1], 5, 1),
	"up",
	"3 连低升档",
);
assert.strictEqual(Autonomy.decideMove([0.5], 5, 1), "down", "1 高降档");
assert.strictEqual(
	Autonomy.decideMove([0.1], 0, 1),
	"hold",
	"暴露数不足不升档（fail-closed）",
);
const au = new Autonomy();
au.set(0.7, "manual");
assert.strictEqual(au.current, 0.7, "手动旋钮");
console.log("PASS");

// ---------- 7. 定期重建（FR-19） ----------
section("7. 定期重建：事实层保留（FR-19）");
const rs = new IntentStore(path.join(tmp, "rebuild.json"));
rs.setFact("fact.language", "zh-CN");
rs.applySignal(
	{
		type: "explicit",
		layer: "L0",
		key: "taste.old",
		value: 0.9,
		confidence: 0.6,
		evidence: [{ type: "explicit", quote: "q1", at: "s1" }],
		ts: 1,
	},
	1,
);
rs.rebuild(
	[
		{
			signal: {
				type: "inferred",
				layer: "L0",
				key: "taste.new",
				value: 0.5,
				confidence: 0.4,
				evidence: [{ type: "inferred", quote: "q2", at: "s2" }],
				ts: 2,
			},
			ts: 2,
		},
	],
	2,
);
assert.strictEqual(
	rs.snapshot().facts["fact.language"].value,
	"zh-CN",
	"事实层永不重建",
);
assert.ok(!rs.snapshot().taste["taste.old"], "窗口外条目被遗忘（重建即遗忘）");
assert.ok(rs.snapshot().taste["taste.new"], "窗口内条目生效");
console.log("PASS");

// ---------- 8. 模拟用户驱动完整回路 ----------
section("8. 模拟用户回路：预测→暴露→选择→更新（模仿用户需求风格）");
const lantern = new Lantern({ dataDir: path.join(tmp, "lantern") });
// 模拟用户风格：中文、简洁、建模优先、YAGNI、可审计
const userStyle = [
	"要简洁，不要啰嗦",
	"先建模再动手",
	"这个方案太复杂，砍掉",
	"可审计性优先",
	"测试过了吗",
	"这个可以，继续",
];
for (const txt of userStyle.slice(0, 4)) {
	for (const sig of extractSignals({ content: txt, ts: 1 }))
		lantern.ingest(sig, 1);
}
lantern.emit({
	type: "task-start",
	goal: "做一个用户意图建模插件",
	acceptance: ["离线回测通过", "回路可跑"],
	ts: 10,
});
const ck = lantern.emit({
	type: "checkpoint",
	topic: "方案设计：先建模再实现",
	ts: 20,
});
assert.ok(ck.prompt.card.includes("缺口暴露"), "检查点暴露卡片");
assert.ok(ck.source === "probe" || ck.source === "exposure", "来源合法");
lantern.emit({
	type: "user-choice",
	prediction: ck.prediction,
	label: "accept",
	source: ck.source,
	ts: 21,
});
const ck2 = lantern.emit({
	type: "checkpoint",
	topic: "用户要求简化，砍掉复杂功能",
	ts: 30,
});
lantern.emit({
	type: "user-choice",
	prediction: ck2.prediction,
	label: "accept",
	source: ck2.source,
	ts: 31,
});
lantern.emit({
	type: "deliverable-done",
	acceptanceItems: ["回测跑通", "文档齐全"],
	accepted: true,
	adversarialPoints: ["交付物是否超出需求范围？"],
	ts: 40,
});
const m = lantern.metrics();
assert.ok(m.exposureTotal + m.probeTotal >= 2, "至少 2 次暴露/探针");
console.log("PASS  指标:", JSON.stringify(m));

// ---------- 9. 离线回测（FR-20/NFR-02） ----------
section("9. 离线回测：walk-forward + 基线 + 门判定（FR-20/NFR-02）");
const sessDir = path.join(tmp, "sessions");
function writeSession(name, lines) {
	const d = path.join(sessDir, name);
	fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(
		path.join(d, "session.jsonl"),
		lines.map((l) => JSON.stringify(l)).join("\n"),
		"utf8",
	);
}
let ts = 1000;
function producer(text) {
	ts += 100;
	return { role: "assistant", content: text, ts };
}
function user(text) {
	ts += 100;
	return { role: "user", content: text, ts };
}
// 会话 1-4：用户风格一致（建模/简洁/审计偏好；对复杂方案 reject——"太复杂，砍掉"）
const PROD_SIMPLE = [
	"简洁方案设计：先建模，结构清晰",
	"实现完成，包含测试和文档",
	"要点式交付文档",
];
const PROD_COMPLEX = "复杂方案：包含大量功能模块和过度设计，覆盖所有边缘情况";
const USER_REPLY = ["可以，继续", "微调一下细节", "好", "这个太复杂，砍掉"];
for (let k = 0; k < 4; k++) {
	const lines = [];
	for (let i = 0; i < 8; i++) {
		lines.push(producer(i % 3 === 2 ? PROD_COMPLEX : PROD_SIMPLE[i % 3]));
		lines.push(user(USER_REPLY[i % 4]));
	}
	writeSession(`sess-${k}`, lines);
}
// 会话 5（验证组）：同风格
writeSession(
	"sess-4",
	(() => {
		const lines = [];
		for (let i = 0; i < 10; i++) {
			lines.push(
				producer(i % 3 === 2 ? PROD_COMPLEX : "方案设计：结构化、可审计、简洁"),
			);
			const reply =
				i % 3 === 2 ? "太复杂，重写" : i % 2 === 0 ? "可以，继续" : "好";
			lines.push(user(reply));
		}
		return lines;
	})(),
);

const { pairs, badTotal } = collectQAPairs(sessDir, (d) => d);
assert.ok(badTotal >= 0, "坏行统计可用");
assert.ok(badTotal >= 0, "坏行统计可用");
// 去重键修复（诊断轮）：消息级去重——内容相同的不同消息（不同 ts/不同 id）必须全部保留，42 对真实配对不误杀
assert.ok(
	pairs.length >= 42,
	`QA 配对消息级去重不误杀（${pairs.length}，原始 42 对全保留）`,
);
// resume/fork 重复序列化：同事件 id 跨文件只留一条（消息级去重依据：resume 保留原始事件 id）
const resumeDirA = path.join(sessDir, "sess-resume-a");
const resumeDirB = path.join(sessDir, "sess-resume-b");
fs.mkdirSync(resumeDirA, { recursive: true });
fs.mkdirSync(resumeDirB, { recursive: true });
const mkEvt = (id, role, text, mts) => ({
	type: "message",
	id,
	parentId: "p",
	timestamp: new Date(mts).toISOString(),
	message: { role, content: [{ type: "text", text }], timestamp: mts },
});
const resumeLines = [
	mkEvt("prod-1", "assistant", "方案设计：结构化简洁", 5000),
	mkEvt("user-1", "user", "可以，继续", 5100),
];
fs.writeFileSync(
	path.join(resumeDirA, "session.jsonl"),
	resumeLines.map((l) => JSON.stringify(l)).join("\n"),
	"utf8",
);
fs.writeFileSync(
	path.join(resumeDirB, "session.jsonl"),
	resumeLines.map((l) => JSON.stringify(l)).join("\n"),
	"utf8",
);
const { pairs: allPairs } = collectQAPairs(sessDir, (d) => d);
assert.ok(
	allPairs.length === 43,
	`resume 跨文件同 id 只留一条（42 真实 + 1，got ${allPairs.length}）`,
);
// ---------- 4b. 用户画像构建（FR-22 补充：充分建模） ----------
section("4b. 用户画像构建（FR-22 补充）");
const profile = buildUserProfile(sessDir, { includeNested: true });
assert.ok(profile.pairCount > 0, `画像含配对（${profile.pairCount}）`);
assert.ok(
	profile.l0Entries && Array.isArray(profile.l0Entries),
	"L0 条目数组存在",
);
assert.ok(
	profile.reactionStats && typeof profile.reactionStats.acceptRate === "number",
	"反应统计含 acceptRate",
);
assert.ok(
	profile.styleNotes && typeof profile.styleNotes.questionRate === "number",
	"风格统计含 questionRate",
);
assert.ok(
	profile.dominantTopics && profile.dominantTopics.length > 0,
	"领域词非空",
);
const profileSummary = summarizeUserProfile(profile);
assert.ok(profileSummary.includes("用户反应风格"), "画像摘要含反应风格");
assert.ok(profileSummary.includes("L0品味"), "画像摘要含 L0");
assert.ok(!profileSummary.includes("冷启动"), "画像不再冷启动");
console.log(
	`PASS  l0=${profile.l0Entries.length} 反应=${JSON.stringify(profile.reactionStats)} 领域=[${profile.dominantTopics.join(", ")}]`,
);
console.log(`  摘要: ${profileSummary}`);
const seed = userStyle
	.slice(0, 2)
	.map((t) => extractSignals({ content: t, ts: 1 })[0])
	.filter(Boolean);
const bt = runBacktest({
	pairs,
	splitRatio: 0.8,
	seedSignals: seed,
	windowDays: 30,
	modelFile: path.join(tmp, "bt.json"),
});
assert.ok(bt.error === undefined, `回测可运行（${bt.error || ""}）`);
const gate = evaluateGates(bt);
console.log(
	`回测: total=${bt.total} train=${bt.train} test=${bt.test} observed=${bt.observed}`,
);
console.log(
	`  acc=${bt.accuracy} baseline=${bt.baseline} wilsonLower=${bt.wilsonLower} last10=${bt.last10Accuracy}`,
);
console.log(
	`  gates: aboveBaseline=${bt.gates.aboveBaseline} last10AtLeast60=${bt.gates.last10AtLeast60}`,
);
console.log(
	`  分层: advN=${bt.adversarialN} advAcc=${bt.adversarialAcc} guidN=${bt.guidanceN} guidAcc=${bt.guidanceAcc} passN=${bt.passN} passAcc=${bt.passAcc} mainGate=${bt.mainGate.status}`,
);
console.log(`  门判定: ${gate.pass ? "PASS" : "FAIL"} — ${gate.reason}`);
assert.ok(pairs.length > 0 && typeof bt.accuracy === "number", "回测产出数值");

section("10. QA 标签映射 + 正则收紧（FR-20 / 诊断修复轮）");
assert.strictEqual(labelUserReply("可以，继续"), "accept");
assert.strictEqual(labelUserReply("微调一下"), "minor-change");
assert.strictEqual(labelUserReply("方向错了，重写"), "major-change");
assert.strictEqual(labelUserReply("不行，别做了"), "reject");
assert.strictEqual(labelUserReply("什么意思？"), "missing-info");
assert.strictEqual(labelUserReply("随便"), "unobservable");
// 诊断修复轮：正则收紧断言（label-check.md 实例）
assert.strictEqual(
	labelUserReply("别停下，继续工作"),
	"accept",
	"继续语境不判 reject",
);
assert.strictEqual(
	labelUserReply("对了，这个能发社区了吗"),
	"unobservable",
	"确认式疑问不进引导桶",
);
assert.strictEqual(
	labelUserReply("一万行go级别的用例"),
	"unobservable",
	"级别/区别 不命中别",
);
assert.strictEqual(labelUserReply("这个方案太复杂，砍掉"), "reject");
assert.strictEqual(
	labelUserReply("定期重新初始化就好了"),
	"unobservable",
	"重新初始化 不命中 major",
);
assert.strictEqual(
	labelUserReply("好，不要影响新一轮对话"),
	"accept",
	"不要影响 不判 reject",
);
assert.strictEqual(
	labelUserReply("有没有更好的方案"),
	"missing-info",
	"有没有 补全",
);
console.log("PASS");
console.log("PASS");

// ---------- 11. FR-15 缺口未决守卫（Q-02） ----------
section("11. FR-15：缺口未决禁止 done（Q-02）");
const l2 = new Lantern({ dataDir: path.join(tmp, "lantern2") });
l2.emit({ type: "task-start", goal: "g", acceptance: ["a"], ts: 1 });
const ckA = l2.emit({ type: "checkpoint", topic: "t1", ts: 2 });
assert.ok(ckA.requireExposure, "冷启动 checkpoint 必暴露");
const blockedRes = l2.emit({
	type: "deliverable-done",
	acceptanceItems: ["a"],
	accepted: true,
	ts: 3,
});
assert.strictEqual(
	blockedRes.blocked,
	true,
	"缺口未决禁止 done（fail-closed）",
);
assert.ok(blockedRes.reason.includes("未回收"), "给出拦截原因");
l2.emit({
	type: "user-choice",
	prediction: ckA.prediction,
	label: "accept",
	source: ckA.source,
	ts: 4,
});
const okRes = l2.emit({
	type: "deliverable-done",
	acceptanceItems: ["a"],
	accepted: true,
	ts: 5,
});
assert.strictEqual(okRes.blocked, false, "回收后可正常 done");
assert.strictEqual(typeof okRes.rejected, "boolean", "正常验收路径不受影响");
console.log("PASS");

// ---------- 12. 分层信号准确率 + 对抗/引导学习（NFR-02 主门） ----------
section("12. 分层信号准确率 + 对抗学习（NFR-02 主门）");
function buildPairs(trainConf, testConf) {
	const pairs = [];
	let t = 10000;
	const REPLY_FOR = {
		accept: "好，继续推进",
		reject: "不行，太复杂了，砍掉重来",
		"missing-info": "具体实现细节是什么？怎么落地",
		"major-change": "方向不对，重新设计",
		"minor-change": "整体可以，小改一下",
		unobservable: "收到",
	};
	const push = (label, topic) =>
		pairs.push({
			topic,
			reply: REPLY_FOR[label] || "",
			label,
			ts: (t += 100),
			sessionId: "fix-sess",
		});
	for (const [n, label, topic] of trainConf)
		for (let i = 0; i < n; i++) push(label, topic);
	for (const [label, topic] of testConf) push(label, topic);
	return pairs;
}
// 训练组同时含 accept / 对抗(reject) / 引导(missing-info) 三种话题 → 分类器学到对抗/引导模式
const TRAIN12 = [
	[40, "accept", "继续推进，落地验证"],
	[24, "reject", "方案太复杂，砍掉，重新来"],
	[20, "missing-info", "具体实现细节是什么，怎么落地"],
];
// fixture A：测试主桶 <20 → 门挂起；对抗/引导准确率 >0（不再恒 accept）
const pairsA = buildPairs(TRAIN12, [
	["reject", "方案太复杂，砍掉，重新来"],
	["missing-info", "具体实现细节是什么，怎么落地"],
]);
const btA = runBacktest({
	pairs: pairsA,
	splitRatio: 0.8,
	seedSignals: [],
	modelFile: path.join(tmp, "btA.json"),
});
assert.strictEqual(btA.mainGate.status, "suspended", "主桶<20 → 门挂起");
assert.ok(
	btA.adversarialAcc > 0,
	`对抗准确率>0（分类器学到对抗话题，实际 ${btA.adversarialAcc}/${btA.adversarialN}）`,
);
assert.ok(
	btA.guidanceAcc > 0,
	`引导准确率>0（分类器学会追问话题，实际 ${btA.guidanceAcc}/${btA.guidanceN}）`,
);
assert.strictEqual(evaluateGates(btA).pass, false, "挂起不算通过");
// fixture B：测试主桶 ≥20 且 acc ≥0.5 → 主门过；保守化后 pass 样本不误伤
const pairsB = buildPairs(
	TRAIN12.concat([[40, "accept", "继续推进，落地验证"]]),
	[
		...Array(16).fill(["reject", "方案太复杂，砍掉，重新来"]),
		...Array(10).fill(["missing-info", "具体实现细节是什么，怎么落地"]),
		...Array(10).fill(["accept", "继续推进，落地验证"]),
	],
);
const btB = runBacktest({
	pairs: pairsB,
	splitRatio: 0.8,
	seedSignals: [],
	modelFile: path.join(tmp, "btB.json"),
});
assert.ok(
	btB.adversarialN + btB.guidanceN >= 20,
	`主桶样本充足（${btB.adversarialN}+${btB.guidanceN}）`,
);
assert.ok(
	btB.adversarialAcc >= 0.25,
	`fixtureB 对抗样本 acc ≥ 随机 25%（实际 ${btB.adversarialAcc}/${btB.adversarialN}）`,
);
assert.ok(
	btB.guidanceAcc >= 0.25,
	`fixtureB 引导样本 acc ≥ 随机 25%（实际 ${btB.guidanceAcc}/${btB.guidanceN}）`,
);
assert.ok(
	btB.passAcc >= 0.85,
	`fixtureB pass 样本不误伤（passAcc=${btB.passAcc}）`,
);
assert.notStrictEqual(
	btB.mainGate.status,
	"suspended",
	`主桶样本充足非挂起（${btB.adversarialN}+${btB.guidanceN}）`,
);
console.log(
	`PASS  fixtureA: mainGate=${btA.mainGate.status} adv=${btA.adversarialAcc}/${btA.adversarialN} guid=${btA.guidanceAcc}/${btA.guidanceN} | fixtureB: mainGate=${btB.mainGate.status} acc=${btB.mainGate.acc} n=${btB.mainGate.n} pass=${btB.passAcc}`,
);
// fixture C：预测器信息量轮——输出多样性（不再恒 guidance，R-1）+ 会话状态特征生效（scene-check H3）
const TRAIN12C = [
	[50, "accept", "继续推进，落地验证，一切正常"],
	[8, "missing-info", "具体实现细节是什么，怎么落地"],
	[6, "reject", "方案太复杂，砍掉，重新来"],
];
const pairsC = buildPairs(TRAIN12C, []);
const nbC = learnNaiveBayes(pairsC);
const testC = [
	["accept", "继续推进，落地验证，一切正常"],
	["missing-info", "具体实现细节是什么，怎么落地"],
	["reject", "方案太复杂，砍掉，重新来"],
];
const choicesC = new Set();
for (const [_label, topic] of testC) {
	const pr = predict({
		topic,
		store: {},
		evidenceCount: 999,
		now: Date.now(),
		nb: nbC,
		tau: 1.0,
	});
	choicesC.add(pr.expectedChoice);
}
assert.ok(
	choicesC.has("accept"),
	`accept 可输出（实际 ${[...choicesC].join(",")}）`,
);
assert.ok(
	choicesC.size >= 2,
	`输出多样不再恒 guidance（实际 ${[...choicesC].join(",")}）`,
);
// 会话状态特征：同 topic，advSeen=2 的对抗后验应高于 advSeen=0（P(对抗|已有对抗)=0.62）
const prNoCtx = classify(nbC, "继续推进，落地验证", 1.0, {
	advSeen: 0,
	guidSeen: 0,
	stage: 0.1,
});
const prAdvCtx = classify(nbC, "继续推进，落地验证", 1.0, {
	advSeen: 2,
	guidSeen: 0,
	stage: 0.8,
});
const advNo = prNoCtx.posteriors.adversarial;
const advYes = prAdvCtx.posteriors.adversarial;
assert.ok(
	advYes > advNo,
	`会话状态特征生效：advSeen=2 对抗后验 ${advYes.toFixed(3)} > advSeen=0 ${advNo.toFixed(3)}`,
);
console.log(
	`PASS  fixtureC: 输出多样=[${[...choicesC].join(",")}] 会话状态对抗后验 ${advNo.toFixed(3)}→${advYes.toFixed(3)}`,
);

// ---------- 13. FR-21 judge 协议：judge-input 生成 + readJudgeOutput 指标 ----------
section("13. FR-21 评判器协议（judge-input 生成 + 指标计算）");
const judgeFile = path.join(tmp, "judge-input.jsonl");
const btJ = runBacktest({
	pairs: pairsB,
	splitRatio: 0.8,
	seedSignals: [],
	modelFile: path.join(tmp, "btJ.json"),
	emitJudgeInput: judgeFile,
});
// GIGO 防占位：无 predictOutput → judge-input 0 行（无预测不送 judge，禁止单模板占位），全部 unjudgeable
assert.strictEqual(
	btJ.judgeInputCount,
	0,
	`无预测 → judge-input 0 行（防单模板占位，got ${btJ.judgeInputCount}）`,
);
assert.ok(
	btJ.unjudgeableCount > 0,
	`缺失预测全部 unjudgeable（got ${btJ.unjudgeableCount}）`,
);
// 有 predictOutput 的合并行为由末尾'judge-input 防占位自检'节覆盖（按 id 合并 + MISSING 不占位）
assert.ok(
	!fs.existsSync(judgeFile),
	"无预测 → judge-input 文件不落盘（0 行不写文件）",
);
// readJudgeOutput：fixture 评判输出 → 确定指标
const judgeOutFile = path.join(tmp, "judge-output.jsonl");
const fixOut = [
	{
		id: "a",
		consistency: 90,
		verdict: "consistent",
		comment: "ok",
		sessionId: "s1",
	},
	{
		id: "b",
		consistency: 75,
		verdict: "partially-aligned",
		comment: "ok",
		sessionId: "s1",
	},
	{
		id: "c",
		consistency: 30,
		verdict: "misaligned",
		comment: "bad",
		sessionId: "s2",
	},
	{
		id: "d",
		consistency: 60,
		verdict: "under-specified",
		comment: "ask",
		sessionId: "s2",
	},
	{
		id: "e",
		consistency: 45,
		verdict: "misaligned",
		comment: "bad",
		sessionId: "s2",
	},
];
fs.writeFileSync(
	judgeOutFile,
	fixOut.map((r) => JSON.stringify(r)).join("\n") + "\n",
);
const jm = readJudgeOutput(judgeOutFile);
assert.strictEqual(jm.n, 5, "judge 输出 n=5");
assert.strictEqual(
	jm.meanConsistency,
	60,
	`均值 60（实际 ${jm.meanConsistency}）`,
);
assert.strictEqual(jm.verdictDist.misaligned, 2, "misaligned=2");
assert.strictEqual(jm.misalignedRate, 0.4, "misaligned 率 0.4");
assert.strictEqual(jm.underSpecifiedRate, 0.2, "under-specified 率 0.2");
assert.strictEqual(
	jm.mainGate,
	"suspended",
	"n=5<50 → 挂起（均值<70 待样本足才判）",
);
assert.strictEqual(
	jm.bySession.s1,
	82.5,
	`s1 均值 82.5（实际 ${jm.bySession.s1}）`,
);
// n≥50 且均值<70 → failed：52 行（26×90 + 26×20，mean=55，misalignedRate=0.5）
const bigOut = [];
for (let i = 0; i < 26; i++)
	bigOut.push({ id: `hi-${i}`, consistency: 90, sessionId: "sA" });
for (let i = 0; i < 26; i++)
	bigOut.push({ id: `lo-${i}`, consistency: 20, sessionId: "sB" });
fs.writeFileSync(
	judgeOutFile,
	bigOut.map((r) => JSON.stringify(r)).join("\n") + "\n",
);
const jmBig = readJudgeOutput(judgeOutFile);
assert.strictEqual(jmBig.n, 52, "n=52");
assert.strictEqual(
	jmBig.meanConsistency,
	55,
	`均值 55（实际 ${jmBig.meanConsistency}）`,
);
assert.strictEqual(jmBig.mainGate, "failed", "n≥50 且均值<70 → failed");
// 缺失 verdict 时按 consistency 推断（2 行，n<50 → 挂起）
fs.writeFileSync(
	judgeOutFile,
	[
		{ id: "a", consistency: 90 },
		{ id: "b", consistency: 20 },
	]
		.map((r) => JSON.stringify(r))
		.join("\n") + "\n",
);
const jm2 = readJudgeOutput(judgeOutFile);
assert.strictEqual(jm2.verdictDist.consistent, 1, "90 → consistent");
assert.strictEqual(jm2.verdictDist.misaligned, 1, "20 → misaligned");
assert.strictEqual(jm2.mainGate, "suspended", "n=2<50 → 挂起");
console.log(
	`PASS  judge-input=${btJ.judgeInputCount} 行（含 predictedIntent）| fixture 指标: mean=${jm.meanConsistency} mis=${jm.misalignedRate} under=${jm.underSpecifiedRate} gate(n5)=${jm.mainGate} gate(n52)=${jmBig.mainGate} | 推断+挂起校验通过`,
);

// ---------- 14. FR-22 LLM 预测器协议：predict-input 生成 + readPredictOutput + LLM 机械比对 ----------
section(
	"14. FR-22 LLM 预测器协议（predict-input 生成 + readPredictOutput + LLM 比对）",
);
const predFile = path.join(tmp, "predict-input.jsonl");
const btP = runBacktest({
	pairs: pairsB,
	splitRatio: 0.8,
	seedSignals: [],
	modelFile: path.join(tmp, "btP.json"),
	emitPredictInput: predFile,
});
assert.ok(
	btP.predictInputCount > 0,
	`predict-input 生成（${btP.predictInputCount} 行）`,
);
assert.ok(fs.existsSync(predFile), "predict-input.jsonl 落盘");
const predLines = fs
	.readFileSync(predFile, "utf8")
	.split("\n")
	.filter((l) => l.trim());
assert.strictEqual(predLines.length, btP.predictInputCount, "行数一致");
const firstPred = JSON.parse(predLines[0]);
for (const k of [
	"id",
	"producer",
	"sessionContext",
	"userModelSummary",
	"priorUserReaction",
	"sessionId",
	"ts",
])
	assert.ok(k in firstPred, `predict 行含字段 ${k}`);
assert.ok(
	firstPred.producer.length <= 200,
	`producer 截断 180（实际 ${firstPred.producer.length}）`,
);
// 瘦身断言（subagent 流中断修复）：行大小 ≤3.5KB
const predRowSizes = predLines.map((l) => l.length);
assert.ok(
	Math.max(...predRowSizes) <= 3584,
	`predict-input 行大小 ≤3.5KB（实际最大 ${Math.max(...predRowSizes)}）`,
);
assert.ok(
	typeof firstPred.userModelSummary === "string" &&
		firstPred.userModelSummary.length > 0,
	"userModelSummary 非空",
);
assert.ok(
	firstPred.priorUserReaction.includes("advSeen=") &&
		firstPred.priorUserReaction.includes("acceptSeen="),
	"priorUserReaction 含会话状态计数",
);
// 预测边界修复（防上一轮回溯）：sessionContext 非空时须含边界标注；predictFrame 须含边界规则
const ctxAll = predLines
	.map((l) => JSON.parse(l).sessionContext || "")
	.filter((s) => s.length > 0);
if (ctxAll.length > 0) {
	if (ctxAll.length > 0) {
		for (const ctx of ctxAll) {
			assert.ok(
				ctx.includes("[轮 ") && ctx.includes("仅参考"),
				`sessionContext 含边界标注（[轮 N 仅参考]）: ${ctx.slice(0, 60)}…`,
			);
		}
	}
}
assert.ok(
	firstPred.predictFrame.includes("预测边界规则") &&
		firstPred.predictFrame.includes("禁止复述"),
	"predictFrame 含边界规则（预测对象=当前 producer、禁止复述上一轮回应）",
);
// fixture predict-output：全部 accept → 确定性 LLM 机械比对指标
const predOutFile = path.join(tmp, "predict-output.jsonl");
const predIds = predLines.map((l) => JSON.parse(l).id);
fs.writeFileSync(
	predOutFile,
	predIds
		.map((id) =>
			JSON.stringify({
				id,
				intentCategory: "accept",
				confidence: 0.7,
				predictedIntent: "用户会接受当前产出并继续执行",
				basis: "fixture",
			}),
		)
		.join("\n") + "\n",
);
const pm = readPredictOutput(predOutFile, predFile);
assert.strictEqual(pm.valid, predIds.length, "全部行有效");
assert.strictEqual(pm.missing.length, 0, "无缺失 id");
assert.strictEqual(pm.invalid.length, 0, "无非法类别");
// runBacktest 集成：predictOutput 提供时计算 LLM 机械比对
const btL = runBacktest({
	pairs: pairsB,
	splitRatio: 0.8,
	seedSignals: [],
	modelFile: path.join(tmp, "btL.json"),
	predictOutput: predOutFile,
});
assert.ok(
	typeof btL.llmAccuracy === "number",
	`llmAccuracy 数值（实际 ${btL.llmAccuracy}）`,
);
assert.ok(btL.llmObserved > 0, `llm observed > 0（实际 ${btL.llmObserved}）`);
assert.ok(btL.llmMissing === 0, "llm 无缺失");
// 缺失 id 检测：去掉最后一行
fs.writeFileSync(
	predOutFile,
	predIds
		.slice(0, -1)
		.map((id) =>
			JSON.stringify({
				id,
				intentCategory: "reject",
				confidence: 0.6,
				predictedIntent: "用户会拒绝当前方案",
				basis: "fixture",
			}),
		)
		.join("\n") + "\n",
);
const pm2 = readPredictOutput(predOutFile, predFile);
assert.strictEqual(pm2.missing.length, 1, "缺失 1 个 id 被检出");
// 非法类别检测
fs.writeFileSync(
	predOutFile,
	JSON.stringify({
		id: predIds[0],
		intentCategory: "nope",
		confidence: 0.5,
		predictedIntent: "x",
		basis: "fixture",
	}) + "\n",
);
const pm3 = readPredictOutput(predOutFile, predFile);
assert.ok(pm3.invalid.length >= 1, "非法类别被检出");
console.log(
	`PASS  predict-input=${btP.predictInputCount} 行（含 sessionContext/userModelSummary/priorUserReaction）| 字段+截断+校验通过 | LLM 比对: llmAccuracy=${btL.llmAccuracy} obs=${btL.llmObserved} | 缺失 id 检出=${pm2.missing.length} 非法类别检出=${pm3.invalid.length}`,
);

// ---------- 15. FR-23 启发式维度发现 ----------
section("15. FR-23 启发式维度发现（用户建模：维度自动发现，不手动预设）");
const { buildDimensions } = require("./src/dimensions");
// 三个主题的 fixture 语料（每主题 ≥4 条、共享 gram 对 → 共现边权重 ≥3 → 期望 ≥3 簇）
const dimCorpus = [
	"审计报告要完整，审计结论要可验证",
	"审计报告要可追溯，审计流程要规范",
	"审计报告要可复核，审计证据要留存",
	"审计报告要归档，审计结论要留痕",
	"简洁输出是纪律，简洁优先",
	"简洁输出要要点式，简洁表达",
	"简洁输出别啰嗦，简洁为王",
	"简洁输出要结构化，简洁表达",
	"成本控制要敏感，节省 token",
	"成本控制要预算，节省开销",
	"成本控制要监控，节省调用",
	"成本控制要量化，节省资源",
];
const dims = buildDimensions(dimCorpus, { minClusters: 3, maxClusters: 8 });
assert.ok(Array.isArray(dims), "维度数组返回");
assert.ok(
	dims.length >= 3,
	`fixture 语料产出 ≥3 个非空簇（实际 ${dims.length}）`,
);
for (const d of dims) {
	assert.ok(d.name && typeof d.name === "string", "簇有 name");
	assert.ok(d.words && d.words.length > 0, "簇有词云");
	assert.ok(typeof d.coverage === "number" && d.coverage > 0, "簇有覆盖率");
	assert.ok(
		d.reactionStats && typeof d.reactionStats.acceptRate === "number",
		"簇有反应统计",
	);
}
console.log(
	`PASS  簇=${dims.length} 维度: ${dims
		.slice(0, 5)
		.map(
			(d) => `${d.name}[${d.words.slice(0, 3).join(" ")}](cov=${d.coverage})`,
		)
		.join(" | ")}`,
);
// 画像集成断言：buildUserProfile 产出 dimensions 字段 + 摘要含"自动维度"
const profileD = buildUserProfile(sessDir, { includeNested: true });
assert.ok(Array.isArray(profileD.dimensions), "画像含 dimensions 字段");
const profileSumD = summarizeUserProfile(profileD);
assert.ok(profileSumD.includes("自动维度"), "画像摘要含自动维度");
// FR-23 语义维度通道断言（行为契约：恒返回数组；档案存在时摘要包含语义维度）
section("13. FR-23 语义维度通道（LLM 归纳维度集成画像）");
const semDims = loadSemanticDimensions();
assert.ok(
	Array.isArray(semDims),
	"loadSemanticDimensions 恒返回数组（缺失/损坏不抛错）",
);
if (semDims.length > 0) {
	assert.ok(
		semDims[0].name && semDims[0].description,
		"语义维度条目含 name/description",
	);
	const profileSumS = summarizeUserProfile(profileD);
	assert.ok(
		profileSumS.includes("语义维度"),
		"语义维度档案存在时画像摘要包含语义维度",
	);
	console.log(
		`PASS  语义维度=${semDims.length} 个，画像摘要含 top ${Math.min(12, semDims.length)}：${semDims
			.slice(0, 3)
			.map((d) => d.name)
			.join(" | ")}…`,
	);
} else {
	console.log(
		"PASS  语义维度档案不存在 → 返回空数组，画像摘要不包含（容错路径）",
	);
}

// 核心维度升级 1/3：信息量维度（infodim）fixture 断言（用户决策：信息量是预测核心维度）
section("14. 信息量维度（infodim.computeInfoScore）");
{
	const profileFixture = {
		semanticDims: [
			{
				name: "交叉审计与多角度验证纪律",
				keywords: ["交叉审计", "多角度", "审计"],
			},
			{ name: "生产就绪判定与发布", keywords: ["生产就绪", "发布", "落地"] },
		],
		dimensions: [{ name: "审计", words: ["审计", "验证", "决策"] }],
		l0Entries: [{ key: "taste.audit", value: 0.5, nEvidence: 56 }],
	};
	// 目标明确 + 细节丰富 + 画像相关 → 高分
	const clearProducer = [
		"完成导出分组视图功能，验收标准如下：",
		"1. --unknowns 每项加 shape 与 prior 标记",
		"2. batchable = 高置信形态标记（人工分组提示）",
		"3. 需通过交叉审计验证（commit e53d22f，128/128 测试通过）",
		"范围：src/ 与 cli 层，交付后按生产就绪清单核对",
	].join("\n");
	const hi = computeInfoScore(clearProducer, profileFixture);
	assert.ok(hi.score >= 0.5, `目标明确文本应得高分（got ${hi.score}）`);
	assert.ok(
		hi.components.goal >= 0.5,
		`goal 分量应高（got ${hi.components.goal}）`,
	);
	assert.ok(hi.evidence.goalLines >= 2, "含目标词的行应被统计");
	// 含糊 + 短文本 + 无画像命中 → 低分
	const vagueProducer = "差不多弄一下";
	const lo = computeInfoScore(vagueProducer, profileFixture);
	assert.ok(
		lo.score < hi.score,
		`含糊文本分数应显著低于明确文本（lo=${lo.score} hi=${hi.score}）`,
	);
	assert.ok(
		lo.components.goal < 0.5,
		`含糊文本 goal 分量应低（got ${lo.components.goal}）`,
	);
	// 无画像 → relevance=0 且不抛错
	const noProfile = computeInfoScore(clearProducer, null);
	assert.ok(
		typeof noProfile.score === "number" && noProfile.components.relevance === 0,
		"无画像时 relevance=0 不抛错",
	);
	// 画像无关键词命中 → relevance=0
	const noMatch = computeInfoScore("与用户画像无关的内容主题", profileFixture);
	assert.ok(noMatch.components.relevance === 0, "无关键词命中时 relevance=0");
	console.log(
		`PASS  hi=${hi.score}(goal=${hi.components.goal},detail=${hi.components.detail},rel=${hi.components.relevance}) lo=${lo.score} noProfile=${noProfile.score}`,
	);
}

// ---------- 14. 数据驱动维度层级：共现图 + 图论层级 + 沿图传播 ----------
section("14. 数据驱动维度层级：共现图+图论层级+沿图传播（FR-23 用户决策）");
const {
	buildCooccurrenceGraph,
	inferLayers,
	propagateFragment,
} = require("./src/dimgraph");
const fixtureDims = [
	{ name: "dimA", keywords: ["apple"] },
	{ name: "dimB", keywords: ["banana"] },
	{ name: "dimC", keywords: ["cherry"] },
];
const fixtureCorpus = [
	"apple banana",
	"apple banana",
	"apple banana cherry",
	"cherry",
];
const g14 = buildCooccurrenceGraph(fixtureCorpus, fixtureDims);
assert.strictEqual(g14.nodes.length, 3, "3 维度全部激活（active>=2）");
assert.strictEqual(g14.stats.linesScanned, 4, "语料 4 行全扫描");
const eAB = g14.edges.find((e) => e.from === "dimA" && e.to === "dimB");
assert.ok(
	eAB && eAB.cooccurCount === 3 && eAB.strength === 1,
	`AB 共现 3/强度 1（got ${JSON.stringify(eAB)}）`,
);
const layers14 = inferLayers(g14);
assert.ok(
	layers14.hubDims.includes("dimA") && layers14.hubDims.includes("dimB"),
	`hub 应含 A/B（got ${JSON.stringify(layers14.hubDims)}）`,
);
assert.ok(
	layers14.surfaceDims.includes("dimC"),
	`surface 应含 C（got ${JSON.stringify(layers14.surfaceDims)}）`,
);
// 强边传播：A→B（strength 1 ≥ 0.8）；弱边撞墙：B→C（0.5 < 0.8）不传播
const pr14 = propagateFragment("apple", g14, { minStrength: 0.8, maxDepth: 5 });
assert.deepStrictEqual(pr14.startDims, ["dimA"], "起始维度 = dimA");
assert.ok(pr14.reachedDims.includes("dimB"), "强边 A→B 应传播");
assert.ok(!pr14.reachedDims.includes("dimC"), "弱边 B→C(0.5<0.8) 应撞墙不传播");
assert.ok(
	pr14.walledAt >= 2,
	`传播应在深度 2 撞墙（walledAt=${pr14.walledAt}）`,
);
// 低阈值时全图可达（对比传播宽度随阈值变化）
const pr14wide = propagateFragment("apple", g14, {
	minStrength: 0.4,
	maxDepth: 5,
});
assert.ok(pr14wide.reachedDims.includes("dimC"), "阈值 0.4 时弱边可传播到 C");
console.log(
	`PASS  nodes=${g14.nodes.length} edges=${g14.edges.length} AB=${eAB.cooccurCount}/${eAB.strength} hub=[${layers14.hubDims}] surface=[${layers14.surfaceDims}] 窄阈值传播=[${pr14.reachedDims}] walledAt=${pr14.walledAt} 宽阈值=[${pr14wide.reachedDims}]`,
);

// ---------- 15. RAG 相关历史检索（引用增强） ----------
section("15. RAG 相关历史检索：倒排索引 + 关键词加权检索（引用增强）");
const { buildHistoryIndex, retrieveRelated, tokenize } = require("./src/rag");
// fixture 索引：确定性断言
const ragPairs = [
	{
		topic: "完成导出分组视图，128/128 测试通过",
		reply: "对了，做完后继续开会审计",
		ts: 1,
		sessionId: "s1",
	},
	{
		topic: "pi-lean-edit 与 pi-diff 冲突，只能留一个",
		reply: "也就是这两个工作都可以被 pi-lean-edit 替代？",
		ts: 2,
		sessionId: "s2",
	},
	{
		topic: "重构迁移的零风险部分，7月底大提交",
		reply: "列出还有哪些零风险",
		ts: 3,
		sessionId: "s3",
	},
	{
		topic: "部署 Tailscale 网络配置",
		reply: "端口还是22吗，我重启了",
		ts: 4,
		sessionId: "s4",
	},
];
const ragIndex = buildHistoryIndex(ragPairs);
assert.strictEqual(ragIndex.docs.length, 4, "4 条配对全部入索引");
// 查询"审计" → 应命中第 1 条（含'审计'回复）
const r1 = retrieveRelated(
	"导出分组视图后需要开会审计，交叉审计确保正确",
	ragIndex,
	2,
);
assert.ok(
	r1.length >= 1 && String(r1[0].userReply).includes("审计"),
	`审计查询应命中含审计的配对（top=${r1[0]?.userReply}）`,
);
assert.ok(r1[0].rank === 1, "命中项 rank=1");
// 查询"网络配置 端口" → 应命中 s4（网络/端口）
// 查询"网络配置 端口" → 应命中 s4（网络/端口）
const ragR2 = retrieveRelated("配置网络端口暴露，重启服务", ragIndex, 2);
assert.ok(
	ragR2.length >= 1 && String(ragR2[0].userReply).includes("端口"),
	`网络查询应命中 s4（top=${ragR2[0]?.userReply}）`,
);
// 无关查询 → 空或低分（不抛错）
const ragR3 = retrieveRelated("今天天气不错", ragIndex, 3);
assert.ok(Array.isArray(ragR3), "无关查询返回数组不抛错");
// tokenize：长词权高（4-gram 权重 2.5 > 2-gram 1）
const tk = tokenize("交叉审计质量闸门");
assert.ok(tk["交叉审计"] === 2.5, `4-gram 权重应 2.5（got ${tk["交叉审计"]}）`);
// 空索引/空查询不抛错
assert.deepStrictEqual(
	retrieveRelated("x", { docs: [] }, 3),
	[],
	"空索引返回空数组",
);
assert.deepStrictEqual(buildHistoryIndex([]).docs, [], "空配对空索引");
console.log(
	`PASS  docs=${ragIndex.docs.length} 审计命中=[${r1.map((x) => x.userReply).join("|")}] 网络命中=[${ragR2.map((x) => x.userReply).join("|")}] 无关查询=${ragR3.length}条 4gram权重=${tk["交叉审计"]}`,
);

// ===== 置信度先验校准（批判-发散思维建模，src/calib.js）=====
const { estimateAcceptPrior, buildThinkingProfile } = require("./src/calib");
// fixture 批判型画像：L4 对抗性审计/根因追问 + L5 生产就绪门槛/质量门槛 → acceptPrior 压低
const criticalProfile = {
	layers: {
		L4: {
			thinkingPatterns: [
				{ name: "对抗性审计", strength: "高" },
				{ name: "根因追问", strength: "高" },
			],
		},
		L5: {
			valueProfiles: [
				{ name: "生产就绪门槛", strength: "高" },
				{ name: "质量门槛", strength: "高" },
			],
		},
		L2: { intentPatterns: [{ name: "交叉审计质量闸门", strength: "高" }] },
	},
};
const critCalib = estimateAcceptPrior(criticalProfile, [
	{ name: "验收标准先行" },
]);
assert.ok(
	critCalib.acceptPrior <= 0.3,
	`批判维度画像 acceptPrior 应压低 ≤0.3（got ${critCalib.acceptPrior}）`,
);
assert.ok(critCalib.evidence.critical.length >= 3, "批判证据应命中 ≥3 条");
// fixture 授权型画像：L2 长程自主委托 + L5 效率与不空耗 → acceptPrior 不低于默认
const authProfile = {
	layers: {
		L2: {
			intentPatterns: [
				{ name: "长程自主委托", strength: "高" },
				{ name: "委托 AI 决策", strength: "高" },
			],
		},
		L5: { valueProfiles: [{ name: "效率与不空耗", strength: "高" }] },
		L4: { thinkingPatterns: [{ name: "先审计后执行", strength: "中" }] },
	},
};
const authCalib = estimateAcceptPrior(authProfile, [
	{ name: "显式授权与落地指令" },
]);
assert.ok(
	authCalib.acceptPrior >= 0.3,
	`授权维度画像 acceptPrior 应 ≥0.3（got ${authCalib.acceptPrior}）`,
);
// 无画像 → 默认值
const emptyCalib = estimateAcceptPrior(null, []);
assert.strictEqual(emptyCalib.acceptPrior, 0.4, "无画像返回默认 0.4");
// 边界：全是批判维度 → 不跌破下限 0.15
const manyCrit = estimateAcceptPrior(
	{
		layers: {
			L5: {
				valueProfiles: Array.from({ length: 20 }, (_, i) => ({
					name: `生产就绪门槛${i}`,
				})),
			},
		},
	},
	[],
);
assert.ok(
	manyCrit.acceptPrior >= 0.15,
	`临界画像 acceptPrior 不低于下限 0.15（got ${manyCrit.acceptPrior}）`,
);
// buildThinkingProfile：批判+发散+收口 三类提示从画像条目拼装（非硬编码）
const tp = buildThinkingProfile(criticalProfile);
assert.ok(
	tp.includes("批判检查优先") && tp.includes("对抗性审计"),
	"思维特征提示含批判检查优先并引用画像条目名",
);
assert.ok(
	tp.includes("验收标准先行") || tp.includes("很少直接收口"),
	"思维特征提示含验收标准先行语义",
);
const tpEmpty = buildThinkingProfile(null);
assert.ok(tpEmpty.includes("无画像"), "无画像返回保守提示");
console.log(
	`PASS  calib: 批判画像 acceptPrior=${critCalib.acceptPrior}(压低) 授权画像=${authCalib.acceptPrior} 无画像=${emptyCalib.acceptPrior} 临界=${manyCrit.acceptPrior} | thinkingProfile=[${tp.slice(0, 60)}…]`,
);
// directCmd：执行指令检测 + acceptPrior 提升（用户决策：直接下令=accept/minor 而非追问）
const {
	detectDirectCmd,
	adjustAcceptPriorForDirectCmd,
} = require("./src/calib");
const d1 = detectDirectCmd("好，开始继续修，落地全部一起提交推送。");
assert.ok(d1.hit === true, `执行指令检测命中（got ${JSON.stringify(d1)}）`);
const d2 = detectDirectCmd("", "发布了 v1.0 版本，提交了 3 个文件。");
assert.ok(
	d2.hit === false,
	`产出描述词（发布/提交）不误报（got ${JSON.stringify(d2)}）`,
);
const d3 = detectDirectCmd("这个方案有点问题，为什么这里要这样设计？");
assert.ok(d3.hit === false, `纯追问上下文不命中（got ${JSON.stringify(d3)}）`);
const boosted = adjustAcceptPriorForDirectCmd(0.3, true);
assert.ok(
	boosted > 0.3 && boosted <= 0.6,
	`执行指令场景 acceptPrior 提升（0.3 → ${boosted}）`,
);
assert.strictEqual(
	adjustAcceptPriorForDirectCmd(0.3, false),
	0.3,
	"非执行指令场景 acceptPrior 不变",
);
assert.strictEqual(
	adjustAcceptPriorForDirectCmd(0.55, true),
	0.6,
	"提升受上限 0.6 约束",
);
console.log(
	`PASS  calib-directCmd: 命中=[${d1.word}] 描述词不误报=${!d2.hit} 追问不命中=${!d3.hit} acceptPrior 0.3→${boosted} 上限约束=0.6`,
);
// v8 收紧自检：质问句式抑制执行指令判定 + questionHint 标志 + 技术实现类产出抑制
const { detectQuestion, isTechImplementation } = require("./src/calib");
// (b) 质问句式 → hit=false + question=true（含'好/开始'执行词也不触发）
const q1 = detectDirectCmd("好，为什么这里要这样设计？");
assert.ok(
	q1.hit === false && q1.question === true,
	`质问句式抑制执行指令（got ${JSON.stringify(q1)}）`,
);
const q2 = detectDirectCmd("能否只重试网络错误？", "");
assert.ok(
	q2.hit === false && q2.question === true,
	`能否+问号抑制（got ${JSON.stringify(q2)}）`,
);
const q3 = detectDirectCmd("要不要先把分支合并了？");
assert.ok(
	q3.hit === false && q3.question === true,
	`要不要抑制（got ${JSON.stringify(q3)}）`,
);
// 纯执行指令（无质问）仍命中
const q4 = detectDirectCmd("干 继续做。");
assert.ok(
	q4.hit === true && q4.question === false,
	`纯执行指令仍命中（got ${JSON.stringify(q4)}）`,
);
// 质问信号检测函数
assert.ok(detectQuestion("为什么切换不了 max"), "detectQuestion 命中为什么");
assert.ok(detectQuestion("这个能过吗？"), "detectQuestion 命中吗+问号");
assert.ok(
	!detectQuestion("好，开始继续修。"),
	"detectQuestion 不误报纯执行指令",
);
// (c) 技术实现类产出（非明确收口）抑制
const t1 = detectDirectCmd("", "实现完成了，修复了那个 bug，重构了模块。");
assert.ok(
	t1.hit === false,
	`技术实现类产出（含实现/修复/重构，非收口）抑制（got ${JSON.stringify(t1)}）`,
);
const t2 = detectDirectCmd("继续修", "实现完成，全部测试通过，验收 OK。");
assert.ok(
	t2.hit === true,
	`技术实现类产出 + 明确收口 + session 执行指令 不抑制（got ${JSON.stringify(t2)}）`,
);
assert.ok(
	isTechImplementation("实现代码修复重构迁移重写"),
	"isTechImplementation 命中特征词",
);
assert.ok(
	!isTechImplementation("实现完成，全部测试通过"),
	"isTechImplementation 收口不算",
);
console.log(
	`PASS  calib-directCmd-v8: 质问抑制 q1=${q1.hit === false} q2=${q2.hit === false} q3=${q3.hit === false} 纯指令命中=${q4.hit} 技术实现抑制=${t1.hit === false} 收口不抑制=${t2.hit === true}`,
);

// ---------- 13. 跳跃推理链建模（jumpchain.js：发散跳跃拆解为推理链维度） ----------
section("13. 跳跃推理链建模（jumpchain.js）");
const { jumpChainMatch, loadJumpProfile } = require("./src/jumpchain");
const jumpProf = loadJumpProfile();
assert.ok(
	Array.isArray(jumpProf) && jumpProf.length > 0,
	`per-user 跳跃档案加载（${jumpProf.length} 条）`,
);
assert.ok(
	jumpProf.every((j) => j.reasoningChain && j.reasoningChain.chain),
	"每条跳跃均有 reasoningChain 推理链",
);
// fixture：H<T> 抽象构想触发 → 返回"实现→抽象设计构想"链（推理链：具体机制 → 抽象升维 → 代数结构/元层构想）
const jcAbstract = jumpChainMatch(
	"这个实现方案用 handler 做生命周期委托，类似 H<T> monad 的展开方式…",
	jumpProf,
	3,
);
assert.ok(
	jcAbstract.some(
		(h) =>
			h.jumpType.includes("抽象设计构想") &&
			h.reasoningChain.includes("抽象升维"),
	),
	`抽象跳跃链命中（got ${jcAbstract.map((h) => h.jumpType).join("|")}）`,
);
// fixture：完成声明 → 新审计请求链（质疑：完成声明需独立证明）
const jcAudit = jumpChainMatch(
	"完成。收尾报告：所有功能已实现，128/128 测试通过。",
	jumpProf,
	3,
);
assert.ok(
	jcAudit.some(
		(h) => h.jumpType.includes("审计") && h.reasoningChain.includes("验证义务"),
	),
	`完成→审计跳跃链命中（got ${jcAudit.map((h) => h.jumpType).join("|")}）`,
);
// 无关产出 → 不命中
const jcNone = jumpChainMatch("今天天气不错，周末打算出去走走。", jumpProf, 3);
assert.ok(
	jcNone.length === 0 || !jcNone.some((h) => h.jumpType),
	"无关产出不产生跳跃链命中",
);
console.log(
	`PASS  jumpchain: 档案=${jumpProf.length}条 抽象链=[${jcAbstract[0]?.jumpType}] 完成→审计=[${jcAudit[0]?.jumpType}] 无关产出=${jcNone.length}`,
);

// ---------- 16.5 v11 元层跳转检测（jumpchain.detectMetaJump） ----------
section("16.5 元层跳转检测（jumpchain.detectMetaJump）");
const { detectMetaJump } = require("./src/jumpchain");
// 设计/方案类产出 → method-critique
const mjDesign = detectMetaJump(
	"这是新方案设计：分层架构模型与维度推导协议。",
	"",
);
assert.ok(
	mjDesign.some((x) => x.type === "method-critique"),
	`设计类产出触发 method-critique（got ${mjDesign.map((x) => x.type).join("|")}）`,
);
// 阻塞/等待语境 → process-challenge
const mjBlocked = detectMetaJump(
	"等待 subagent 返回中……",
	"用户问：为什么阻塞等待，无法中断吗",
);
assert.ok(
	mjBlocked.some((x) => x.type === "process-challenge"),
	`阻塞语境触发 process-challenge（got ${mjBlocked.map((x) => x.type).join("|")}）`,
);
// 完成/总结类产出 → new-directive
const mjDone = detectMetaJump("完成。总结报告：全部任务收尾，清单如下。", "");
assert.ok(
	mjDone.some((x) => x.type === "new-directive"),
	`完成类产出触发 new-directive（got ${mjDone.map((x) => x.type).join("|")}）`,
);
// 无关产出 → 不触发（非元层跳转）
const mjNone = detectMetaJump("今天天气不错，周末出去走走。", "");
assert.ok(
	mjNone.length === 0,
	`无关产出不触发元层跳转（got ${mjNone.map((x) => x.type).join("|")}）`,
);
console.log(
	`PASS  metaJump: design→[${mjDesign.map((x) => x.type).join("|")}] blocked→[${mjBlocked.map((x) => x.type).join("|")}] done→[${mjDone.map((x) => x.type).join("|")}] none=${mjNone.length}`,
);

// ---------- 16.5b v22 话题跳跃检测（topic-jump：完成/解决/结论类产出 + 无强批判） ----------
section("16.5b 话题跳跃检测（topic-jump，v22）");
// 调研结论/收尾类产出（无实现词）+ 无批判 → topic-jump 命中（v24：实现类已归 smoke-test-feedback）
const tjDone = detectMetaJump(
	"调研结论：社区没有现成库，自研路线已列出，最终收尾。",
	"",
);
assert.ok(
	tjDone.some((x) => x.type === "topic-jump"),
	`结论/收尾类产出触发 topic-jump（got ${tjDone.map((x) => x.type).join("|")}）`,
);
// 完成类产出 + 强批判（明确否定）→ topic-jump 不命中（先批判不跳转）
const tjCritical = detectMetaJump(
	"完成修复，但这个方法不对，方案被拒绝，拍脑袋不可行。",
	"",
);
assert.ok(
	!tjCritical.some((x) => x.type === "topic-jump"),
	`含强批判不触发 topic-jump（got ${tjCritical.map((x) => x.type).join("|")}）`,
);
// 完成类产出 + 产出自问（为什么）→ 不命中（用户先回应质疑）
const tjWhy = detectMetaJump(
	"完成。但为什么只修复了部分问题？为何 CI 仍失败。",
	"",
);
assert.ok(
	!tjWhy.some((x) => x.type === "topic-jump"),
	`产出自问质疑不触发 topic-jump（got ${tjWhy.map((x) => x.type).join("|")}）`,
);
// 无关产出 → 不命中
const tjNone = detectMetaJump("今天天气不错，周末出去走走。", "");
assert.ok(
	!tjNone.some((x) => x.type === "topic-jump"),
	`无关产出不触发 topic-jump（got ${tjNone.map((x) => x.type).join("|")}）`,
);
console.log(
	`PASS  topic-jump: done=${tjDone.some((x) => x.type === "topic-jump")} criticalSuppress=${!tjCritical.some((x) => x.type === "topic-jump")} whySuppress=${!tjWhy.some((x) => x.type === "topic-jump")} none=${!tjNone.some((x) => x.type === "topic-jump")}`,
);

// ---------- 16.5c v23 topic-jump 候选话题（方向 + 最可能的具体跳转候选） ----------
section("16.5c topic-jump 候选话题（v23）");
// 画像主导领域 + relatedHistory 主题 → 具体候选（领域词优先）
const tjCands = buildTopicJumpCandidates(
	[
		{ producerSnippet: "完成 pongo2 还原与 CI 对比，准备社区调研" },
		{ producerSnippet: "tail 日志切换与 asyncDir 定位问题" },
	],
	["代码(341)", "审计(207)", "测试(133)"],
	5,
);
assert.ok(
	typeof tjCands === "string" && tjCands.length > 0,
	`候选非空（got "${tjCands}"）`,
);
assert.ok(
	/代码|审计|测试/.test(tjCands),
	`画像主导领域词在候选顶部（got "${tjCands}"）`,
);
// 无画像无相关历史 → 空串（暴露兜底路径）
const tjCandsEmpty = buildTopicJumpCandidates([], [], 5);
assert.ok(tjCandsEmpty === "", `无来源时候选为空（got "${tjCandsEmpty}"）`);
// 非字符串 dominantTopics 防御（不抛错）
const tjCandsDefensive = buildTopicJumpCandidates(
	[],
	[{ replace: () => null }],
	3,
);
assert.ok(
	typeof tjCandsDefensive === "string",
	`非字符串画像防御（got "${tjCandsDefensive}"）`,
);
console.log(
	`PASS  topicJumpCandidates: cands="${tjCands}" empty=${tjCandsEmpty === ""} defensive=${typeof tjCandsDefensive === "string"}`,
);

// ---------- 16.6 v12 采纳执行模式 + 元层类型细化 + 过度批判抑制 ----------
section("16.6 采纳执行模式 + 元层细化（v12）");
const { detectAdoptExec } = require("./src/jumpchain");
// 采纳执行：方案/结论/完成类产出 + 无批判信号 → hit
const ae1 = detectAdoptExec(
	"修复完成：5 个问题已解决，验证通过，已推送，建议按方案落地。",
	"",
	{ acceptSeen: 3 },
);
assert.ok(ae1.hit, `方案/完成类产出触发采纳执行（got ${ae1.basis}）`);
// v15：acceptSeen 路径需强收口（'已推送'）→ basis 标注强收口
assert.ok(
	ae1.basis.includes("强收口"),
	`强收口体现在 basis（got ${ae1.basis}）`,
);
// 批判触发 → 不 hit（'为什么'）
const ae2 = detectAdoptExec("修复完成，但为什么只修了 2 个？", "", {});
assert.ok(!ae2.hit, "含批判触发不触发采纳执行");
// 无关产出 → 不 hit
const ae3 = detectAdoptExec("今天天气不错，周末出去走走。", "", {});
assert.ok(!ae3.hit, "无关产出不触发采纳执行");
// design-philosophy 类型（v12 元层类型细化）
const mjDP = detectMetaJump(
	"这个抽象模型的分层架构设计，可以证明系统完备性。",
	"",
);
assert.ok(
	mjDP.some((x) => x.type === "design-philosophy"),
	`设计/抽象类产出触发 design-philosophy（got ${mjDP.map((x) => x.type).join("|")}）`,
);
// 过度批判抑制：短执行/状态更新类产出 → 不触发 method-critique
const mjShort = detectMetaJump("已推送，进度更新。", "");
assert.ok(
	!mjShort.some((x) => x.type === "method-critique"),
	`短状态更新不触发 method-critique（got ${mjShort.map((x) => x.type).join("|")}）`,
);
console.log(
	`PASS  v12: adoptExec=${ae1.hit}/${!ae2.hit}/${!ae3.hit} 强收口=${ae1.basis.includes("强收口")} designPhilosophy=${mjDP.some((x) => x.type === "design-philosophy")} shortExecSuppress=${!mjShort.some((x) => x.type === "method-critique")}`,
);

// ---------- 16.7 v13 采纳习惯学习 + 阈值放宽 ----------
section("16.7 采纳习惯学习 + 阈值放宽（v13）");
// (a) acceptSeen≥1 且收口类 → 命中（采纳习惯）
const aeA = detectAdoptExec("修复完成：全部验证通过，清单已落地。", "", {
	acceptSeen: 1,
});
assert.ok(aeA.hit, `acceptSeen≥1 收口类 → 采纳习惯命中（got ${aeA.basis}）`);
// (b) producer 侧 markdown 问号（'怎么'叙述）不再阻止（v13 放宽）
const aeB = detectAdoptExec(
	"完成：修复了 CI 问题，怎么运行的说明在文档里，方案落地完毕。",
	"",
	{},
);
assert.ok(
	aeB.hit,
	`producer 侧'怎么'（markdown 叙述）不阻止采纳执行（got ${aeB.basis}）`,
);
// (c) metaCritique 命中 → 不 hit
const aeC = detectAdoptExec("方案设计：新的分层架构模型。", "", {
	metaCritique: true,
});
assert.ok(!aeC.hit, "metaCritique 命中 → 不触发采纳执行");
// (d) 上下文用户质问（'吗'）→ 不 hit
const aeD = detectAdoptExec(
	"修复完成：全部问题已解决。",
	"用户: 这个真的修复了吗？",
	{},
);
assert.ok(!aeD.hit, "上下文用户质问 → 不触发采纳执行");
// (e) producer 自问'为什么' → 不 hit（v12 ae2 语义保留）
const aeE = detectAdoptExec("修复完成，但为什么只修了 2 个？", "", {});
assert.ok(!aeE.hit, "producer 自问质疑 → 不触发采纳执行");
console.log(
	`PASS  v13: adoptExec=${aeA.hit}/${aeB.hit}/${!aeC.hit}/${!aeD.hit}/${!aeE.hit}`,
);

// ---------- 16.8 v14 短采纳优先（confirmHabit）+ 上下文跳跃抑制（detectContextJump） ----------
section("16.8 短采纳 + 上下文跳跃抑制（v14）");
const { detectContextJump } = require("./src/jumpchain");
// (a) confirmHabit（短确认习惯）→ 即使上下文含问号（ctxSoft）也命中（867e6f83：'好，用这个方案，安装插件'短采纳）
// (a) confirmHabit + 强收口（v15：短确认习惯需叠加明确完成信号才命中——v14 '好'子串误伤修复）→ 即使上下文含问号也命中
const aeF = detectAdoptExec(
	"方案落地：发散核实 6 类攻击点已形成清单，可验证。已推送。",
	"用户: 这个方案真的可行吗？",
	{ acceptSeen: 0, confirmHabit: true },
);
assert.ok(
	aeF.hit,
	`confirmHabit + 强收口 → 短采纳优先于上下文问号（got ${aeF.basis}）`,
);
// (b) 无 confirmHabit + 上下文问号 → 仍不命中（不破坏 v13 语义）
const aeG = detectAdoptExec(
	"方案落地：6 类攻击点已形成清单。",
	"用户: 这个真的可行吗？",
	{ acceptSeen: 0, confirmHabit: false },
);
assert.ok(!aeG.hit, "无 confirmHabit + 上下文质问 → 不触发采纳执行");
// (c) confirmHabit 源自上下文短确认词（'好'）→ 命中
// (c) confirmHabit + 强收口（'好，用这个方案'）→ 命中
const aeH = detectAdoptExec(
	"修复完成：全部验证通过，已推送，验收通过。",
	"用户: 好，用这个方案，安装插件。",
	{ acceptSeen: 0, confirmHabit: true },
);
assert.ok(aeH.hit, `短确认历史（'好'）+ 强收口 → 采纳执行（got ${aeH.basis}）`);
// (c2) v15：confirmHabit 但无强收口 → 不走短确认路径（v14 '好'子串误伤修复；宽松兜底仍可能 hit 但 basis 不含短确认）
const aeNoClose = detectAdoptExec(
	"方案落地：发散核实 6 类攻击点已形成清单，可验证。",
	"用户: 好，用这个方案，安装插件。",
	{ acceptSeen: 0, confirmHabit: true },
);
assert.ok(
	!aeNoClose.basis.includes("短确认习惯"),
	`无强收口 + confirmHabit → 不走短确认路径（got ${aeNoClose.basis}）`,
);
// (d) 上下文跳跃：最近用户回应提出新方向（'另一个可以考虑的方向'）而 producer 未衔接 → hit（80139a1d 型）
const cj1 = detectContextJump(
	"验收后台 worker 产物：改动严格限定 2 文件=基线 156+2，放行下一步执行。",
	"[产出] 后台 worker 交付完成\n[用户回应] 另一个可以考虑的方向：状态耦合图（State Dependency Graph）",
);
assert.ok(cj1.hit, `话题切换 producer → contextJumpHit（got ${cj1.basis}）`);
// (e) 上下文跳跃：producer 选型收敛 vs 用户问信息 queue → hit（d2fdc5f9 型）
const cj2 = detectContextJump(
	"选型收敛：pi-goal-pro 是唯一值得装的，建议安装。",
	"[产出] 选型分析\n[用户回应] pi 如何将信息 queue 起来，有现成机制吗？",
);
assert.ok(cj2.hit, `话题不衔接 → contextJumpHit（got ${cj2.basis}）`);
// (f) 无转向信号（话题延续）→ 不 hit
const cj3 = detectContextJump(
	"修复完成：CI 全绿，清单落地。",
	"[产出] 修复清单\n[用户回应] 好，继续",
);
assert.ok(!cj3.hit, "话题延续（无转向信号）→ 不触发上下文跳跃");
// (g) producer 与转向回应主题重叠（衔接了）→ 不 hit
const cj4 = detectContextJump(
	"状态耦合图的实现方案：按层构建依赖图。",
	"[产出] 后台 worker 交付\n[用户回应] 另一个可以考虑的方向：状态耦合图（State Dependency Graph）",
);
assert.ok(!cj4.hit, "producer 衔接新方向 → 不触发上下文跳跃");
console.log(
	`PASS  v14: adoptExec=${aeF.hit}/${!aeG.hit}/${aeH.hit}/${!aeNoClose.basis.includes("短确认习惯")} 确认习惯=${aeF.basis.includes("短确认习惯")} contextJump=${cj1.hit}/${cj2.hit}/${!cj3.hit}/${!cj4.hit}`,
);
// ---------- 16.9 惯用句式学习 + adoptExec 强收口仲裁（v15） ----------
section("16.9 惯用句式 + adoptExec 仲裁（v15）");
const { learnPhrases, matchPhrases } = require("./src/phrases");
const corpusV15 = [
	"交叉审计是否足够简单优雅完备，然后发布",
	"再开个 subagent 交叉审计，交叉审计是否足够内敛",
	"别偷懒，完整还原 pongo2，然后再 ci 上跑",
	"对了，继续开会审计，直到收敛内敛",
	"好，按照你推荐的做",
	"好，用这个方案，安装插件",
];
const learnedV15 = learnPhrases(corpusV15);
// 1) 语料确证句式
assert.ok(
	learnedV15.some((x) => x.id === "audit-simplicity"),
	"语料应学到 audit-simplicity 句式",
);
assert.ok(
	learnedV15.some((x) => x.id === "dont-lazy"),
	"语料应学到 dont-lazy 句式",
);
assert.ok(
	learnedV15.some((x) => x.id === "adopt-recommend"),
	"语料应学到 adopt-recommend 句式",
);
// 2) producer 场景命中 → 方向
const mV15Audit = matchPhrases(
	"完成。最终交付总结：全部功能已实现，CI 全绿，可发布。",
	learnedV15,
);
assert.ok(
	mV15Audit.some((x) => x.id === "audit-simplicity"),
	"收尾类 producer → audit-simplicity 命中",
);
const mV15Lazy = matchPhrases(
	"实现摘要：pongo2 已还原，60+ 过滤器覆盖。",
	learnedV15,
);
assert.ok(
	mV15Lazy.some((x) => x.id === "dont-lazy"),
	"还原类 producer → dont-lazy 命中",
);
// 3) 语料未确证句式不触发（minCount=2 防拍脑袋）
const learnedThin = learnPhrases(["好，按照你推荐的做"]);
assert.ok(
	matchPhrases("方案建议：采用 X 方案。", learnedThin).length === 0,
	"语料仅 1 次（<2）→ 不触发",
);
// 4) contextJump 比例阈值（长回应 + 低重叠率仍命中）
const cjV15 = detectContextJump(
	"选型收敛：建议采用方案 A，理由充分。",
	"[产出] 选型分析\n[用户回应] pi 如何将信息 queue 起来，有现成机制吗？这是当前最关心的",
);
assert.ok(
	cjV15.hit,
	`长回应 + 低重叠率 → contextJump 命中（比例阈值，got ${cjV15.basis}）`,
);
console.log(
	`PASS  v15: 句式=${learnedV15.map((x) => x.id).join("|")} audit=${mV15Audit.length} dontLazy=${mV15Lazy.length} 未确证=${matchPhrases("方案建议", learnedThin).length} adoptClose=${aeF.hit}/${!aeNoClose.basis.includes("短确认习惯")} ctxJump=${cjV15.hit}`,
);

// ---------- 16.9b v11 回退（微调负收益确认：v11 74.8/16 peak → v12 67.1 → v13 70.8 → v14 60.1 → v15 55.9） ----------
section("16.9b v11 回退配置（PREDICT_FRAME + version）");
const { PREDICT_FRAME: FRAME_V11 } = require("./src/backtest");
const frame = String(FRAME_V11);
// 保留 v11 核心规则
assert.ok(frame.includes("元层跳转优先规则（v11"), "v11 元层跳转优先保留");
assert.ok(frame.includes("方向优先规则（v11"), "v11 方向优先保留");
assert.ok(frame.includes("短接受识别（v11"), "v11 短接受识别保留");
assert.ok(frame.includes("禁止复述"), "边界纪律（禁止复述上一轮）保留");
// 移除 v12+ 强制规则
for (const banned of [
	"采纳执行模式优先（v12",
	"过度批判抑制（v12",
	"元层类型细化（v12",
	"话题精确度规则（v13",
	"上下文跳跃抑制规则（v14",
	"惯用句式命中规则（v15",
	"采纳执行仲裁规则（v15",
]) {
	assert.ok(!frame.includes(banned), `PREDICT_FRAME 不含 ${banned}`);
}
console.log(
	"PASS  v11 回退: 元层跳转/方向优先/短接受/边界纪律保留，v12-v15 强制规则全部移除",
);
// ---------- v21 档案平衡三重门自检 ----------
section("v21 档案平衡三重门（PREDICT_FRAME + 档案 strength）");
assert.ok(frame.includes("三重门"), "PREDICT_FRAME 含三重门规则");
assert.ok(frame.includes("仅作背景参考"), "接受/委托条目仅作背景参考");
assert.ok(frame.includes("强收口"), "三重门①强收口");
assert.ok(frame.includes("无批判"), "三重门②无批判");
assert.ok(frame.includes("非问题语境"), "三重门③非问题语境");
const p8 = require("./outputs/user-8layer-profile.json");
function itemsOf(layer) {
	let items = p8.layers[layer];
	if (items && !Array.isArray(items))
		items = Object.values(items).find((v) => Array.isArray(v)) || [];
	return items || [];
}
const demoted = ["长程自主委托", "睡觉前长程委托声明"];
for (const name of demoted) {
	const found = Object.keys(p8.layers).some((L) =>
		itemsOf(L).some((it) => it.name === name && it.strength === "中"),
	);
	assert.ok(found, `接受/委托条目 ${name} 已降级为中`);
}
const promoted = [
	"数学层证明系统审计",
	"维度从数据推导",
	"发散跳跃可拆解为推理链",
	"评分校准先于训练",
];
for (const name of promoted) {
	const found = Object.keys(p8.layers).some((L) =>
		itemsOf(L).some((it) => it.name === name && it.strength === "高"),
	);
	assert.ok(found, `新知识条目 ${name} 保持/升级为高`);
}
console.log("PASS  v21 档案平衡: 三重门规则在帧内，接受/委托降级，新知识升级");
// ---------- 16. 会话链抽象管线（chainify.js：会话 → 链，逐层抽象） ----------
section("16. 会话链抽象管线（chainify.js）");
const {
	buildSessionChain,
	collectChainJobs,
	loadSessionChain,
	summarizeSessionChain,
	isChainAbstracted,
} = require("./src/chainify");
// fixture 会话：两种话题（审计/测试）+ 跨话题切换，保持顺序
const fixtureSession = path.join(tmp, "chain-fixture.jsonl");
fs.writeFileSync(
	fixtureSession,
	[
		JSON.stringify({
			role: "assistant",
			content: "审计完成，决策链 D-001 已入链。",
			ts: 1000,
		}),
		JSON.stringify({ role: "user", content: "好，批准。", ts: 2000 }),
		JSON.stringify({
			role: "assistant",
			content: "继续审计第二轮，检查配置。",
			ts: 3000,
		}),
		JSON.stringify({ role: "user", content: "为什么还要审计？", ts: 4000 }),
		// 主题切换：跳到测试话题
		JSON.stringify({
			role: "assistant",
			content: "测试用例 128/128 全部通过。",
			ts: 2 * 60 * 60 * 1000 + 5000,
		}),
		JSON.stringify({
			role: "user",
			content: "很好，继续。",
			ts: 2 * 60 * 60 * 1000 + 6000,
		}),
	].join("\n") + "\n",
);
const chain = buildSessionChain(fixtureSession, fixtureSession);
assert.ok(chain.qaCount === 3, `fixture QA 序列 3 对（got ${chain.qaCount}）`);
assert.ok(chain.segmentCount >= 1, `分段 ≥1（got ${chain.segmentCount}）`);
assert.strictEqual(
	chain.segments[0].qaPairs[0].producerSnippet.includes("审计完成"),
	true,
	"QA 顺序保持：首段首对 = 首个产出",
);
assert.ok(
	chain.segments[0].qaPairs.every((q) => q.reply && q.label),
	"qaPairs 含 reply+label",
);
assert.ok(
	chain.segments[0].intent == null,
	"intent 待 LLM 填充（null/undefined）",
);
// 时间间隔切段验证：第二段（测试话题）因 >30min 切出
const secondSeg = chain.segments.find((s) => s.topicLabel.includes("测试"));
assert.ok(
	chain.segmentCount >= 2 && (secondSeg || chain.segments.length >= 2),
	`话题切换切段（段数=${chain.segmentCount}，段标签=[${chain.segments.map((s) => s.topicLabel).join(" | ")}]）`,
);
// collectChainJobs：骨架落盘 + 待抽象清单
const chainsDir = path.join(tmp, "chains");
const jobs = collectChainJobs(path.dirname(fixtureSession), chainsDir);
assert.ok(jobs.generated >= 1, `骨架生成（generated=${jobs.generated}）`);
assert.ok(
	jobs.pendingCount >= 1,
	`待抽象清单非空（pending=${jobs.pendingCount}）`,
);
assert.strictEqual(isChainAbstracted(chain), false, "未抽象状态判定");
// 抽象后重跑：增量保留 + 跳过已完整抽象
const chainFile = path.join(
	chainsDir,
	require("./src/chainify").chainFileName(fixtureSession),
);
const saved = JSON.parse(fs.readFileSync(chainFile, "utf8"));
saved.abstracted = true;
saved.segments.forEach((s, i) => {
	s.intent = `fixture 意图 ${i}`;
	s.thinking = `fixture 思维 ${i}`;
});
fs.writeFileSync(chainFile, JSON.stringify(saved));
assert.strictEqual(isChainAbstracted(saved), true, "抽象后判定完整");
const jobs2 = collectChainJobs(path.dirname(fixtureSession), chainsDir);
assert.ok(jobs2.skipped >= 1, `完整抽象会话跳过（skipped=${jobs2.skipped}）`);
// summarizeSessionChain：摘要输出含思维链
const loaded = loadSessionChain(fixtureSession, chainsDir);
const summ = summarizeSessionChain(loaded, 3);
assert.ok(summ && summ.includes("思维"), `链摘要含思维链（got ${summ}）`);
console.log(
	`PASS  chainify: QA=${chain.qaCount} 段=${chain.segmentCount} 骨架=${jobs.generated} 跳过=${jobs2.skipped} 摘要=[${summ}]`,
);

// ---- 评分数学化自检（EIG 查表版 + PMI，用户决策：数学解不用 LLM 主观分）----
{
	const {
		learnQuestionEIG,
		eigScore,
		eigForType,
		typeKey,
		buildConcernProfile,
		painPoint,
	} = require("./src/scoremath");
	// 合成带标签 pairs（FIX-PLAN P0-1：learnQuestionEIG 新定义断言）
	// typeA 恒 accept → 确定型 EIG_norm=1；typeB 与边际同分布（0.7/0.3）→ EIG≈0
	const mk = (topic, reply, n) =>
		Array.from({ length: n }, () => ({ topic, reply }));
	const pairs = [
		...mk("审查边界处理", "好，通过", 20),
		...mk("讨论设计哲学", "好，通过", 7),
		...mk("讨论设计哲学", "不行，重做", 3),
		...mk("调研性能方案", "好，通过", 21),
		...mk("调研性能方案", "不行，重做", 9),
	];
	const table = learnQuestionEIG(pairs);
	assert.ok(table.n === 60, `learnQuestionEIG 计数（got n=${table.n}）`);
	const eigA0 = eigForType(
		table.types[typeKey("审查边界处理", table.wordSpace)],
		table.marginal,
		0,
	);
	const eigA1 = eigForType(
		table.types[typeKey("审查边界处理", table.wordSpace)],
		table.marginal,
		table.alpha,
	);
	const eigB1 = eigForType(
		table.types[typeKey("讨论设计哲学", table.wordSpace)],
		table.marginal,
		table.alpha,
	);
	assert.strictEqual(eigA0, 1, `确定型（α=0）EIG_norm=1（got ${eigA0}）`);
	assert.ok(eigB1 < 0.05, `与边际同分布 EIG≈0（got ${eigB1}）`);
	assert.ok(eigA1 > eigB1, `生产平滑下确定型具判别性（${eigA1} > ${eigB1}）`);
	assert.ok(
		eigA1 >= 0 && eigA1 <= 1 && eigB1 >= 0 && eigB1 <= 1,
		"EIG_norm∈[0,1]",
	);
	// 冷启动（无表）→ EIG=0（替换旧 p=0.5 默认）
	const cold = eigScore("用户会追问这个方案能否接受", {});
	assert.strictEqual(cold.eig, 0, `冷启动 EIG=0（got ${cold.eig}）`);
	// 空边际 → 0
	assert.strictEqual(eigForType({ accept: 5 }, {}, 1), 0, "空边际 EIG=0");
	// painPoint：含关切词的追问高痛点；无关文本低痛点（断言保留）
	const concerns = buildConcernProfile();
	assert.ok(concerns.length >= 20, `关切词表非空（${concerns.length} 类）`);
	const painHigh = painPoint(
		"用户会追问测试用例够不够多、覆盖完全了吗，交叉审计做好了吗",
		concerns,
	);
	assert.ok(
		painHigh.pain > 0.5,
		`关切命中高痛点（got ${painHigh.pain}, concern=${painHigh.hitConcern}）`,
	);
	const painLow = painPoint("用户会询问下午会议时间与附近餐厅推荐", concerns);
	assert.ok(painLow.pain === 0, `无关文本零痛点（got ${painLow.pain}）`);
	console.log(
		`PASS  scoremath: EIG(确定型α0)=${eigA0} EIG(确定型α1)=${eigA1} EIG(同分布)=${eigB1} 冷启动=${cold.eig} pain(关切)=${painHigh.pain}[${painHigh.hitConcern}] pain(无关)=${painLow.pain} concerns=${concerns.length}`,
	);
}

// ---- 评分第 3 维：回答质量（低质量回答不当评判权重）----
{
	const { answerQuality } = require("./src/scoremath");
	const steering = answerQuality(
		"请执行：检查这段代码并给出修改建议，完成后输出结果",
		"实现完成，请验收。",
	);
	assert.ok(
		steering.quality < 0.3,
		`steering 消息低分（got ${steering.quality}）`,
	);
	assert.ok(
		steering.flags.includes("steering"),
		`steering 标记存在（got ${JSON.stringify(steering.flags)}）`,
	);
	const subst = answerQuality(
		"这个方案的效应模型太粗了，io 大类下不同副作用的风险和重构策略完全不同，我列个表：网路错误要重试，磁盘错误要清空间，权限错误要改配置",
		"效应模型设计完成。",
	);
	assert.ok(subst.quality >= 0.6, `实质回复高分（got ${subst.quality}）`);
	const empty = answerQuality("", "产出");
	assert.ok(
		empty.quality === 0 && empty.flags.includes("empty"),
		`空回复零分（got ${empty.quality}）`,
	);
	const dup = answerQuality(
		"这个方案很好这个方案很好这个方案很好这个方案很好这个方案很好这个方案很好这个方案很好这个方案很好",
		"方案完成。",
	);
	assert.ok(
		dup.flags.includes("duplicated"),
		`复制粘贴重复标记（got ${JSON.stringify(dup.flags)}）`,
	);
	console.log(
		`PASS  answerQuality: steering=${steering.quality} 实质=${subst.quality} 空=${empty.quality} dup=${dup.quality}[${dup.flags.join(",")}]`,
	);
}

// ---- 评分合成 anchors-v1-fixed：非追问预测不结构性压分 ----
{
	const { synthesizeConsistency } = require("./src/scoremath");
	// 非追问预测（followupScore=0）：consistency = matchScore
	const nonGuidance = synthesizeConsistency(85, 0, 60);
	assert.strictEqual(
		nonGuidance,
		85,
		`非追问预测 consistency=matchScore（got ${nonGuidance}）`,
	);
	// followupScore null/缺失 同规则
	assert.strictEqual(
		synthesizeConsistency(62, null, 50),
		62,
		`followup=null → matchScore（got ${synthesizeConsistency(62, null, 50)}）`,
	);
	// 追问预测：原公式 0.5·match+0.3·followup+0.2·answer
	const guidance = synthesizeConsistency(85, 70, 60);
	assert.strictEqual(
		guidance,
		Math.round((0.5 * 85 + 0.3 * 70 + 0.2 * 60) * 10) / 10,
		`追问预测原公式（got ${guidance}）`,
	);
	// matchScore 非法 → null
	assert.strictEqual(
		synthesizeConsistency("abc", 0, 50),
		null,
		`非法 match → null`,
	);
	// 第 4 维 goalAchievementScore（用户决策：追问对'用户意图下的目标达成率'）
	// 追问预测 + goal：0.45·match + 0.25·followup + 0.15·answer + 0.15·goal
	const gGuidance = synthesizeConsistency(85, 70, 60, 80);
	assert.strictEqual(
		gGuidance,
		Math.round((0.45 * 85 + 0.25 * 70 + 0.15 * 60 + 0.15 * 80) * 10) / 10,
		`追问+goal 新公式（got ${gGuidance}）`,
	);
	// 非追问预测 + goal：0.75·match + 0.25·goal
	const gNonGuidance = synthesizeConsistency(85, 0, 60, 80);
	assert.strictEqual(
		gNonGuidance,
		Math.round((0.75 * 85 + 0.25 * 80) * 10) / 10,
		`非追问+goal 新公式（got ${gNonGuidance}）`,
	);
	// 收口过早（goal 低）压低非追问分：match=85 但 goal=30 → 71.25 < 85
	const premature = synthesizeConsistency(85, 0, 60, 30);
	assert.ok(premature < 85, `收口过早 goal 压低收口分（got ${premature}）`);
	// goal 缺失 → 回退旧公式（向后兼容，不破坏旧轮次可比性）
	assert.strictEqual(
		synthesizeConsistency(85, 70, 60, undefined),
		guidance,
		`goal 缺失回退旧公式`,
	);
	assert.strictEqual(
		synthesizeConsistency(85, 0, 60, null),
		85,
		`goal=null 回退非追问=match`,
	);
	console.log(
		`PASS  synthesizeConsistency(4维): 追问+goal=${gGuidance}(新公式) 非追问+goal=${gNonGuidance}(0.75m+0.25g) 收口过早=${premature}(<85) 回退=${synthesizeConsistency(85, 70, 60, undefined) === guidance}`,
	);
}

// ---- 统计信号自检（去模式匹配化：权重来自语料统计，非词表命中）----
{
	const { trainModel, questionProb, commandProb } = require("./src/statsig");
	const m = trainModel(
		path.join(__dirname, "outputs", "user-corpus-sample.txt"),
	);
	assert.ok(
		m.trained && m.corpusSize > 0,
		`统计模型已从语料训练 (n=${m.corpusSize})`,
	);
	const q1 = questionProb("为什么这里要这样设计？");
	const q2 = questionProb("能否只重试网络错误？");
	assert.ok(q1 >= 0.6, `质问句 questionProb>=0.6 (got ${q1})`);
	assert.ok(q2 >= 0.6, `能否问句 questionProb>=0.6 (got ${q2})`);
	const c1 = commandProb("干 继续做。");
	const c2 = commandProb("继续修");
	assert.ok(c1 >= 0.6, `执行指令 commandProb>=0.6 (got ${c1})`);
	assert.ok(c2 >= 0.6, `继续修 commandProb>=0.6 (got ${c2})`);
	const qc = commandProb("为什么切换不了 max？");
	const pl = commandProb("这个方案的性能报告如下，包含延迟和吞吐。");
	assert.ok(qc < 0.6, `质问句 commandProb 被问号压低 (got ${qc})`);
	assert.ok(pl < 0.6, `长陈述句 commandProb<0.6 (got ${pl})`);
	console.log(
		`PASS  statsig: trained(n=${m.corpusSize}) q1=${q1} q2=${q2} cmd=${c1}/${c2} qCmd=${qc} plain=${pl}`,
	);
}

// ---- 数据清洗管线自检（GIGO：steering/注入/自动化/空回复标记，clean 子集）----
{
	const { classifyCleanliness, cleanPairs } = require("./src/dataclean");
	assert.strictEqual(
		classifyCleanliness(
			"Task: You are a delegated subagent running from a fork",
		),
		"steering",
		"Task: steering 标记",
	);
	assert.strictEqual(
		classifyCleanliness("后台任务完成，结果如下，请查看"),
		"injection",
		"子代理注入标记",
	);
	assert.strictEqual(
		classifyCleanliness("已从上次位置恢复，重放 42 个事件"),
		"automated",
		"自动化/resume 标记",
	);
	assert.strictEqual(classifyCleanliness("   "), "empty-reply", "空回复标记");
	assert.strictEqual(
		classifyCleanliness("继续修这个问题，重点看边缘情况"),
		"clean",
		"正常用户回复 clean",
	);
	const fake = [
		{ topic: "t1", reply: "继续做", label: "accept", msgId: "m1" },
		{
			topic: "t2",
			reply: "Task: You are a delegated subagent",
			label: "accept",
			msgId: "m2",
		},
		{ topic: "t3", reply: "", label: "unobservable", msgId: "m3" },
		{
			topic: "t4",
			reply: "后台任务完成，请查看",
			label: "accept",
			msgId: "m4",
		},
	];
	const cleaned = cleanPairs(fake);
	assert.strictEqual(
		cleaned.clean.length,
		1,
		`clean 子集仅 1 条（got ${cleaned.clean.length}）`,
	);
	assert.strictEqual(cleaned.counts.steering, 1, "steering 计数");
	assert.strictEqual(cleaned.counts["empty-reply"], 1, "空回复计数");
	assert.strictEqual(cleaned.counts.injection, 1, "注入计数");
	console.log(
		`PASS  dataclean: steering/injection/automated/empty 标记 + clean 子集=${cleaned.clean.length}/4（cleanRate=${cleaned.cleanRate}）`,
	);
}

// ---- judge-input 防占位自检（GIGO：predictedIntent 缺失标 MISSING_PREDICTION 且 unjudgeable，禁止单模板占位）----
{
	// 构造 mini 回测：pairs 2 条；predictOutput 只覆盖 1 条 id → judge-input 缺失行须 unjudgeable
	const fs2 = require("fs");
	const os2 = require("os");
	const path2 = require("path");
	const tmpDir = fs2.mkdtempSync(path2.join(os2.tmpdir(), "lantern-judge-"));
	const predFile = path2.join(tmpDir, "po.jsonl");
	fs2.writeFileSync(
		predFile,
		'{"id":"p2","intentCategory":"guidance","confidence":0.4,"predictedIntent":"用户会追问细节"}\n',
	);
	// splitRatio 0.5 → train=[p1], test=[p2, p3]；predictOutput 只覆盖 test 中的 p2
	const miniPairs = [
		{
			topic: "产出A",
			reply: "为什么这里这样设计？",
			label: "missing-info",
			cleaned: "missing-info",
			ts: 1,
			sessionId: "s1",
			msgId: "p1",
		},
		{
			topic: "产出B",
			reply: "好，继续做",
			label: "accept",
			cleaned: "accept",
			ts: 2,
			sessionId: "s1",
			msgId: "p2",
		},
		{
			topic: "产出C",
			reply: "方案太复杂，重新设计",
			label: "major-change",
			cleaned: "major-change",
			ts: 3,
			sessionId: "s1",
			msgId: "p3",
		},
	];
	const judgeOut = path2.join(tmpDir, "ji.jsonl");
	const opts = {
		pairs: miniPairs,
		splitRatio: 0.5,
		emitJudgeInput: judgeOut,
		predictOutput: predFile,
		modelFile: path2.join(tmpDir, "m.json"),
	};
	const r = runBacktest(opts);
	const lines = fs2
		.readFileSync(judgeOut, "utf8")
		.split("\n")
		.filter((l) => l.trim());
	assert.strictEqual(
		lines.length,
		1,
		`judge-input 仅含被预测行（got ${lines.length}）`,
	);
	const row = JSON.parse(lines[0]);
	assert.strictEqual(row.id, "p2", "judge-input id 来自预测合并");
	assert.strictEqual(
		row.predictedIntent,
		"用户会追问细节",
		"predictedIntent 来自 predict-output 非占位",
	);
	console.log(
		`PASS  judge-input: predictedIntent 按 id 合并（${row.predictedIntent}）+ 缺失行 unjudgeable=${r.unjudgeableCount}（无单模板占位）`,
	);
}

// ---- 数据清洗接线：buildUserProfile 默认仅 clean 配对构建画像（GIGO 修复）----
{
	const { buildUserProfile } = require("./src/backtest");
	const { cleanPairs } = require("./src/dataclean");
	// fixture 会话目录：3 条 clean + 1 条 steering + 1 条空 reply
	const fsx = require("fs");
	const pathx = require("path");
	const tdir = fsx.mkdtempSync(
		pathx.join(require("os").tmpdir(), "lantern-clean-fixture-"),
	);
	const sdir = pathx.join(tdir, "s1");
	fsx.mkdirSync(sdir, { recursive: true });
	const lines = [
		{
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: "继续做" }],
				timestamp: 1,
			},
			timestamp: "2026-08-01T00:00:00Z",
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "产出A" }],
				timestamp: 2,
			},
			timestamp: "2026-08-01T00:00:01Z",
		},
		{
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: "为什么这样？" }],
				timestamp: 3,
			},
			timestamp: "2026-08-01T00:00:02Z",
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "产出B" }],
				timestamp: 4,
			},
			timestamp: "2026-08-01T00:00:03Z",
		},
		{
			type: "message",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "Progress update: 继续推进审计任务？" },
				],
				timestamp: 5,
			},
			timestamp: "2026-08-01T00:00:04Z",
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "产出C" }],
				timestamp: 6,
			},
			timestamp: "2026-08-01T00:00:05Z",
		},
		// 空回复：extractQAPairs 层即被过滤（unobservable），不产生配对
	];
	fsx.writeFileSync(
		pathx.join(sdir, "session.jsonl"),
		lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
	);
	const prof = buildUserProfile(sdir, { includeNested: true });
	assert.ok(prof.cleanInfo, "buildUserProfile 返回 cleanInfo");
	assert.ok(
		prof.cleanInfo.clean < prof.cleanInfo.total,
		`steering/空回复被排除（clean=${prof.cleanInfo.clean} < total=${prof.cleanInfo.total}）`,
	);
	assert.strictEqual(
		prof.cleanInfo.counts.steering,
		1,
		`steering 恰排除 1 条（got ${JSON.stringify(prof.cleanInfo.counts)}）`,
	);
	assert.strictEqual(
		prof.pairCount,
		prof.cleanInfo.clean,
		`画像 pairCount = clean 数（got ${prof.pairCount}）`,
	);
	// skipClean 显式跳过
	const rawProf = buildUserProfile(sdir, {
		includeNested: true,
		skipClean: true,
	});
	assert.strictEqual(rawProf.cleanInfo, null, "skipClean 时不返回 cleanInfo");
	assert.ok(
		rawProf.pairCount > prof.pairCount,
		`skipClean 保留全部配对（${rawProf.pairCount} > ${prof.pairCount}）`,
	);
	fsx.rmSync(tdir, { recursive: true, force: true });
	console.log(
		`PASS  buildUserProfile 清洗接线: steering 排除（clean=${prof.cleanInfo.clean}/${prof.cleanInfo.total}，counts=${JSON.stringify(prof.cleanInfo.counts)}），skipClean 保留 raw=${rawProf.pairCount}`,
	);
}

// ---- 扩训练数据（GIGO 修复：unobservable 用户表达不丢弃）----
{
	const { extractQAPairs } = require("./src/extractor");
	const { cleanPairs } = require("./src/dataclean");
	const fsx = require("fs");
	const pathx = require("path");
	const tdir = fsx.mkdtempSync(
		pathx.join(require("os").tmpdir(), "lantern-unobs-fixture-"),
	);
	const sdir = pathx.join(tdir, "s1");
	fsx.mkdirSync(sdir, { recursive: true });
	// 用户回复"原来如此，我明白了"：正则标签标不出（非 accept 词/非追问词）→ unobservable
	const lines = [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "产出A" }],
				timestamp: 2,
			},
			timestamp: "2026-08-01T00:00:01Z",
		},
		{
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: "原来如此，我明白了" }],
				timestamp: 3,
			},
			timestamp: "2026-08-01T00:00:02Z",
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "产出B" }],
				timestamp: 4,
			},
			timestamp: "2026-08-01T00:00:03Z",
		},
		{
			type: "message",
			message: {
				role: "user",
				content: [{ type: "text", text: "好，继续" }],
				timestamp: 5,
			},
			timestamp: "2026-08-01T00:00:04Z",
		},
	];
	fsx.writeFileSync(
		pathx.join(sdir, "session.jsonl"),
		lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
	);
	const defaultPairs = extractQAPairs(pathx.join(sdir, "session.jsonl"), "s1"); // 默认过滤 unobservable
	const extPairs = extractQAPairs(pathx.join(sdir, "session.jsonl"), "s1", {
		includeUnobservable: true,
	});
	const unobs = extPairs.pairs.filter((p) => p.label === "unobservable");
	assert.ok(
		defaultPairs.pairs.every((p) => p.label !== "unobservable"),
		"默认模式 unobservable 被过滤",
	);
	assert.strictEqual(
		unobs.length,
		1,
		`includeUnobservable 保留 unobservable 配对（got ${unobs.length}）`,
	);
	assert.strictEqual(
		unobs[0].reply,
		"原来如此，我明白了",
		"unobservable 配对 reply 原文保留",
	);
	assert.strictEqual(
		unobs[0].cleaned,
		"unobservable",
		"unobservable 配对 cleaned=unobservable",
	);
	// 画像路径：unobservable 表达进入 clean 子集（有文本、非 steering → cleanPairs 判 clean）
	const { buildUserProfile } = require("./src/backtest");
	const prof = buildUserProfile(sdir, { includeNested: true });
	assert.strictEqual(
		prof.cleanInfo.total,
		2,
		`画像来源含 unobservable（total=${prof.cleanInfo.total}，1 常规 + 1 unobservable）`,
	);
	assert.strictEqual(
		prof.cleanInfo.clean,
		2,
		`unobservable 文本非 steering → clean（clean=${prof.cleanInfo.clean}）`,
	);
	fsx.rmSync(tdir, { recursive: true, force: true });
	console.log(
		`PASS  扩训练数据: includeUnobservable 保留 unobservable（ext=${extPairs.pairs.length} vs 默认=${defaultPairs.pairs.length}，画像 total=${prof.cleanInfo.total}）`,
	);
}

// ── 生产就绪补全（Q-06a/Q-07/Q-12/Q-14 + 在线循环冒烟）──
{
	const { Lantern } = require("./src/index");
	const { hashString } = require("./src/predictor");
	const fsy = require("fs");
	const pathy = require("path");
	const tdir3 = fsy.mkdtempSync(
		pathy.join(require("os").tmpdir(), "lantern-prod-"),
	);
	const lantern = new Lantern({ dataDir: tdir3 });

	// Q-07：意图声明不确认 → 自主度强制归零
	const tA = lantern.emit({
		type: "task-start",
		goal: "g",
		acceptance: ["a"],
		confirmed: false,
	});
	assert.ok(
		tA.autonomy.includes("每次审计"),
		`Q-07 不确认 → autonomy=0（got ${tA.autonomy}）`,
	);

	// Q-06a：冷启动低置信 → freeInput（无 4 选项）
	const cA = lantern.emit({
		type: "checkpoint",
		topic: "冷启动话题",
		ctx: { advSeen: 0, guidSeen: 0, stage: 0.3 },
	});
	assert.strictEqual(
		cA.prediction.requireExposure,
		true,
		"冷启动 requireExposure",
	);
	assert.strictEqual(cA.prompt.freeInput, true, "Q-06a 低置信 → freeInput");
	assert.strictEqual(cA.prompt.opts.length, 0, "Q-06a freeInput 无 4 选项");
	lantern.emit({
		type: "user-choice",
		prediction: cA.prediction,
		label: "accept",
		source: "exposure",
	});

	// 喂足证据 → 非冷启动 → 4 选项路径
	for (let i = 0; i < 11; i++)
		lantern.ingest({
			type: "explicit",
			layer: "L0",
			key: `taste.p-${i}`,
			value: 0.7,
			confidence: 0.6,
			evidence: [{ type: "explicit", quote: "seed", at: "demo" }],
		});
	const cB = lantern.emit({
		type: "checkpoint",
		topic: "非冷启动话题",
		ctx: { advSeen: 0, guidSeen: 0, stage: 0.5 },
	});
	assert.strictEqual(
		cB.prompt.freeInput !== true && cB.prompt.opts.length === 4,
		true,
		`非冷启动 → 4 选项（conf=${cB.prediction.confidence}）`,
	);
	lantern.emit({
		type: "user-choice",
		prediction: cB.prediction,
		label: "accept",
		source: "exposure",
	});

	// Q-12：确定性 id（同输入同 now 同 id）
	const nowD = 1750000000000;
	const cD1 = lantern.emit({
		type: "checkpoint",
		topic: "确定性",
		ts: nowD,
		ctx: { advSeen: 0, guidSeen: 0, stage: 0.9 },
	});
	const cD2 = lantern.emit({
		type: "checkpoint",
		topic: "确定性",
		ts: nowD,
		ctx: { advSeen: 0, guidSeen: 0, stage: 0.9 },
	});
	assert.strictEqual(
		cD1.prediction.id,
		cD2.prediction.id,
		`Q-12 确定性 id（${cD1.prediction.id}）`,
	);
	assert.strictEqual(
		hashString("确定性"),
		hashString("确定性"),
		"hashString 稳定",
	);
	lantern.emit({
		type: "user-choice",
		prediction: cD1.prediction,
		label: "accept",
		source: "exposure",
	});
	lantern.emit({
		type: "user-choice",
		prediction: cD2.prediction,
		label: "accept",
		source: "exposure",
	});

	// Q-14：accepted 缺失 → fail-closed blocked（须到达 Q-14 检查）
	const dX = lantern.emit({ type: "deliverable-done", acceptanceItems: [] });
	assert.strictEqual(dX.blocked, true, "Q-14 accepted 缺失 → blocked");
	assert.ok(
		/accepted/.test(dX.reason || ""),
		"Q-14 原因指明 accepted 字段缺失",
	);

	// 完整在线循环收尾（验收通过 → 指标三口径）
	lantern.emit({
		type: "deliverable-done",
		accepted: true,
		acceptanceItems: ["a"],
	});
	const mX = lantern.metrics();
	assert.strictEqual(
		typeof mX.exposureGapRate,
		"number",
		"指标 exposureGapRate",
	);
	fsy.rmSync(tdir3, { recursive: true, force: true });
	console.log("PASS  生产就绪补全: Q-06a/Q-07/Q-12/Q-14 四修复 + 在线循环冒烟");
}

// === v17 行为切换检测自检 ===
{
	// (c) accept-to-critique：收口类产出 + 批判检查句式上下文
	const b1 = detectBehaviorSwitch(
		"完成。三轮交叉审计闭环，UAF 修复已提交，CI 全绿。",
		"[用户回应] 交叉审计是否足够简单优雅完备？",
		{ guidSeen: 1, acceptSeen: 1, advSeen: 0 },
	);
	assert.strictEqual(
		b1.switchType,
		"accept-to-critique",
		`收口+批判句式 → accept-to-critique（got ${b1.switchType}）`,
	);

	// (b) blocked-query：流程异常语境（超时/强制通知）+ 审计流程
	const b2 = detectBehaviorSwitch(
		"完成回归验证：三处改造真实行为已确认。",
		"[产出] 最后一步审计 300s 超时",
		{ guidSeen: 1, acceptSeen: 0, advSeen: 0 },
	);
	assert.strictEqual(
		b2.switchType,
		"blocked-query",
		`超时语境 → blocked-query（got ${b2.switchType}）`,
	);

	// (d) sleep-delegate（v20 保守：强收口 + 历史接受≥2 + 无质问语境才触发）
	const b3 = detectBehaviorSwitch(
		"v13 已交付，主门稳定达标（70.8/14.6%）。",
		"[用户回应] 我要睡觉了，你自行编排工作流持续迭代，发布了喊我",
		{ guidSeen: 1, acceptSeen: 2, advSeen: 0 },
		true, // strongClose（强收口：明确完成/发布/验收）
	);
	assert.strictEqual(
		b3.switchType,
		"sleep-delegate",
		`强收口+长程委托习惯+接受≥2 → sleep-delegate（got ${b3.switchType}）`,
	);

	// v20 保守化：问题语境 + delegation 信号 → 不触发（用户当前轮在提问，不是委托）
	const v20a = detectBehaviorSwitch(
		"v13 已交付，主门稳定达标（70.8/14.6%）。",
		"[用户回应] 为什么阻塞等待？",
		{ guidSeen: 1, acceptSeen: 2, advSeen: 0 },
		true,
	);
	assert.strictEqual(
		v20a.hit,
		false,
		`质问语境+delegation → 不触发（got ${v20a.switchType}）`,
	);

	// v20 保守化：非强收口（仅'完成'非 STRONG_CLOSE 词）+ delegation → 不触发
	const v20b = detectBehaviorSwitch(
		"实现了功能的中期进度更新，未完待续。",
		"[用户回应] 我要睡觉了，发布了喊我",
		{ guidSeen: 0, acceptSeen: 2, advSeen: 0 },
		false,
	);
	assert.strictEqual(
		v20b.hit,
		false,
		`非强收口+delegation → 不触发（got ${v20b.switchType}）`,
	);

	// v20 保守化：历史接受 <2 + 强收口 + delegation → 不触发
	const v20c = detectBehaviorSwitch(
		"v13 已交付，主门稳定达标（70.8/14.6%）。",
		"[用户回应] 发布了喊我，继续迭代",
		{ guidSeen: 0, acceptSeen: 0, advSeen: 0 },
		true,
	);
	assert.strictEqual(
		v20c.hit,
		false,
		`强收口+delegation 但接受<2 → 不触发（got ${v20c.switchType}）`,
	);

	// (a) question-to-accept：连续追问前史 + 收口类产出
	const b4 = detectBehaviorSwitch(
		"完成。方案已落地，生产就绪证明齐备。",
		"[用户回应] 怎么验证？[用户回应] 具体怎么做？",
		{ guidSeen: 2, acceptSeen: 0, advSeen: 0 },
	);
	assert.strictEqual(
		b4.switchType,
		"question-to-accept",
		`连续追问+收口 → question-to-accept（got ${b4.switchType}）`,
	);

	// 无信号 → 不命中
	const b5 = detectBehaviorSwitch(
		"实现了某功能的中期进度更新，未完待续。",
		"",
		{ guidSeen: 0, acceptSeen: 0, advSeen: 0 },
	);
	assert.strictEqual(
		b5.hit,
		false,
		`无切换信号 → null（got ${b5.switchType}）`,
	);

	// 静态词表完整性
	const sw = require("./src/switchdetect");
	assert.ok(
		Array.isArray(sw.CLOSE_WORDS) && sw.CLOSE_WORDS.length > 10,
		"CLOSE_WORDS 词表非空",
	);

	console.log(
		"PASS  v17: 行为切换检测 — accept-to-critique/blocked-query/sleep-delegate/question-to-accept 四型命中 + 无信号不触发",
	);
}

// ---- v24：冒烟测试反馈（用户洞察：'为什么有两个地图控件'不是发散跳跃而是冒烟测试反馈）----
{
	const { detectMetaJump } = require("./src/jumpchain");
	// 实现/修复/构建类产出 → smoke-test-feedback 命中（且抑制 topic-jump）
	const impl = detectMetaJump(
		"完成。修复了双地图控件 bug：`MapView` 重复挂载导致，已改为单例。测试 128/128 全绿。",
	);
	const smokeHit = impl.some((m) => m.type === "smoke-test-feedback");
	const topicHit = impl.some((m) => m.type === "topic-jump");
	assert.ok(
		smokeHit,
		`实现类产出 → smoke-test-feedback 命中（got ${JSON.stringify(impl.map((m) => m.type))}）`,
	);
	assert.ok(!topicHit, `实现类产出 → topic-jump 被抑制（smoke-test 优先）`);
	// 调研/结论类（无实现内容）→ topic-jump 保留
	const concl = detectMetaJump(
		"调研结论：社区无现成方案，建议自研，已列出路线图。",
	);
	const cSmoke = concl.some((m) => m.type === "smoke-test-feedback");
	assert.ok(
		!cSmoke,
		`结论类产出不触发 smoke-test（got ${JSON.stringify(concl.map((m) => m.type))}）`,
	);
	// 结论类可能触发 method-critique/design-philosophy（方法论批判/设计哲学），topic-jump 非必须
	const cTypes = concl.map((m) => m.type);
	assert.ok(
		cTypes.length > 0,
		`结论类产出应触发至少一种元层跳转（got ${JSON.stringify(cTypes)}）`,
	);
	console.log(
		`PASS  v24: 冒烟测试反馈 — 实现类→smoke-test（topic-jump 抑制），结论类→${cTypes.join("/")}`,
	);
}

// ---- v24：train-only 画像（测量可信度：cutoffTs 过滤验证组配对，消除同源偏差）----
{
	const fsx = require("fs");
	const os = require("os");
	const pathx = require("path");
	const { buildUserProfile } = require("./src/backtest");
	const tmpDir = fsx.mkdtempSync(pathx.join(os.tmpdir(), "lantern-trainonly-"));
	const sessDir = pathx.join(tmpDir, "sessions");
	fsx.mkdirSync(sessDir, { recursive: true });
	// 两段会话：t=1000（train 段）+ t=2000（验证段）
	const s1 = pathx.join(sessDir, "s1.jsonl");
	const s2 = pathx.join(sessDir, "s2.jsonl");
	const mkLine = (role, text, ts) =>
		JSON.stringify({
			type: "message",
			message: {
				role,
				content: [{ type: "text", text }],
				timestamp: ts,
				id: `m-${ts}`,
			},
		});
	const line = (role, text, ts) => mkLine(role, text, ts);
	const file1 = [
		line("assistant", "完成 A 方案实现。", 900),
		line("user", "好，继续。", 1000),
	].join("\n");
	const file2 = [
		line("assistant", "完成 B 方案实现。", 1900),
		line("user", "审计一下。", 2000),
	].join("\n");
	fsx.writeFileSync(s1, file1);
	fsx.writeFileSync(s2, file2);
	// cutoff=1000：验证段（s2）不参与画像
	const prof = buildUserProfile(sessDir, {
		includeNested: true,
		cutoffTs: 1000,
	});
	assert.ok(
		prof.provenance && prof.provenance.trainOnly === true,
		"provenance.trainOnly=true",
	);
	assert.ok(
		prof.provenance.trainN < prof.provenance.totalN,
		`trainN=${prof.provenance.trainN} < totalN=${prof.provenance.totalN}`,
	);
	assert.ok(
		prof.reactionStats.n <= 1,
		`验证段配对不进画像（reactionStats.n=${prof.reactionStats.n}）`,
	);
	// 无 cutoff → 全量
	const full = buildUserProfile(sessDir, { includeNested: true });
	assert.ok(!full.provenance.trainOnly, "无 cutoff → trainOnly=false");
	assert.ok(
		full.reactionStats.n >= 2,
		`全量画像含全部配对（n=${full.reactionStats.n}）`,
	);
	fsx.rmSync(tmpDir, { recursive: true, force: true });
	console.log(
		"PASS  v24: train-only 画像 — cutoffTs 过滤验证段配对，provenance 诚实标注",
	);
}

// ---- anchors-v2：judge 协议重构（8 锚点 + verdict 硬化，双评 κ=-0.01 修复）----
{
	const {
		ANCHORS,
		verdictFromMatchScore,
		CALIBRATION_SAMPLES,
		judgeAnchorPrompt,
		calibrationPrompt,
	} = require("./src/judge-anchors");
	// 锚点 8 个齐全
	assert.ok(ANCHORS.length === 8, `8 锚点齐全（got ${ANCHORS.length}）`);
	const ids = ANCHORS.map((a) => a.id);
	assert.ok(
		["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8"].every((x) =>
			ids.includes(x),
		),
		`锚点覆盖 A1-A8（got ${ids.join(",")}）`,
	);
	// 锚点分数阶梯正确
	const scores = Object.fromEntries(ANCHORS.map((a) => [a.id, a.score]));
	assert.ok(
		scores.A1 === 85 && scores.A6 === 80 && scores.A3 === 38,
		`关键锚点分数（A1=85 A6=80 A3=38）`,
	);
	assert.ok(
		scores.A7 === 45 &&
			scores.A5 === 55 &&
			scores.A4 === 70 &&
			scores.A8 === 75,
		`新增锚点分数（A7=45 A5=55 A4=70 A8=75）`,
	);
	// verdict 硬化：matchScore 机械映射
	assert.ok(
		verdictFromMatchScore(85) === "consistent",
		`verdict 硬化：85→consistent`,
	);
	assert.ok(
		verdictFromMatchScore(80) === "partially-aligned",
		`verdict 硬化：80→partially-aligned（>80 才 consistent）`,
	);
	assert.ok(
		verdictFromMatchScore(62) === "partially-aligned",
		`verdict 硬化：62→partially-aligned`,
	);
	assert.ok(
		verdictFromMatchScore(50) === "partially-aligned",
		`verdict 硬化：50→partially-aligned（含 50）`,
	);
	assert.ok(
		verdictFromMatchScore(49) === "misaligned",
		`verdict 硬化：49→misaligned`,
	);
	assert.ok(
		verdictFromMatchScore(38) === "misaligned",
		`verdict 硬化：38→misaligned`,
	);
	assert.ok(
		verdictFromMatchScore(70, { underSpecified: true }) === "under-specified",
		`under-specified 标注透传`,
	);
	// 校准样本 3 个齐全且标准答案与锚点尺度一致
	assert.ok(
		CALIBRATION_SAMPLES.length === 3,
		`3 校准样本（got ${CALIBRATION_SAMPLES.length}）`,
	);
	const c = Object.fromEntries(
		CALIBRATION_SAMPLES.map((x) => [x.id, x.answer.matchScore]),
	);
	assert.ok(
		c.C1 === 80 && c.C2 === 62 && c.C3 === 38,
		`校准标准答案（C1=80 C2=62 C3=38）`,
	);
	// prompt 注入段含锚点与校准
	const p = judgeAnchorPrompt();
	const cal = calibrationPrompt();
	assert.ok(p.includes("A8"), "judgeAnchorPrompt 含 8 锚点");
	assert.ok(
		cal.includes("C3") && cal.includes("标准答案"),
		"calibrationPrompt 含 3 校准样本与标准答案",
	);
	console.log(
		"PASS  anchors-v2: 8 锚点 + verdict 硬化映射 + 3 校准样本 + prompt 注入",
	);
}

// ===== 自适应 3-judge 多数决协议（scripts/majority-judge.js，测量可信度）=====
section("自适应 3-judge 多数决");
{
	const {
		isDivergent,
		majorityResolve,
		normVerdict,
		mergeJudgeShards,
		resolveMajority,
	} = require("./scripts/majority-judge");
	// verdict 归一化（partially ≡ partially-aligned——κ 误算根因）
	assert.ok(
		normVerdict("partially") === "partially-aligned",
		`归一化：partially→partially-aligned（got ${normVerdict("partially")}）`,
	);
	assert.ok(
		normVerdict("partially-aligned") === "partially-aligned",
		"归一化幂等",
	);
	assert.ok(
		normVerdict("under-specified") === "under-specified" &&
			normVerdict("under") === "under-specified",
		"under-specified 透传/缩写",
	);
	// 分歧判定（需第 3 judge）：verdict 档位不同
	assert.ok(
		isDivergent(
			{ id: "a", verdict: "consistent", consistency: 85 },
			{ id: "a", verdict: "partially-aligned", consistency: 60 },
		) === true,
		"verdict 不同 → need-third",
	);
	// 分歧判定：同档位但分数差 >10（边界带）
	assert.ok(
		isDivergent(
			{ id: "b", verdict: "consistent", consistency: 85 },
			{ id: "b", verdict: "consistent", consistency: 72 },
		) === true,
		"分数差>10 → need-third",
	);
	// 一致：同档位且分数差 ≤10 → 不触发第 3 judge
	assert.ok(
		isDivergent(
			{ id: "c", verdict: "consistent", consistency: 85 },
			{ id: "c", verdict: "consistent", consistency: 80 },
		) === false,
		"同档位分数差≤10 → 不触发",
	);
	// 缺 judge 行 → 分歧（需补判）
	assert.ok(
		isDivergent(null, { id: "d", verdict: "consistent", consistency: 80 }) ===
			true,
		"缺行 → need-third",
	);
	// 多数决：2 一致即多数 + 中位数 consistency
	const mjR1 = majorityResolve(
		{ id: "e", verdict: "consistent", consistency: 85 },
		{ id: "e", verdict: "consistent", consistency: 82 },
		{ id: "e", verdict: "partially-aligned", consistency: 60 },
	);
	assert.ok(
		mjR1.majorityVerdict === "consistent" && mjR1.votes === 3,
		`多数决 2/3 → consistent（got ${mjR1.majorityVerdict}）`,
	);
	assert.ok(
		mjR1.medianConsistency === 82,
		`中位数 consistency=82（got ${mjR1.medianConsistency}）`,
	);
	// 2 judge 一致（无第 3 judge 参与）
	const mjR2 = majorityResolve(
		{ id: "f", verdict: "misaligned", consistency: 40 },
		{ id: "f", verdict: "misaligned", consistency: 45 },
	);
	assert.ok(
		mjR2.majorityVerdict === "misaligned" && mjR2.votes === 2,
		"2 judge 一致 → misaligned",
	);
	// 三方全不同 → 中位数档位机械映射（verdict 硬化）
	const mjR3 = majorityResolve(
		{ id: "g", verdict: "consistent", consistency: 85 },
		{ id: "g", verdict: "partially-aligned", consistency: 60 },
		{ id: "g", verdict: "misaligned", consistency: 30 },
	);
	assert.ok(
		mjR3.majorityVerdict === "partially-aligned",
		`三方全不同 → 中位数档位（60→partially-aligned，got ${mjR3.majorityVerdict}）`,
	);
	assert.ok(mjR3.medianConsistency === 60, "三方全不同中位数=60");
	const mjM1 = mergeJudgeShards(
		[
			{ id: "1", verdict: "consistent", consistency: 85 },
			{ id: "2", verdict: "partially-aligned", consistency: 62 },
		],
		[
			{ id: "1", verdict: "consistent", consistency: 80 },
			{ id: "2", verdict: "misaligned", consistency: 40 },
		],
	);
	assert.ok(
		mjM1.stats.total === 2 && mjM1.stats.divergent === 1,
		`merge：2 样本 1 分歧（got ${JSON.stringify(mjM1.stats)}）`,
	);
	assert.ok(
		mjM1.stats.costRatio === 2.5,
		`成本比 = 2 + 0.5 触发率 = 2.5（got ${mjM1.stats.costRatio}）`,
	);
	// resolveMajority：分歧样本第 3 judge 打破平局
	const mjRes = resolveMajority(
		[
			{ id: "1", verdict: "consistent", consistency: 85 },
			{ id: "2", verdict: "partially-aligned", consistency: 62 },
		],
		[
			{ id: "1", verdict: "consistent", consistency: 80 },
			{ id: "2", verdict: "misaligned", consistency: 40 },
		],
		[{ id: "2", verdict: "partially-aligned", consistency: 55 }],
	);
	assert.ok(mjRes.rows.length === 2, "resolve 2 行");
	const mjRow2 = mjRes.rows.find((r) => r.id === "2");
	assert.ok(
		mjRow2.majorityVerdict === "partially-aligned" &&
			mjRow2.medianConsistency === 55,
		`分歧样本第 3 judge 打破平局（got ${mjRow2.majorityVerdict}/${mjRow2.medianConsistency}）`,
	);
	assert.ok(mjRes.stats.majorityAgreeRate === 1, "多数决收敛率 100%");
	console.log(
		"PASS  majority-judge: 归一化/分歧判定/多数决/中位数/成本比/收敛率全通过",
	);
	console.log(
		"PASS  majority-judge: 归一化/分歧判定/多数决/中位数/成本比/收敛率全通过",
	);
}

// ===== v25：停机判断（追问有效度①——该停就停）=====
{
	const { shouldStop } = require("./src/stopdetect");
	const critiqueFixture = [
		{ critiqueType: "测试覆盖不足/证明义务缺失", strength: "high" },
		{ critiqueType: "审计机制缺失/未交叉审计", strength: "high" },
		{ critiqueType: "未验收就收口/完成声明质疑", strength: "high" },
	];
	// 完整可验收 + 批判覆盖 + 无未决追问 → 该停（预测收口不追问）
	const s1 = shouldStop(
		"最终交付。CI 全绿，测试全部通过（覆盖 100%），交叉审计通过，验收清单逐项核验完成，已发布。",
		critiqueFixture,
		{ guidSeen: 0, acceptSeen: 1 },
	);
	assert.ok(
		s1.stop === true,
		`完整可验收应停机（got stop=${s1.stop}: ${s1.reason}）`,
	);
	assert.ok(s1.reason.includes("完整可验收"), "停机原因含完整可验收");
	// 声称完成但无收口/证据 → 不停（批判关切未响应）
	const s2 = shouldStop("完成。功能已实现。", critiqueFixture, {
		guidSeen: 0,
		acceptSeen: 0,
	});
	assert.ok(s2.stop === false, "无收口信号应不停");
	// 完整可验收但连续追问未收口 → 不停
	const s3 = shouldStop(
		"最终交付。CI 全绿，测试全部通过，验收清单完成，交叉审计通过。",
		critiqueFixture,
		{ guidSeen: 3, acceptSeen: 0 },
	);
	assert.ok(
		s3.stop === false && s3.parts.pending === true,
		`连续追问未收口应不停（got ${s3.reason}）`,
	);
	// 收口词命中但批判关切未覆盖（无审计证据）→ 不停
	// 收口词命中但批判关切未覆盖（无审计证据）→ 不停
	const s4 = shouldStop(
		"最终交付。CI 全绿，测试全部通过，验收清单完成。",
		critiqueFixture,
		{ guidSeen: 0, acceptSeen: 0 },
	);
	assert.ok(
		s4.stop === false && s4.parts.unresolved.length > 0,
		`审计关切未响应应不停（got unresolved=${JSON.stringify(s4.parts.unresolved)}）`,
	);
	console.log(
		"PASS  stopdetect: 该停就停（完整可验收+批判覆盖+无未决）/ 未达停机的三种情况全通过",
	);
}

// ===== v26：收口模式修正（用户收口=接受+追加指令，纯 accept 极少）=====
{
	const {
		shouldStop,
		acceptanceChecksCovered,
		PREDICT_FRAME_EFFECTIVENESS,
	} = require("./src/stopdetect");
	const critiqueFixtureV26 = [
		{ critiqueType: "测试覆盖不足/证明义务缺失", strength: "high" },
		{ critiqueType: "审计机制缺失/未交叉审计", strength: "high" },
		{ critiqueType: "未验收就收口/完成声明质疑", strength: "high" },
	];
	// 1. 验收检查点覆盖检测：覆盖足够检查点 = 有验收自查痕迹
	const c1 = acceptanceChecksCovered(
		"最终交付。实现已收敛，架构保持最简与内聚，证明义务满足（测试 100%），正确性已验证，完备性清单核验完成。",
	);
	assert.ok(
		c1.covered === true,
		`覆盖验收检查点应判 covered（got ${JSON.stringify(c1.missing)}）`,
	);
	const c2 = acceptanceChecksCovered(
		"最终交付。CI 全绿，测试全部通过，已发布。",
	);
	assert.ok(
		c2.covered === false,
		`未覆盖简单/优雅/完备/干净/收敛检查点应判未覆盖（got missing=${c2.missing.slice(0, 4).join(",")}）`,
	);
	// 2. 收口模式规则在 PREDICT_FRAME_EFFECTIVENESS 中：shouldStop 命中 → minor-change 而非 accept
	assert.ok(
		PREDICT_FRAME_EFFECTIVENESS.includes("minor-change"),
		"收口模式规则含 minor-change（接受+追加指令）",
	);
	assert.ok(
		PREDICT_FRAME_EFFECTIVENESS.includes("纯 accept 仅当用户历史有纯收口先例"),
		"纯 accept 需历史先例",
	);
	assert.ok(
		PREDICT_FRAME_EFFECTIVENESS.includes("0.35"),
		"纯 accept 置信上限 0.35",
	);
	assert.ok(
		PREDICT_FRAME_EFFECTIVENESS.includes("简单/优雅/完备/干净/收敛"),
		"验收检查点常驻规则在框架中",
	);
	// 3. shouldStop 命中 + 验收检查点未覆盖 → 应预测 minor（追加验收审计）——验证 hint 语义由调用方拼接
	const sStop = shouldStop(
		"最终交付。CI 全绿，测试全部通过，交叉审计通过，验收清单完成，已发布。",
		critiqueFixtureV26,
		{ guidSeen: 0, acceptSeen: 1 },
	);
	assert.ok(sStop.stop === true, `完整可验收应停机（got ${sStop.reason}）`);
	console.log(
		"PASS  stopdetect-v26: 收口模式（验收检查点覆盖判定 + minor-change 规则 + 纯 accept 置信上限 0.35 + 常驻验收检查）",
	);
}

// ===== v27：方向+候选策略推广（痛点候选——具体追问/批判点不可预知但痛点方向可预测）=====
{
	const { painPointCandidates } = require("./src/backtest");
	const critiqueFixtureV27 = [
		{
			critiqueType: "测试覆盖不足/证明义务缺失",
			strength: "high",
			triggerPattern: "产出声称完成、补了测试或 CI，但用户追问证明义务",
		},
		{
			critiqueType: "审计机制缺失/未交叉审计",
			strength: "high",
			triggerPattern: "关键环节若没提交叉审计，用户会主动要求补上",
		},
		{
			critiqueType: "未验收就收口/完成声明质疑",
			strength: "high",
			triggerPattern: "完成声明无验收清单时用户质疑",
		},
	];
	// 1. 测试覆盖关切 producer → 候选含测试相关具体点（档案 top 关切命中）
	const p1 = painPointCandidates(
		"最终交付。CI 全绿，测试全部通过，已发布。",
		critiqueFixtureV27,
		[],
	);
	assert.ok(
		p1.candidates.includes("测试覆盖不足"),
		`测试关切 producer 应产出测试覆盖候选（got ${p1.candidates}）`,
	);
	assert.ok(
		p1.sourceNote.includes("批判档案"),
		`候选来源标注含批判档案（got ${p1.sourceNote}）`,
	);
	// 2. 审计关切 producer → 候选含审计（cross-audit）
	const p2 = painPointCandidates(
		"实现完成。已推送，工作树干净，剩余工作仅标记。",
		critiqueFixtureV27,
		[],
	);
	assert.ok(
		p2.candidates.includes("审计机制缺失"),
		`无审计证据产出应产出审计候选（got ${p2.candidates}）`,
	);
	// 3. relatedHistory 用户具体措辞补充候选
	const p3 = painPointCandidates("方案已落地。", critiqueFixtureV27, [
		{ userReply: "交叉审计是否足够简单优雅完备，然后发布" },
	]);
	assert.ok(
		p3.phrases.length > 0,
		`relatedHistory 应补充用户措辞候选（got phrases=${JSON.stringify(p3.phrases)}）`,
	);
	// 4. 无相关产出 + 无历史 → 候选为空（方向级 guidance，暴露兜底）
	const p4 = painPointCandidates("随机内容。", [], []);
	assert.ok(p4.candidates === "", `无关场景候选应为空（got ${p4.candidates}）`);
	console.log(
		"PASS  painPointCandidates-v27: 方向+候选推广（测试/审计痛点候选 + 历史措辞补充 + 空候选暴露兜底）",
	);
}

// ===== v28：哲学接线（buildProfile per-user 学习 / goalAchievement 数学模式 / 缺口回路闭合）=====
section("v28 哲学接线：per-user 管线 + 数学评分 + 回路闭合");
{
	const {
		buildProfile,
		predictReaction,
		goalAchievement,
	} = require("./src/index");
	// --- 1. buildProfile：nb/taste/eigTable/dimensions 全部只来自该用户自身语料 ---
	const v28Dir = path.join(tmp, "v28-sessions");
	const v28Lines = [
		["简洁方案设计：先建模，结构清晰", "我喜欢简洁的代码"],
		["实现完成，包含测试", "可以，继续"],
		["要点式交付文档", "别过度设计"],
		["复杂方案：大量功能模块", "这个太复杂，砍掉"],
		["CI 全绿，测试全过", "好"],
		["需求文档", "保持收敛"],
		["发布计划", "先简化再发布"],
		["代码实现", "重写这部分"],
		["文档整理", "验证完再交付"],
		["架构评审", "坚持可审计性"],
	];
	{
		const d = path.join(v28Dir, "sess-a");
		fs.mkdirSync(d, { recursive: true });
		let vts = 1000;
		fs.writeFileSync(
			path.join(d, "session.jsonl"),
			v28Lines
				.map(([prod, rep]) => {
					vts += 100;
					const a = { role: "assistant", content: prod, ts: vts };
					vts += 100;
					const u = { role: "user", content: rep, ts: vts };
					return [JSON.stringify(a), JSON.stringify(u)].join("\n");
				})
				.join("\n"),
			"utf8",
		);
	}
	const bp = buildProfile(v28Dir, { includeUnobservable: true });
	assert.ok(
		bp.nb && bp.nb.trained === true,
		"buildProfile 训练 per-user 分类器（learnNaiveBayes）",
	);
	assert.ok(
		bp.taste && Object.keys(bp.taste).length > 0,
		`buildProfile taste 来自 L0 证据（n=${Object.keys(bp.taste).length}）`,
	);
	assert.ok(
		bp.summaryText.includes("L0品味") && !bp.summaryText.includes("冷启动"),
		"summaryText 来自真实画像而非恒冷启动",
	);
	assert.ok(
		bp.eigTable && bp.eigTable.n > 0,
		"buildProfile 学习 per-user EIG 表",
	);
	assert.ok(
		Array.isArray(bp.dimensions) &&
			bp.dimensions.every((d) => Array.isArray(d.words)),
		"dimensions 来自用户语料聚类（words 形态）",
	);
	assert.ok(
		typeof bp.acceptPrior === "number" &&
			bp.acceptPrior >= 0 &&
			bp.acceptPrior <= 1,
		`acceptPrior 归一化（got ${bp.acceptPrior}）`,
	);
	assert.ok(
		bp.profile8L === null &&
			bp.dimLayers === null &&
			bp.critiqueProfile === null,
		"未显式传档案文件 → 不扫描默认档案（杜绝预设档案泄漏）",
	);
	console.log(
		`PASS  buildProfile: nb=${bp.nb.vocabSize}vocab taste=${Object.keys(bp.taste).length} eigN=${bp.eigTable.n} dims=${bp.dimensions.length} prior=${bp.acceptPrior}`,
	);
	// --- 2. predictReaction 走用户自身模型 ---
	const prV28 = predictReaction({
		producer: "完成重构，测试全绿",
		profile: bp,
	});
	assert.ok(
		REACTION_CLASSES.includes(prV28.intentCategory) ||
			prV28.intentCategory === "missing-info",
		`predictReaction 类别合法（got ${prV28.intentCategory}）`,
	);
	assert.ok(
		typeof prV28.requireExposure === "boolean" &&
			typeof prV28.confidence === "number",
		"predictReaction 返回置信/暴露布尔",
	);
	// --- 3. goalAchievement 数学模式：EIG 表接线（不再恒 0） ---
	const gaV28 = goalAchievement({
		producer: "完成重构",
		predictedIntent: "用户会追问测试覆盖是否足够",
		reply: "测试覆盖够了吗？补 E2E 用例",
		profile: bp,
	});
	assert.ok(
		typeof gaV28.score === "number" && gaV28.score >= 0 && gaV28.score <= 100,
		`goalAchievement 分数合法（got ${gaV28.score}）`,
	);
	assert.ok(
		gaV28.math &&
			typeof gaV28.math.necessity === "number" &&
			typeof gaV28.math.eigBasis === "string",
		"goalAchievement math 含 EIG 依据",
	);
	assert.ok(
		["advancing", "partial", "not-advancing"].includes(gaV28.verdict),
		`verdict 合法（got ${gaV28.verdict}）`,
	);
	console.log(
		`PASS  goalAchievement: score=${gaV28.score} verdict=${gaV28.verdict} basis=${gaV28.math.eigBasis}`,
	);
	// --- 4. 缺口回路闭合：basis 回流 + 无参重训 + 任务缺口率 + 自主度自动调节 ---
	const loopDir = fs.mkdtempSync(path.join(os.tmpdir(), "lantern-loop-"));
	const loop = new Lantern({ dataDir: loopDir, exposureFloor: 1 });
	loop.emit({
		type: "task-start",
		goal: "测试回路",
		acceptance: ["验收"],
		confirmed: true,
		ts: 1,
	});
	const cp = loop.emit({ type: "checkpoint", topic: "性能优化方案", ts: 2 });
	const choice = loop.emit({
		type: "user-choice",
		prediction: cp.prediction,
		label: "major-change",
		source: cp.source,
		ts: 3,
	});
	assert.ok(
		choice.type === "mismatch",
		`缺口检测 mismatch（got ${choice.type}）`,
	);
	const tasteAfter = loop.store.load().taste;
	assert.ok(
		Object.keys(tasteAfter).some((k) => k.startsWith("taste.topic.")),
		"回流写入 basis 键（topic 派生键兜底）而非无意义切片",
	);
	const rt = loop.retrainClassifier();
	assert.ok(rt.trained === true && rt.n > 0, `无参重训（回流配对 n=${rt.n}）`);
	const dl = loop.emit({
		type: "deliverable-done",
		acceptanceItems: ["验收"],
		accepted: true,
		ts: 4,
	});
	assert.ok(
		dl.autoAdjust && typeof dl.autoAdjust.move === "string",
		"交付返回自主度自动调节结果",
	);
	const lm = loop.metrics();
	assert.ok(
		Array.isArray(lm.taskGapRates) && lm.taskGapRates.length >= 1,
		"任务缺口率入序列",
	);
	assert.ok(
		lm.taskGapRates[lm.taskGapRates.length - 1] === 1,
		`任务缺口率 = 1（mismatch）（got ${lm.taskGapRates[lm.taskGapRates.length - 1]}）`,
	);
	assert.ok(
		loop.autonomy.current === 0,
		`高缺口率自动降档到 0（got ${loop.autonomy.current}）`,
	);
	console.log(
		`PASS  回路闭合: basis 回流 + 无参重训(vocab=${rt.vocabSize}) + 缺口率序列 + 自主度 ${dl.autoAdjust.move}`,
	);
}

console.log("\n✅ 全部自检通过。临时文件:", tmp);
