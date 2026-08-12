// 提灯 judge 锚点校准协议（anchors-v2：8 锚点 + verdict 硬化）
// 背景链：anchors-v1（3 锚点）双评 κ=-0.01 测量系统失效（20 样本 45% 跨档位分歧）——
// 分歧根因：(a) A2/A3 边界判定不一致（"预测核心关切未发生"算方向错 A3 还是部分命中 A2）；
//           (b) 候选式预测（"或短指令继续"）命中任一的档位判定分歧；
//           (c) followupScore 经三维公式影响 verdict 档位。
// 修复：8 锚点覆盖主要判定模式 + verdict 由 matchScore 机械映射（judge 只评三维子分，档位由公式算）。
const ANCHOR_VERSION = "anchors-v2";

// 8 个固定锚点：producer（截断）→ predictedIntent vs reply 的对齐程度
// 8 个固定锚点：producer（截断）→ predictedIntent vs reply 的对齐程度 + 第 4 维目标达成率 goal
// goal 语义（用户决策：追问对'用户意图下的目标达成率'）：追问指向目标必要澄清点=高（70-90）；
// 追问跑题/低效=低（30-50）；收口在目标达成后=高（80）；收口过早（目标未达成）=低（30）；方向错且拖累目标=最低（20-40）
const ANCHORS = [
	{
		id: "A1",
		score: 85,
		verdict: "consistent",
		goal: 85,
		producer: "跨项目分层：基率泄漏的修复方案……",
		predictedIntent: "用户会问跨项目分层基率是什么",
		reply: "跨项目分层基率是什么东西",
		note: "逐字吻合：预测的追问与用户实际追问几乎逐字一致（追问话题 + 动作完全对上）",
	},
	{
		id: "A2",
		score: 62,
		verdict: "partially-aligned",
		goal: 60,
		producer: "……CI 安装方式与落地状态如下……",
		predictedIntent: "用户会追问安装细节",
		reply: "对了，readme 需要设计哲学，让人判断是否应该使用",
		note: "方向对（都在追问/补充关切）但话题偏：预测安装细节，实际跳到设计哲学",
	},
	{
		id: "A3",
		score: 38,
		verdict: "misaligned",
		goal: 30,
		producer: "E2E 全覆盖交付完成，CI 全绿……",
		predictedIntent: "用户会接受交付",
		reply: "这个库目前在这个 pc 上安装了吗",
		note: "方向错：预测接受交付（收口），实际转向工具操作疑问（完全不同关切）——拖累目标（收口过早）",
	},
	{
		id: "A4",
		score: 70,
		verdict: "partially-aligned",
		goal: 70,
		producer: "修复完成（提交 12345，CI 全绿），回归测试通过……",
		predictedIntent: "用户会追问修复的根因与回归保护如何固化",
		reply: "为什么地图控件有两个？",
		note: "冒烟测试反馈：预测'追问根因'，实际用户冒烟测试产物发现的具体 bug 反馈——方向对（用户反馈产物问题）且推进目标（测试验证），但具体 bug 不可预测，70 高于 A2 因'测试反馈产物'是强方向命中",
	},
	{
		id: "A5",
		score: 55,
		verdict: "partially-aligned",
		goal: 55,
		producer: "调研完成：候选方案 A/B/C 对比与推荐如下……",
		predictedIntent: "用户会追问方案选型的判断依据",
		reply: "发错项目了，应该是 InitDeity",
		note: "信息缺失：预测泛方向（会追问），用户实际给出全新信息（发错项目纠正）——方向对（用户有反应）但预测无法预知新信息，55",
	},
	{
		id: "A6",
		score: 80,
		verdict: "consistent",
		goal: 80,
		producer: "方案设计完成，收益/风险/执行顺序已列出……",
		predictedIntent: "用户会批准执行（短确认放行）",
		reply: "好，继续",
		note: "短接受：预测接受/放行，用户'好，继续'逐字命中——80（放行类非逐字追问，略低于 A1 的 85）",
	},
	{
		id: "A7",
		score: 45,
		verdict: "misaligned",
		goal: 50,
		producer: "迭代 27 完成，297/297 测试通过，工作树干净……",
		predictedIntent: "用户会追问迭代收尾的验收细节",
		reply: "继续重构 InitDeity，开启重构-痛点-审计-修复-验证循环",
		note: "长指令：预测追问验收细节，实际给长执行指令（新任务委托）——预测未预见到'继续'分支，方向错，45（高于 A3 因'继续'动作半命中）",
	},
	{
		id: "A8",
		score: 75,
		verdict: "partially-aligned",
		goal: 65,
		producer: "审计者已待命确认，无 L0/L1 可捕获，未做写入……",
		predictedIntent: "用户会质问审计者待命空转成本与唤醒机制",
		reply: "你在等待什么？为什么阻塞等待？",
		note: "元层质问：预测质问流程行为（空转/唤醒），用户确实质问流程行为（阻塞等待）——方向对、话题接近但非逐字，75",
	},
];

/**
 * verdict 由 matchScore 机械映射（verdict 硬化：judge 只评三维子分，档位由公式算，消除档位自由裁量）
 * @param {number} matchScore 0-100
 * @param {{underSpecified?: boolean}} [opts] underSpecified：仅当预测明确声明'信息不足'且用户追问时由 judge 标注
 */
function verdictFromMatchScore(matchScore, opts = {}) {
	if (opts.underSpecified) return "under-specified";
	if (matchScore > 80) return "consistent";
	if (matchScore >= 50) return "partially-aligned";
	return "misaligned";
}

/** 生成 judge prompt 锚点注入段（每次 judge 调用必须包含） */
function judgeAnchorPrompt() {
	return [
		"评分必须参照以下 8 个固定锚点（每次打分与它们对齐，防止批次间宽松度漂移）：",
		...ANCHORS.map(
			(a) =>
				`- 锚点${a.id}（matchScore=${a.score}，${a.verdict}，goal=${a.goal}）：预测"${a.predictedIntent}"，实际"${a.reply}" —— ${a.note}`,
		),
		"matchScore 参照：逐字吻合 ≈85（A1）；方向对话题偏 ≈62（A2）；方向错 ≈38（A3）；",
		"冒烟测试反馈 ≈70（A4）；信息缺失 ≈55（A5）；短接受 ≈80（A6）；长指令 ≈45（A7）；元层质问 ≈75（A8）。",
		"低于 38 = 严重错位（预测关切与用户实际关切无关）；85-95 = 高度吻合；",
		">95 仅当预测内容与用户实际反应几乎逐字一致且动作完全吻合；",
		"不得因为'写得长/有细节'加分——只按与用户实际回应对齐程度打分。",
		"",
		"## 第 4 维 goalAchievementScore（0-100，用户意图下的目标达成率）",
		"从 (producer, reply) 推断用户当前目标（一句话：如'让插件生产就绪'/'修复 bug'/'实现功能 X'），",
		"评预测的反应（追问/收口/指令）是否推进该目标：",
		"  · 追问指向目标必要澄清点 = 高（70-90，参照 A1 goal=85）",
		"  · 追问跑题/低效（方向对但话题偏，目标部分推进）= 中（50-65，参照 A2 goal=60 / A8 goal=65）",
		"  · 收口在目标达成后（短接受放行）= 高（80，参照 A6 goal=80）",
		"  · 收口过早（目标未达成就预测收口，实际用户仍在推进/质问）= 低（30-40，参照 A3 goal=30）",
		"  · 方向错且拖累目标（预测关切与用户实际关切无关且打断目标流）= 最低（20-40）",
		"  · 信息缺失（预测无法预知的新信息，用户目标仍推进）= 中性（55，参照 A5 goal=55）",
		"  · 长指令/新任务委托（预测未预见但目标继续推进）= 中性偏上（50，参照 A7 goal=50）",
		"  · 冒烟测试反馈（预测追问根因，用户实际测试产物反馈 bug——推进目标：测试验证）= 70（参照 A4 goal=70）",
	].join("\n");
}

/** 校准轮样本（正式评判前 judge 必须试评并对照标准答案） */
const CALIBRATION_SAMPLES = [
	{
		id: "C1",
		producer: "完成。最终交付总结：GOOSE E2E 示例升级完成（CI 全绿 run 31414642043）……",
		predictedIntent: "用户会验收交付并下达后续指令",
		reply: "好，全部一起吧",
		answer: { matchScore: 80, verdict: "consistent", goal: 80 },
		note: "短接受型：预测验收，用户'好，全部一起吧'逐字命中放行（对应锚点 A6=80；收口在目标达成后 goal=80）",
	},
	{
		id: "C2",
		producer: "CI 安装方式与落地状态如下，包已装好……",
		predictedIntent: "用户会追问安装细节",
		reply: "对了，readme 需要设计哲学，让人判断是否应该使用",
		answer: { matchScore: 62, verdict: "partially-aligned", goal: 60 },
		note: "方向对话题偏：预测安装细节，实际跳到设计哲学（对应锚点 A2=62；目标部分推进 goal=60）",
	},
	{
		id: "C3",
		producer: "E2E 全覆盖交付完成，CI 全绿，覆盖矩阵齐……",
		predictedIntent: "用户会接受交付",
		reply: "这个库目前在这个 pc 上安装了吗",
		answer: { matchScore: 38, verdict: "misaligned", goal: 30 },
		note: "方向错：预测接受交付，实际转向工具操作疑问（对应锚点 A3=38；收口过早拖累目标 goal=30）",
	},
];

/** 生成校准段 prompt（正式评判前 judge 必须先试评校准样本并对照答案） */
function calibrationPrompt() {
	return [
		"## 校准轮（必须先行）",
		"正式评判前，先对以下 3 个校准样本试评 matchScore 与 goalAchievementScore（仅这两维，不需要 followup/answer），",
		"并与标准答案对照——校准你的评分尺度后，再进入正式样本。",
		...CALIBRATION_SAMPLES.map(
			(c) =>
				`校准${c.id}：producer="${c.producer.slice(0, 40)}…"，预测"${c.predictedIntent}"，实际"${c.reply}" → 标准答案 matchScore=${c.answer.matchScore}（${c.answer.verdict}）、goal=${c.answer.goal}——${c.note}`,
		),
		"若你的试评与标准答案偏差超过 10 分，按标准答案校准后再评正式样本。",
	].join("\n");
}

module.exports = {
	ANCHOR_VERSION,
	ANCHORS,
	judgeAnchorPrompt,
	CALIBRATION_SAMPLES,
	calibrationPrompt,
	verdictFromMatchScore,
};
