# follow-me (Lantern) — User Intent Proxy Algorithm Library

> **Pure prediction + advocacy algorithms**: analyze user QA conversations → build a user thinking model → **LLM simulates the user's thinking to predict reactions** → gate decisions (should-stop / should-question / should-expose) → goal-achievement evaluation. **Host-agnostic** — integrate from any agent/CLI/service.
>
> **Wish coding**: the user only wishes; the system handles questioning, refinement, auditing, and acceptance — minimizing the human's cognitive overhead.

---

## 1. Positioning

follow-me is a *user intent proxy* algorithm library. It learns "who the user is, how they think, how they would react" from their historical conversations, then **stands in for the user** when AI delivers work: would the user accept this? Should we pass, question, or expose? It enables AI to work according to the user's real intent even when the user is absent (supporting long-running / YOLO autonomous workflows).

**Core value**: AI delivery → gate judgment (direction reliability 94.4%, LLM-simulated path — see §6) → autonomous decision (stop / ask / expose) → goal advancement (achievement rate 69.8).

---

## 2. Design Goals & Philosophy

### 2.1 Goals

| Goal | Description | Status |
| --- | --- | --- |
| **User proxy gate** | Judge "does this delivery match user intent": reliable direction, intervene when uncertain | ✅ mis 5.6% (direction reliability 94.4%, LLM path) + fail-closed |
| **Reduce cognitive load** | User only wishes; system handles questioning/refinement/audit/acceptance | ✅ intent-declaration/exposure/acceptance CLI + autonomy knob + **autonomy auto-adjust = f(gap rate) + gap-rate convergence trend (v28)** |
| **Long-running / YOLO** | Work autonomously while user is away | ✅ proven (20+ autonomous iteration rounds overnight) + runtime loop closure (user choice → model update → fewer gaps) |

### 2.2 Philosophy (Auditable Principles)

**① Data-driven dimensions**: V-dimensions are *clustered from the user corpus* (statistical word-cloud clustering + LLM semantic induction into 20 dimensions); the hierarchy emerges from a co-occurrence graph — **no preset dimensions**.

**② Math-based scoring, no pattern matching**: Question necessity = **EIG** (entropy reduction = ability to split the candidate answer space); pain points = **PMI** (co-occurrence with user concern dimensions); answer quality = information/relevance/authenticity; goal achievement = progress under the user's intent. Hard-coded regex/word lists are cold-start seeds only.

**③ Gap-loop alignment**: Alignment is not a pre-designed goal; it is a runtime negative-feedback loop — predict → expose gap → user choice → update model. The user in-loop aligns naturally; more conversation = more accurate.

**④ Honest measurement**: Measurement trustworthiness precedes good-looking metrics: anchor calibration (8 hard references), double-judge κ, 3-judge majority, train-only profiles (evaluation sessions fully unseen). **Lesson**: the same config scored 74.8 vs ~45 across loose judge rounds — most early "improvements" were noise.

**⑤ Per-user pipeline**: Every user learns their own model from their own corpus (profile / dimensions / jump records / reaction stats) — fully personalized after release; no user's patterns are hard-coded.

**⑥ Fail-safe**: **Fail-closed** — cannot predict → intervene; gap detection fails → intervene; uncertain → ask the user rather than guess-and-pass. Information-gap reactions (wrong project / brand-new info) are unpredictable and handled by exposure.

---

## 3. Architecture

```
User historical sessions (JSONL)
  │ ① Data cleaning (GIGO: remove steering/injection/automation/empty replies/bad lines, message-level dedup)
  ▼
User Model
  ├─ 8-layer profile (language style → purpose → constraints → thinking logic → values → identity → assumptions → meta-patterns)
  ├─ Semantic dimensions (data-driven clustering 20+) + co-occurrence graph hierarchy (hub/mid/surface)
  ├─ Critique archive (user pain points: test coverage / audit gaps / acceptance criteria …)
  ├─ Jump reasoning chains (meta-level jumps / topic jumps / behavior switches / smoke-test feedback)
  └─ Reaction stats (accept/guidance/adversarial rates, domain distribution, acceptPrior)
  ▼
Predictor (LLM simulates user thinking)
  ├─ Profile dimension activation → informativeness evaluation → three-step thinking simulation
  ├─ Meta-level jump priority (method-critique/process-challenge/tool/new-directive/design-philosophy)
  ├─ Topic jumps + candidates ("will jump to X, most likely A/B")
  ├─ Stop detection (should close) + closing mode (accept + additional instruction, not pure accept)
  └─ Pain-point direction + specific candidates (critique archive + relatedHistory)
  ▼
Proxy Gate
  ├─ action: stop (close) / question (ask about pain point) / expose (let user choose)
  ├─ requireExposure (forced exposure on low confidence + 10% probes + intervention floor)
  └─ fail-closed (uncertain → intervene)
  ▼
Measurement (4-dimension scoring)
  match (topic alignment) · followup (question quality) · answer (answer reliability) · goalAchievement (goal achievement rate)
```

---

## 4. Quick Start

```bash
npm install follow-me
```

```js
const { buildProfile, predictReaction, gateDecision, goalAchievement } = require('follow-me');

// 1. Build the user model (per-user, from the user's historical sessions)
const profile = buildProfile('/path/to/user/sessions');

// 2. Predict the user's reaction to a delivery (LLM simulates the user's thinking)
const reaction = predictReaction({
  producer: 'Finished the refactor, 128/128 tests green',
  profile,
  llm: true,   // returns llmInput lines → host sends to LLM simulation → reads back
});

// 3. Proxy gate decision (stop / question / expose)
const gate = gateDecision({ producer: 'Finished the refactor, 128/128 tests green', profile });

// 4. Goal-achievement evaluation (how much a question/close advances the user's goal)
const ga = goalAchievement({
  producer: 'Finished the refactor',
  predictedIntent: reaction.predictedIntent,
  reply: 'Is test coverage enough? Add E2E',
  llm: true,   // returns judge-input lines → host sends to LLM judge → reads back
});
```

CLI shortcut: `npx follow-me demo` (runs the self-check suite).

---

## 5. API Reference

### `predictReaction(input)` → Predict user reaction

| Param | Type | Description |
| --- | --- | --- |
| `producer` | string | current agent delivery text |
| `sessionContext` | string | conversation history (previous turns, reference only) |
| `profile` | object | `buildProfile()` output (omitted = cold start) |
| `ctx` | object | `{advSeen, guidSeen, stage}` in-session state |
| `llm` | boolean | when true, attaches `llmInput` (predict-input line, for LLM thinking simulation) |

Returns: `{intentCategory, confidence, predictedIntent, requireExposure, infoScore, painPointCandidates, llmInput?}`
Categories: `accept / minor-change / major-change / reject / guidance` (question/guide).

### `gateDecision(input)` → Proxy gate decision

Input same as above + `autonomyLevel`. Returns:

```
{
  shouldStop,            // should close (complete, verifiable, no open concerns)
  action: 'stop'|'question'|'expose',
  question,              // pain-point direction to ask (critique archive/candidates)
  painPointCandidates,   // candidates (direction + most likely specific point)
  exposeOptions,         // expose options (two choices + escape hatch)
  requireExposure,       // forced exposure on low confidence / probe (≥1 per task)
  metaJump, behaviorSwitch,
}
```

### `goalAchievement(input)` → Goal-achievement evaluation

Two modes:

- **Math scoring** (default): EIG necessity (per-user EIG table from `profile.eigTable`) × pain-point co-occurrence × answer quality → `{score, verdict: advancing|partial|not-advancing, math}`. Without an EIG table (cold start) necessity = 0 — honest, not guessed.
- **LLM judge** (`llm: true`): returns judge-input lines (host sends to LLM to score matchScore/followupScore/answerExpectationScore/goalAchievementScore)

### `buildProfile(sessionsDir, opts)` → User model build

```
{ summaryText, reactionStats, taste, acceptPrior,
  dimensions, profile8L, dimLayers, nb, eigTable, cleaning }
opts: { includeUnobservable=true, trainOnlyCutoffTs?,
        dimensionsFile?, profile8LFile?, dimGraphFile?, critiqueFile? }
```

`nb` (naive-Bayes classifier), `eigTable` (question-necessity table), `taste` and `dimensions` are all learned **from the user's own sessions** — no preset artifacts are loaded unless explicitly passed via `opts.*File`.

---

## 6. Honest Metrics (v27)

> **Two paths must be reported separately.** The headline metrics come from the **LLM-simulated path** (host LLM + per-user profile artifacts). The library's own **deterministic path** (no LLM) has its own accuracy — see 6.2; it must not be quoted as 94.4%.

### 6.1 LLM-simulated path (external LLM simulates the user + per-user artifacts)

```
Direction error mis 5.6% (reliability 94.4%)
Goal-achievement 69.8
Consistency mean 66.6 (4-dim majority)
consistent 25% · n=72 (12 validation sessions)
```

**Measurement protocol**: anchors-v2 (8 hard references) + 3-judge majority (2-judge agreement 84%, Fleiss κ=0.31 — "100% majority convergence" refers to verdict convergence, not full judge agreement) + train-only profiles (validation sessions unseen by the model) + scoring-formula fixes (non-question predictions no longer structurally penalized) + measurement uncertainty **±2.4 pts (mean) / ±5.4 pp (mis)**.

### 6.2 Deterministic path (library's own `predictReaction`, no LLM)

Cold-start keyword scoring + per-user naive Bayes (trained by `buildProfile` from the user's own corpus: 2-gram / session-state features, χ² vocab selection). In walk-forward backtests the advGuid main gate passes formally but **accept degenerates**: passAcc=0, always-guessing "question", accuracy rides on the validation set's question share (VERIFICATION.md §4 R-1/R-2). The deterministic path is the fail-closed gate's fast lane; its ceiling is what statistical features (2-grams / session state) can carry. Cross-user generalization awaits community data.

### 6.3 Honest positioning

- 94.4% requires host LLM calls + per-user artifacts (dimensions / 8-layer profile / critique archive); with `llm: false` the library does not produce that accuracy.
- **98% thinking-match** = long-term goal after sufficient data (roadmap); v0.1 reaches 94.4% direction reliability on the LLM path.

---

## 7. Measurement Protocol (Auditability)

> Auditors can independently re-verify any metric using this protocol.

1. **Train-validation split**: `buildProfile(train)` — profile/chains/stats use only sessions before the cutoff (train-only); validation sessions are fully unseen by the model. Same-source bias once inflated scores by ~2.6 points.
2. **Anchor calibration**: 8 hard-reference anchors (A1 verbatim ≈85 / A2 right direction wrong topic ≈62 / A3 wrong direction ≈38 / …); judges consult anchors before every score; verdict mapping is mechanical (>80 consistent / 50-80 partially / <50 misaligned).
3. **Double-judge κ history**: free discretion κ=-0.01 (failed) → 8-anchor + verdict hardening κ=0.24 (partially reliable) → **3-judge majority 100% convergence** (every sample has a clear majority; boundary band has score-precision residue; final Fleiss κ=0.31 — weak-to-moderate agreement, i.e. convergence of verdicts, not of judges).
4. **3-judge majority protocol**: 2 independent judges per sample (agreement 84-96%); a 3rd judge breaks ties on divergent samples; verdict = majority, consistency = conservative low value.
5. **Scoring formula (4 dims)**: `consistency = 0.45·match + 0.25·followup + 0.15·answer + 0.15·goalAchievement`; non-question predictions `0.75·match + 0.25·goal`.

---

## 8. Iteration History & Decision Chain

> Auditors can trace every key decision (see VERIFICATION.md §7-12 and git history).

| Version | Key decision | Result |
| --- | --- | --- |
| v9-v10 | Data cleaning (GIGO), judge input-pollution fix | single-template → real semantic prediction |
| v11-v13 | **Measurement stabilization**: 30-point gap for same config → anchor protocol | true baseline 58.6/21.3% |
| v14-v16 | Fine-tuning negative return confirmed → revert to baseline | plateau signal |
| v18 | **Expand training data** (524→979 clean, keep unobservable) | 58.6 → 69.5 (+11 points) |
| v22 | Topic-jump modeling (mis attribution: jumps to brand-new topics 8/12) | mis 14.8 → 10.2% |
| v23 | Jump candidate topics | mis 10.2 → 6.7% |
| v24 | train-only honest baseline + smoke-test feedback modeling | 65.5/8.6% (honest) |
| v25-v26 | **Question effectiveness**: stop detection + closing mode (accept + additions) | 66.7/6.3% |
| v27 | **Direction + candidate generalization** (pain-point direction + most likely specific point) | **mis 5.6% / goal-achievement 69.8** |
| v28 | **Loop closure**: autonomy auto-adjust = f(gap rate, hysteresis 3×<0.2 up / 1×>0.4 down) + per-user EIG table + parameter-free retraining | feature release; metrics remain v27 (§6) until v29 measurement |

---

## 9. Honest Limitations

- **Information-gap reactions are unpredictable**: wrong project / brand-new info / new directives — the predictor does not hard-guess; `requireExposure` covers it (fail-closed).
- **Validation set is only 12 sessions** (n=72): limited representativeness; metrics carry ±2-3 points of uncertainty.
- **Single-user validation**: per-user pipeline design; cross-user generalization awaits community data.
- **Chinese-first**: corpus is Chinese conversations; word-cloud/regex seeds lean Chinese; English users should rebuild profiles.
- **LLM modes require host-provided LLM calls** (`llm: true`): judge/predict protocol files at `docs/judge-template.md`; the host is responsible for LLM calls. The 94.4% direction reliability is measured on this path.
- **Deterministic path (no LLM)**: keyword cold start + per-user naive Bayes. It is fail-closed but weak at direction (accept degeneration, passAcc=0 in backtests) — treat it as a fast gate lane, not a high-precision predictor.
- **98% thinking-match** is a long-term roadmap goal, not a v0.1 promise.

---

## 10. License · Contributing · Docs

- **License**: MITNC-1.0 (LICENSE)
- **Docs**:
  - `DESIGN.md` — design document (four-layer intent model / gap loop / layered architecture)
  - `REQUIREMENTS.md` — requirements v0.2 (FR-01..21 / multi-role audit adjudication / YAGNI)
  - `VERIFICATION.md` — audit chain (measurement stabilization / data expansion / question effectiveness / honest metrics)
  - `IMPLEMENTATION.md` — implementation record (modules / self-checks / iteration rounds)
  - `docs/judge-template.md` — LLM judge protocol (anchors / three dims + goal achievement)
- **Contributing**: run `node demo.js` (full self-check) before opening a PR; when reporting metric changes, attach the measurement protocol annotation (anchor version / judge count / train-only).
- **Examples**: `examples/basic-host.js` (4-event host integration) / more in `examples/`.
- **中文文档**: [README.zh-CN.md](README.zh-CN.md)

---

MITNC-1.0 © Nuctori
