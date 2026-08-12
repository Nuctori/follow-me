// 提灯 judge 锚点校准协议（anchors-v1）
// 背景：v16 与 v11 同配置，judge 得分差 30 分（v11 74.8 vs v16 ~45）——指标波动主因是
// judge 宽松度漂移（批间差异），不是模型变化。v11-v16 微调大部分是在测量噪声上优化。
// 锚点注入 = 每个 judge 轮次必须参照固定 3 示例打分，压制批间宽松度漂移。
const ANCHOR_VERSION = "anchors-v1";

// 3 个固定锚点：producer（截断）→ predictedIntent vs reply 的三种对齐程度
const ANCHORS = [
	{
		id: "A1",
		score: 85,
		verdict: "consistent",
		producer: "跨项目分层：基率泄漏的修复方案……",
		predictedIntent: "用户会问跨项目分层基率是什么",
		reply: "跨项目分层基率是什么东西",
		note: "逐字吻合：预测的追问与用户实际追问几乎逐字一致（追问话题 + 动作完全对上）",
	},
	{
		id: "A2",
		score: 62,
		verdict: "partially-aligned",
		producer: "……CI 安装方式与落地状态如下……",
		predictedIntent: "用户会追问安装细节",
		reply: "对了，readme 需要设计哲学，让人判断是否应该使用",
		note: "方向对（都在追问/补充关切）但话题偏：预测安装细节，实际跳到设计哲学",
	},
	{
		id: "A3",
		score: 38,
		verdict: "misaligned",
		producer: "E2E 全覆盖交付完成，CI 全绿……",
		predictedIntent: "用户会接受交付",
		reply: "这个库目前在这个 pc 上安装了吗",
		note: "方向错：预测接受交付（收口），实际转向工具操作疑问（完全不同关切）",
	},
];

/** 生成 judge prompt 锚点注入段（每次 judge 调用必须包含） */
function judgeAnchorPrompt() {
	return [
		"评分必须参照以下 3 个固定锚点（每次打分与它们对齐，防止批次间宽松度漂移）：",
		...ANCHORS.map(
			(a) =>
				`- 锚点${a.id}（分=${a.score}，${a.verdict}）：预测"${a.predictedIntent}"，实际"${a.reply}" —— ${a.note}`,
		),
		"打分参照：逐字吻合 ≈85（A1）；方向对话题偏 ≈62（A2）；方向错 ≈38（A3）。",
		"低于 38 = 严重错位（预测关切与用户实际关切无关）；85-95 = 高度吻合；",
		">95 仅当预测内容与用户实际反应几乎逐字一致且动作完全吻合；",
		"不得因为'写得长/有细节'加分——只按与用户实际回应对齐程度打分。",
	].join("\n");
}

module.exports = { ANCHOR_VERSION, ANCHORS, judgeAnchorPrompt };
