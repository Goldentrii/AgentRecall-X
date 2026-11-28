import { it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { renderSessionStart, sessionStartSections, sessionStartMaxBytes } from "../dist/index.js";
import { stderrOf } from "./helpers/temp-core.mjs";

const FULL = JSON.parse(fs.readFileSync(new URL("./fixtures/session-start-full-result.json", import.meta.url), "utf-8"));
const EXPECTED = fs.readFileSync(new URL("./fixtures/session-start-full-terse.txt", import.meta.url), "utf-8").replace(/\r\n/g, "\n");
const FENCE_LINE = /^⟦\/?agentrecall:memory:[0-9a-f]{16}⟧/;
const strip = (text) => text.split("\n").filter((l) => !FENCE_LINE.test(l)).join("\n") + "\n";
const nonEmpty = (r) => sessionStartSections(r).filter((s) => s.lines.some(Boolean));
const ids = (r) => nonEmpty(r).map((s) => s.id);
const UNTOUCHABLE = ["dream_health", "store_doctor", "hard_rules"];
const CARDS = {
  project: "p", mode: "cards", owner: { version: 1, body: "# Owner" }, identity: "p",
  corrections: [{ id: "c", severity: "p0", rule: "Never push." }], state: { ...FULL.state },
  insights: [], active_rooms: [], cross_project: [], recent: { today: null, yesterday: null, older_count: 0 }, recent_captures: [], watch_for: [],
  resume: null, behavior_rules: [], dream_health: null, store_doctor: null, pipeline: null, alignment: null, blind_spots: [], recognition: FULL.recognition,
};

it("full mode renders byte-for-byte what the pre-slice MCP formatTerse rendered (fence nonce lines aside); a missing mode reads as full", () => {
  assert.equal(strip(renderSessionStart(FULL, { hooklessTail: true })), EXPECTED);
});

it("the Trajectory line is dropped when the state card carries Next; nothing else moves", () => {
  const withNext = { ...FULL, state: { ...FULL.state, next: "Wire the consumer retry budget" } };
  const out = strip(renderSessionStart(withNext, { hooklessTail: true }));
  assert.ok(!out.includes("Trajectory:") && out.includes("\nNext: Wire the consumer retry budget\n"), out);
  assert.equal(out.replace("Next: Wire the consumer retry budget\n", ""), EXPECTED.replace("Trajectory: Wire the consumer retry budget and measure p95.\n", ""));
});

it("cards mode renders owner, header, hard rules and state (plus behaviour policies and the pending count when present), inside one fence, with no tail unless asked", () => {
  assert.deepEqual(ids(CARDS), ["owner", "header", "hard_rules", "state"]);
  const text = renderSessionStart(CARDS);
  const close = text.search(/⟦\/agentrecall:memory:[0-9a-f]{16}⟧/);
  assert.ok(text.startsWith("⟦agentrecall:memory:") && close > 0 && text.slice(close).trimEnd().endsWith("⟧"), "fence first and last, no tail");
  const at = ["Owner (identity card v1)", "AgentRecall — p", "⛔ HARD RULES", "[P0] Never push.", "State (updated 2026-10-31"].map((s) => text.indexOf(s));
  assert.ok(at.every((x, i) => x > 0 && (i === 0 || x > at[i - 1])), JSON.stringify(at));
  assert.doesNotMatch(text, /sessions: |Intention:|Trajectory:|💡|⏪|📓|No hooks here/);
  const withRules = { ...CARDS, behavior_rules: [{ id: "r", name: "gate", when: "a release is requested", do: "ask first", created: "", hits: 1 }], pending_corrections: { count: 2, ids: ["a", "b"] } };
  assert.deepEqual(ids(withRules), ["owner", "header", "behavior_rules", "hard_rules", "state", "pending"]);
});

it("v3.6 user rules and the advisory block: (all projects) marks, right after HARD RULES, rank 2 (droppable), +N more line", () => {
  const r = {
    ...CARDS,
    corrections: [{ id: "u", severity: "p0", rule: "Never force-push.", tier: "gate", scope: "user" }, { id: "c", severity: "p0", rule: "Never push." }],
    advisory_rules: [{ id: "a", severity: "p1", rule: "Prefer small diffs." }, { id: "b", severity: "p1", rule: "x".repeat(300), scope: "user" }],
    rules_more: 3,
  };
  assert.deepEqual(ids(r), ["owner", "header", "hard_rules", "advisory_rules", "state"]);
  assert.equal(sessionStartSections(r).find((s) => s.id === "advisory_rules").rank, 2);
  const text = strip(renderSessionStart(r));
  assert.ok(text.includes("  [P0] (all projects) Never force-push. [gate]\n  [P0] Never push.\n\n📎 Advisory rules (P1: follow unless the owner says otherwise):\n  [P1] Prefer small diffs.\n  [P1] (all projects) x"), text);
  const long = text.split("\n").find((l) => l.startsWith("  [P1] (all projects) x"));
  assert.ok(long.endsWith("…") && long.length <= "  [P1] (all projects) ".length + 161, long);
  assert.ok(text.includes("\n  … +3 more advisory rules not shown\n"));
  // Under a tight cap the advisory block goes before any rank-0 section loses a line; HARD RULES stay whole.
  const bytes = Buffer.byteLength(renderSessionStart(r));
  const capped = renderSessionStart(r, { maxBytes: bytes - 1 });
  assert.ok(!capped.includes("📎") && capped.includes("[P0] (all projects) Never force-push.") && capped.includes("State (updated"), capped);
  // No advisory field → no section lines (the pinned fixture path).
  assert.deepEqual(sessionStartSections(CARDS).find((s) => s.id === "advisory_rules").lines, []);
});

it("a bare cards payload is the header plus the empty line core sets; the full-mode header keeps the session counts", () => {
  const bare = { ...CARDS, corrections: [], empty_state: "No cards yet for p — session_end writes the state card; ar identity init creates the owner card." };
  delete bare.owner;
  delete bare.state;
  assert.deepEqual(ids(bare), ["header", "empty_state"]);
  assert.match(strip(renderSessionStart(bare)), /^AgentRecall — p\n\nNo cards yet for p — session_end writes the state card; ar identity init creates the owner card\.\n$/);
  assert.match(renderSessionStart(FULL), /AgentRecall — alpha-platform   sessions: 9   last: 2026-10-31\n/);
});

it("byte cap: whole sections go lowest priority first; untouchable sections never; the cut marker closes the fence", () => {
  const opts = { hooklessTail: true };
  const bytes = Buffer.byteLength(renderSessionStart(FULL, opts));
  assert.equal(strip(renderSessionStart(FULL, { ...opts, maxBytes: bytes })), strip(renderSessionStart(FULL, opts)), "a cap equal to the size changes nothing");
  const sections = nonEmpty(FULL), probe = (s) => s.lines.find(Boolean);
  const floor = Buffer.byteLength(renderSessionStart(FULL, { ...opts, maxBytes: 1 }));
  assert.ok(floor < bytes / 2, `floor ${floor} should be far below ${bytes}`);
  for (let cap = bytes - 1; cap > floor + 16; cap -= 53) {
    const text = renderSessionStart(FULL, { ...opts, maxBytes: cap });
    assert.ok(Buffer.byteLength(text) <= cap, `cap ${cap}: rendered ${Buffer.byteLength(text)} bytes`);
    const kept = sections.filter((s) => text.includes(probe(s)));
    const maxRank = Math.max(0, ...kept.filter((s) => s.rank > 0).map((s) => s.rank));
    for (const s of sections) {
      const mustKeep = UNTOUCHABLE.includes(s.id) || (maxRank > 0 && (s.rank === 0 || s.rank < maxRank));
      if (mustKeep) assert.ok(kept.includes(s), `cap ${cap}: ${s.id} (rank ${s.rank}) missing while rank ${maxRank} is kept`);
    }
    assert.match(text, /\n… session_start payload cut to \d+ bytes \(set AGENT_RECALL_SESSION_START_MAX_BYTES to change\)\n⟦\/agentrecall:memory:/);
  }
  const tiny = renderSessionStart(FULL, { ...opts, maxBytes: 1 });
  for (const line of ["🔴 dream cron", "🩺 store-doctor", "⛔ HARD RULES (always follow, no exceptions):", "[P0] Never push, publish or version-bump without an explicit yes. [gate]", "[P1] Prefer modifying an existing module over a new one. [nudge]", "Owner (identity card v3)", "AgentRecall — alpha-platform", "… session_start payload cut; diagnostics and HARD RULES alone exceed 1 bytes"]) assert.ok(tiny.includes(line), `tiny cap lost: ${line}`);
  assert.doesNotMatch(tiny, /Languages: reply|State \(updated|Goal: Ship|⚠ Watch|Intention:|cut to 1 bytes/);
  assert.ok(tiny.includes("No hooks here: call session_end"), "the unfenced tail is guidance, never cut");
});

it("once only rank-0 sections remain, state lines go before the owner body, and the owner header never goes", () => {
  const bytes = Buffer.byteLength(renderSessionStart(CARDS));
  const first = renderSessionStart(CARDS, { maxBytes: bytes - 1 });
  assert.ok(first.includes("# Owner") && !first.includes("Last session: 2026-10-31 — Wrote the spec and plan; baseline green."), first);
  assert.match(first, /payload cut to \d+ bytes/);
  for (let cap = bytes - 1; cap > 0; cap -= 7) {
    const text = renderSessionStart(CARDS, { maxBytes: cap });
    assert.ok(!(text.includes("State (updated") && !text.includes("# Owner")), `cap ${cap}: owner body cut while state lines remain`);
    assert.ok(text.includes("Owner (identity card v1)") && text.includes("[P0] Never push."), `cap ${cap}: owner header or hard rules lost`);
  }
});

it("the cap counts UTF-8 bytes: an 800-char CJK owner body trips a cap an 800-char ASCII body fits", () => {
  const mk = (body) => ({ ...CARDS, owner: { version: 1, body } });
  assert.ok(!renderSessionStart(mk("a".repeat(800)), { maxBytes: 1700 }).includes("payload cut"));
  assert.ok(renderSessionStart(mk("字".repeat(800)), { maxBytes: 1700 }).includes("payload cut"));
});

it("sessionStartMaxBytes: env override from 1024 up, otherwise the 16384 default with one stderr line per distinct bad value", async () => {
  const env = (v) => ({ AGENT_RECALL_SESSION_START_MAX_BYTES: v });
  assert.deepEqual([sessionStartMaxBytes({}), sessionStartMaxBytes(env("4096")), sessionStartMaxBytes(env("1024"))], [16384, 4096, 1024]);
  const [values, warnings] = await stderrOf(() => ["lots", "0", "1000", "1000"].map((v) => sessionStartMaxBytes(env(v))), "AGENT_RECALL_SESSION_START_MAX_BYTES");
  assert.deepEqual([values, warnings], [[16384, 16384, 16384, 16384], 3]);
});

it("preamble goes before the fence, extraLines inside it in full mode only, the hookless tail and the A/B tag after it (tag opt-out for hooks)", () => {
  const text = renderSessionStart(FULL, { preamble: ["⚠️ AgentRecall: 1 hook failure (24h)"], extraLines: ["🔍 Pre-loaded semantic context:", "   [journal] x"], hooklessTail: true });
  assert.ok(text.startsWith("⚠️ AgentRecall: 1 hook failure (24h)\n⟦agentrecall:memory:"), text.slice(0, 120));
  const close = text.search(/⟦\/agentrecall:memory:[0-9a-f]{16}⟧/);
  assert.ok(text.indexOf("🔍 Pre-loaded semantic context:") < close && text.indexOf("No hooks here: call session_end") > close && text.indexOf("[ab:on]") > close);
  assert.ok(!renderSessionStart(CARDS, { extraLines: ["🔍 Pre-loaded semantic context:"] }).includes("🔍"), "extra lines are a full-mode affordance");
  assert.equal((text.match(/⟦agentrecall:memory:[0-9a-f]{16}⟧/g) ?? []).length, 1, "exactly one fence");
  assert.ok(!renderSessionStart(FULL, { abTag: false }).includes("[ab:"), "hook-start opts out of the A/B tag it never printed");
});

it("cutHint replaces the env-var advice in both cut markers (hook mode: the reader cannot set the server's env)", () => {
  const hint = "hook context limit; call recall() for more";
  const bytes = Buffer.byteLength(renderSessionStart(CARDS));
  const cut = renderSessionStart(CARDS, { maxBytes: bytes - 1, cutHint: hint });
  assert.match(cut, new RegExp(`… session_start payload cut to ${bytes - 1} bytes \\(${hint.replace(/[()]/g, "\\$&")}\\)\\n⟦/agentrecall:memory:`));
  assert.doesNotMatch(cut, /AGENT_RECALL_SESSION_START_MAX_BYTES/);
  const over = renderSessionStart(CARDS, { maxBytes: 1, cutHint: hint });
  assert.ok(over.includes(`… session_start payload cut; diagnostics and HARD RULES alone exceed 1 bytes (${hint})`), over);
  assert.doesNotMatch(over, /AGENT_RECALL_SESSION_START_MAX_BYTES/);
  // default unchanged
  assert.match(renderSessionStart(CARDS, { maxBytes: bytes - 1 }), /\(set AGENT_RECALL_SESSION_START_MAX_BYTES to change\)/);
});

it("hardRulesOverflow (hook mode only): when HARD RULES alone exceed the cap, the lowest-ranked P0 lines go first, the text fits, and the count not shown is printed after the fence; default never drops a P0", () => {
  const rules = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, severity: "p0", rule: `Rule ${String(i).padStart(2, "0")}: ${"keep the release checklist honest and complete ".repeat(6).trim()}` }));
  const many = { ...CARDS, corrections: rules };
  const cap = 4096;
  // default: P0 completeness beats the budget (unchanged)
  const def = renderSessionStart(many, { maxBytes: cap });
  assert.ok(Buffer.byteLength(def) > cap);
  for (const r of rules) assert.ok(def.includes(r.rule), r.id);
  assert.match(def, /diagnostics and HARD RULES alone exceed 4096 bytes/);

  let seen;
  const out = renderSessionStart(many, { maxBytes: cap, preamble: ["NOTE"], hardRulesOverflow: (n) => { seen = n; return `+${n} HARD RULES not shown`; } });
  assert.ok(Buffer.byteLength(out) <= cap, `${Buffer.byteLength(out)} bytes`);
  const shown = rules.filter((r) => out.includes(r.rule));
  assert.ok(shown.length > 0 && shown.length < rules.length, `${shown.length} shown`);
  assert.deepEqual(shown, rules.slice(0, shown.length), "ranked order kept: the highest-ranked P0s are the ones shown");
  assert.equal(seen, rules.length - shown.length);
  const lines = out.split("\n");
  const close = lines.findIndex((l) => /^⟦\/agentrecall:memory:[0-9a-f]{16}⟧$/.test(l));
  assert.ok(close > 0, "fence closed");
  assert.equal(lines[close + 1], `+${seen} HARD RULES not shown`, "the overflow line is AgentRecall's own text, right after the fence");
  assert.equal(lines[0], "NOTE");
  assert.ok(out.includes("⛔ HARD RULES (always follow, no exceptions):"));
  assert.match(lines[close - 1], /^… session_start payload cut to 4096 bytes/);
  assert.ok(!out.includes("Goal:"), "the state card is cut before any P0");
  // fits without cutting a P0 → no overflow line, no callback
  seen = undefined;
  const small = renderSessionStart(CARDS, { maxBytes: cap, hardRulesOverflow: (n) => { seen = n; return `+${n}`; } });
  assert.equal(strip(small), strip(renderSessionStart(CARDS, { maxBytes: cap })));
  assert.equal(seen, undefined);
});

it("measure 'chars' (hook mode) caps by text.length and says 'characters'; onCut fires exactly when something was cut; bytes stay the default", () => {
  const han = (n) => "记忆规则发布检查清单".repeat(Math.ceil(n / 10)).slice(0, n);
  const big = { ...CARDS, state: { ...CARDS.state, pointers: Array.from({ length: 30 }, () => han(120)) } };
  const cap = 2000;
  let cuts = 0;
  const chars = renderSessionStart(big, { maxBytes: cap, measure: "chars", onCut: () => { cuts++; } });
  assert.ok(chars.length <= cap && chars.length > cap - 200, `${chars.length} chars`);
  assert.ok(Buffer.byteLength(chars) > cap, "bytes are not the measure");
  assert.match(chars, /… session_start payload cut to 2000 characters/);
  assert.equal(cuts, 1);
  const bytes = renderSessionStart(big, { maxBytes: cap, onCut: () => { cuts++; } });
  assert.ok(Buffer.byteLength(bytes) <= cap);
  assert.match(bytes, /… session_start payload cut to 2000 bytes/);
  assert.equal(cuts, 2);
  renderSessionStart(CARDS, { maxBytes: 16_384, onCut: () => { cuts++; } });
  assert.equal(cuts, 2, "no cut, no callback");
});
