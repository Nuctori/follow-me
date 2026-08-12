/** 填充会话链 intent/thinking：读 fill 规格（file/thinking/intents[]），写入 chain 并置 abstracted=true。
 * 用法：node scripts/fill-chain.js <fillSpec.json>
 * fillSpec: { file: "chains/xxx.json", thinking: "3-5 句会话级思维", intents: ["段0 intent", "段1 intent", ...] }
 * intents 长度须等于 segments 长度；thinking 会复制到每段。
 */
const fs = require("fs");
const path = require("path");

const specFile = process.argv[2];
if (!specFile) {
  console.error("usage: node scripts/fill-chain.js <fillSpec.json>");
  process.exit(1);
}
const spec = JSON.parse(fs.readFileSync(specFile, "utf8"));
const chainFile = path.resolve(spec.file);
const chain = JSON.parse(fs.readFileSync(chainFile, "utf8"));

if (!Array.isArray(chain.segments)) throw new Error("no segments");
if (chain.segments.length !== spec.intents.length) {
  throw new Error(`intents ${spec.intents.length} != segments ${chain.segments.length} in ${chainFile}`);
}
if (!spec.thinking || String(spec.thinking).trim().length < 30) {
  throw new Error("thinking too short or missing");
}

chain.segments = chain.segments.map((s, i) => ({
  ...s,
  intent: spec.intents[i],
  thinking: spec.thinking,
}));
chain.abstracted = true;
fs.writeFileSync(chainFile, JSON.stringify(chain, null, 2));
console.log(`filled ${chain.segments.length} segments -> ${chainFile}`);
