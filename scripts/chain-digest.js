/** 链段摘要：打印会话链每段 topicLabel + 首 QA 片段，供 LLM 填充 intent/thinking 时阅读。
 * 用法：node scripts/chain-digest.js <chainFile> [maxSegments]
 */
const fs = require("fs");
const path = require("path");

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/chain-digest.js <chainFile> [maxSegments]");
  process.exit(1);
}
const maxSeg = Number(process.argv[3]) || 1000;
const c = JSON.parse(fs.readFileSync(file, "utf8"));
console.log(`SESSION ${c.sessionId}`);
console.log(`qaCount=${c.qaCount} segmentCount=${c.segmentCount} abstracted=${c.abstracted}`);
c.segments.slice(0, maxSeg).forEach((s, i) => {
  const first = s.qaPairs[0] || {};
  const snippet = String(first.producerSnippet || "").replace(/\s+/g, " ").slice(0, 100);
  const reply = String(first.reply || "").replace(/\s+/g, " ").slice(0, 70);
  console.log(`\n[seg ${i}] label=${s.topicLabel} pairs=${s.qaPairs.length}`);
  console.log(`  P: ${snippet}`);
  console.log(`  U: ${reply}`);
});
