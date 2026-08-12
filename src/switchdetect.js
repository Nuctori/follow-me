/**
 * 提灯 — 行为切换检测（v17，switchdetect.js）
 * 用户行为模式切换预判（锚点协议稳定测量下，v16a 主要失分）：
 * ① accept-to-critique：收口类产出（完成/发布/交付/闭环）→ 用户转向独立审计/批判检查
 *    （"交叉审计是否足够简单优雅完备"×3、"这个项目行为足够干净了吗"）
 * ② blocked-query：产出含流程异常语境（超时/强制通知/阻塞）→ 用户质问工作流行为
 *    （"为什么最后一步 300s 超时，不是应该 180 秒强制通知"）
 * ③ question-to-accept：连续追问前史 + 收口类产出 → 用户切到"接受+具体新指令"
 *    （"好，写一个一万行 go 用例做对比，和生产就绪证明"）
 * ④ sleep-delegate：完成/委托语境 + 用户长程委托习惯 → 布置长时程自主任务
 *    （"/goal 继续迭代直到喊停"、"发布了喊我"）
 * 纯函数，零依赖，可测。
 */

/** 收口类产出词（完成/发布/交付/闭环类声明） */
const CLOSE_WORDS = [
	"完成", "发布", "交付", "闭环", "全绿", "验收", "收尾", "已推送", "已提交",
	"合并", "上线", "release", "deploy", "搞定", "结束", "结论", "总结",
];

/** 流程异常语境词（超时/强制/阻塞/通知类） */
const FLOW_ANOMALY_WORDS = [
	"超时", "强制通知", "阻塞", "等待", "挂起", "卡住", "180秒", "180 秒",
	"300秒", "300 秒", "强制", "通知", "timeout", "deadline", "倒计时",
];

/** 审计/批判检查句式（用户转向独立验证） */
const CRITIQUE_PHRASES = [
	"足够", "优雅", "完备", "干净", "盲区", "内敛", "无可新增",
	"简单优雅", "交叉审计", "是否足够",
];

/** 长程委托习惯词（用户布置无人值守长任务） */
const DELEGATE_HABIT_WORDS = [
	"睡觉", "睡了", "醒来", "喊我", "发布了", "/goal", "继续迭代", "自主",
	"无人值守", "长时程", "持续到",
];

/**
 * 检测行为切换模式。
 * @param {string} producer 代理产出文本
 * @param {string} [sessionContext] 会话上下文（历史轮次文本）
 * @param {{advSeen?:number, guidSeen?:number, acceptSeen?:number, stage?:number}} [prior] 会话内先验反应计数
 * @returns {{switchType:string|null, evidence:string, hit:boolean}}
 *   switchType ∈ {accept-to-critique, blocked-query, question-to-accept, sleep-delegate, null}
 */
function detectBehaviorSwitch(producer, sessionContext = "", prior = {}) {
	const text = String(producer || "");
	const ctx = String(sessionContext || "");
	if (!text) return { switchType: null, evidence: "", hit: false };

	const priorN = { advSeen: prior.advSeen || 0, guidSeen: prior.guidSeen || 0, acceptSeen: prior.acceptSeen || 0 };
	const hasClose = CLOSE_WORDS.some((w) => text.includes(w));
	const flowAnomaly = FLOW_ANOMALY_WORDS.some((w) => text.includes(w) || ctx.includes(w));
	const hasCritique = CRITIQUE_PHRASES.some((w) => text.includes(w) || ctx.includes(w));
	const delegateHabit = DELEGATE_HABIT_WORDS.some((w) => ctx.includes(w) || text.includes(w));

	// ② blocked-query（最高优先：流程异常语境 → 用户质问工作流行为而非内容）
	if (flowAnomaly && (text.includes("审计") || text.includes("验证") || text.includes("通知") || text.includes("强制") || ctx.includes("审计"))) {
		return {
			switchType: "blocked-query",
			evidence: `产出含流程异常语境（超时/强制通知/阻塞类）且审计/验证流程相关——用户会质问工作流行为（"为什么最后一步 300s 超时，不是应该 180 秒强制通知"），预测 guidance 方向（质问流程）而非内容话题`,
			hit: true,
		};
	}

	// ④ sleep-delegate（长程委托习惯 + 完成语境）
	if (delegateHabit && hasClose) {
		return {
			switchType: "sleep-delegate",
			evidence: `会话上下文显示用户长程委托习惯（/goal/睡觉/发布了喊我/无人值守）且产出为完成/收口类——用户可能布置长时程自主任务（"继续迭代直到喊停"），预测 accept 接收 + 长程委托指令`,
			hit: true,
		};
	}

	// ① accept-to-critique（收口类产出 + 用户批判检查习惯——jumpProfile"完成→审计"模式）
	if (hasClose && hasCritique) {
		return {
			switchType: "accept-to-critique",
			evidence: `产出为收口/完成类且上下文含批判检查句式（足够/优雅/完备/干净/审计类）——用户高频模式：验收前转向独立审计/批判检查（"交叉审计是否足够简单优雅完备"），预测 guidance 或 minor-change 批判检查而非直接接受`,
			hit: true,
		};
	}

	// ③ question-to-accept（连续追问前史 + 收口类产出 → 切到接受+具体新指令）
	if (hasClose && priorN.guidSeen >= 2) {
		return {
			switchType: "question-to-accept",
			evidence: `会话前史连续追问（guidSeen=${priorN.guidSeen}）且产出为收口/完成类——用户可能切换为"接受+下达具体执行指令"（"好，写一万行 go 用例做对比"），预测 accept 接收 + 新指令（歧义时倾向 guidance）`,
			hit: true,
		};
	}

	return { switchType: null, evidence: "", hit: false };
}

module.exports = { detectBehaviorSwitch, CLOSE_WORDS, FLOW_ANOMALY_WORDS, CRITIQUE_PHRASES, DELEGATE_HABIT_WORDS };
