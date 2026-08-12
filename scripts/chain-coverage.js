/**
 * 链覆盖报告：遍历 chains/*.json 统计每会话 qaCount/segmentCount/abstracted 状态，
 * 输出 outputs/chain-coverage.json（重建提灯会话链——扩展数据版）。
 * 用法：node scripts/chain-coverage.js [chainsDir]
 */
const fs = require("fs");
const path = require("path");

const chainsDir = process.argv[2] || path.join(__dirname, "..", "chains");
const outFile = path.join(__dirname, "..", "outputs", "chain-coverage.json");

const files = fs.readdirSync(chainsDir).filter((f) => f.endsWith(".json"));
const sessions = [];
let abstracted = 0;
let withSegments = 0;
let totalQa = 0;
let totalSegments = 0;

for (const f of files) {
  let c;
  try {
    c = JSON.parse(fs.readFileSync(path.join(chainsDir, f), "utf8"));
  } catch {
    continue;
  }
  const isAbs = c.abstracted === true;
  const segCount = Array.isArray(c.segments) ? c.segments.length : 0;
  const qaCount = Number(c.qaCount) || 0;
  if (isAbs) abstracted += 1;
  if (segCount > 0) withSegments += 1;
  totalQa += qaCount;
  totalSegments += segCount;
  sessions.push({
    file: f,
    sessionId: c.sessionId,
    qaCount,
    segmentCount: segCount,
    abstracted: isAbs,
  });
}

sessions.sort((a, b) => b.qaCount - a.qaCount || b.segmentCount - a.segmentCount);

const report = {
  generatedAt: new Date().toISOString(),
  chainsDir,
  summary: {
    totalChains: sessions.length,
    abstracted,
    pending: sessions.length - abstracted,
    withSegments,
    abstractedRate: sessions.length ? Number((abstracted / sessions.length).toFixed(4)) : 0,
    coverageWithSegmentsRate: withSegments
      ? Number((abstracted / withSegments).toFixed(4))
      : 0,
    totalQaCount: totalQa,
    totalSegments: totalSegments,
  },
  sessions,
};

fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.summary, null, 2));
console.log("written:", outFile);
