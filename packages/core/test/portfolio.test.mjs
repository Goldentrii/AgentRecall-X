/**
 * portfolio.test.mjs — the session_start Portfolio: truthful state-card ages (stale / behind / no card), the overflow
 * tail (nothing vanishes), the compact "Other projects" variant of a named call, the split-slug hint, and the
 * never-throws error paths. Every age is computed against an injected `now` (no wall clock).
 */
import { it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useTempCore, stderrOf } from "./helpers/temp-core.mjs";

const t = useTempCore("ar-portfolio-");
const NOW = new Date("2026-12-17T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (days, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3_600_000).toISOString();
const projectsDir = () => path.join(t.root, "projects");
const recencyFile = () => path.join(t.root, "recent-sessions.jsonl");

/** A state card with `updated` set exactly (written as text: writeStateCard would stamp the wall clock). */
function card(slug, updated, { goal = `${slug} goal`, next = "" } = {}) {
  const dir = path.join(projectsDir(), slug);
  fs.mkdirSync(dir, { recursive: true });
  const body = ["---", "kind: state-card", `updated: ${updated}`, "session: s1", "---", "## Goal", goal];
  if (next) body.push("## Next", next);
  fs.writeFileSync(path.join(dir, "state-card.md"), body.join("\n") + "\n");
}
/** A recency-index entry (the project directory must exist for it to count). */
function session(slug, ts, sid = `${slug}-${ts}`) {
  fs.mkdirSync(path.join(projectsDir(), slug), { recursive: true });
  fs.appendFileSync(recencyFile(), JSON.stringify({ ts, sid, slug, title: `worked on ${slug}` }) + "\n");
}
const view = (current = "none", opts) => t.core.buildPortfolioView(current, NOW, t.core.PORTFOLIO_MAX, opts);
const full = (v, routedBy) => t.core.formatPortfolioSection(v.entries, routedBy, v.more, v.split);
const LEGEND = "  ⚠ state card may not match reality: verify before relying on it.";
const NATO = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima",
  "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango", "uniform"];

beforeEach(() => {
  fs.rmSync(projectsDir(), { recursive: true, force: true });
  fs.rmSync(recencyFile(), { force: true });
});

it("the stale threshold is one shared constant (7 days), used by formatStateSection too", () => {
  assert.equal(t.core.STATE_CARD_STALE_DAYS, 7);
  const c = { updated: ago(7), session: "s", goal: "g", next: "", open_decisions: [], blockers: [], pointers: [], last_session: "" };
  assert.match(t.core.formatStateSection({ ...c, age_days: 7 })[0], /stale: 7 d/);
  assert.doesNotMatch(t.core.formatStateSection({ ...c, age_days: 6 })[0], /stale/);
});

it("a fresh card renders byte-identical to the v3.6 line: no marker, no legend", () => {
  card("alpha", ago(1), { goal: "ship", next: "deploy" });
  card("bravo", ago(6));
  const v = view("alpha");
  assert.deepEqual(v.entries.map((e) => [e.slug, e.age_days, e.card_age_days, e.stale, e.behind]), [["alpha", 1, 1, false, false], ["bravo", 6, 6, false, false]]);
  assert.deepEqual(full(v), [
    "🗂  Portfolio (2 active projects):",
    "  - ▶ [alpha] 1d · goal: ship · next: deploy",
    "  - [bravo] 6d · goal: bravo goal",
  ]);
  assert.deepEqual(v.more, []);
});

it("a card 7+ days old is stale: `⚠ state Nd old` and one legend line", () => {
  card("alpha", ago(7));
  card("bravo", ago(30));
  const v = view();
  assert.deepEqual(v.entries.map((e) => [e.slug, e.stale, e.behind]), [["alpha", true, false], ["bravo", true, false]]);
  assert.deepEqual(full(v), [
    "🗂  Portfolio (2 active projects):",
    "  - [alpha] 7d · ⚠ state 7d old · goal: alpha goal",
    "  - [bravo] 30d · ⚠ state 30d old · goal: bravo goal",
    LEGEND,
  ]);
});

it("a session 24 h+ after the card makes it behind (N = whole days of that gap; age_days = activity); behind wins over stale", () => {
  card("alpha", ago(12));
  session("alpha", ago(2, 2)); // gap 9 d 22 h → 9d
  card("bravo", ago(1));
  const [a] = view().entries.filter((e) => e.slug === "alpha");
  assert.deepEqual([a.age_days, a.card_age_days, a.stale, a.behind, a.behind_days], [2, 12, true, true, 9]);
  assert.equal(full(view())[2], "  - [alpha] 2d · ⚠ state 9d behind activity · goal: alpha goal");
  assert.equal(full(view()).at(-1), LEGEND);
});

it("behind is an elapsed gap, not a calendar day: 23:00 → 01:00 next day is NOT behind; exactly 24 h is 1d; 60 h is 2d", () => {
  card("alpha", "2026-12-16T23:00:00.000Z");
  session("alpha", "2026-12-17T01:00:00.000Z"); // crosses midnight, 2 h gap
  card("bravo", "2026-12-15T10:00:00.000Z");
  session("bravo", "2026-12-16T10:00:00.000Z"); // exactly 24 h
  card("charlie", "2026-12-14T00:00:00.000Z");
  session("charlie", "2026-12-16T12:00:00.000Z"); // 60 h
  card("delta", "2026-12-16T10:00:00.000Z");
  session("delta", "2026-12-17T09:59:59.000Z"); // 23 h 59 m 59 s
  const by = Object.fromEntries(view().entries.map((e) => [e.slug, e]));
  assert.deepEqual([by.alpha.behind, by.alpha.behind_days, by.alpha.age_days, by.alpha.card_age_days], [false, 0, 0, 0]);
  assert.deepEqual([by.bravo.behind, by.bravo.behind_days], [true, 1]);
  assert.deepEqual([by.charlie.behind, by.charlie.behind_days], [true, 2]);
  assert.deepEqual([by.delta.behind, by.delta.behind_days], [false, 0]);
  const lines = full(view());
  assert.ok(lines.includes("  - [alpha] 0d · goal: alpha goal"), lines.join("\n"));
  assert.ok(lines.includes("  - [bravo] 1d · ⚠ state 1d behind activity · goal: bravo goal"), lines.join("\n"));
  assert.ok(lines.includes("  - [charlie] 1d · ⚠ state 2d behind activity · goal: charlie goal"), lines.join("\n"));
});

it("future-dated cards give no negative age; future-dated sessions are ignored entirely (age, order, behind)", () => {
  card("alpha", "2026-12-20T00:00:00.000Z"); // card from the future, session today
  session("alpha", ago(0, 1));
  card("bravo", ago(1));
  card("charlie", ago(3)); // a stale-free card of 3 days with a session from the future
  session("charlie", "2026-12-19T00:00:00.000Z");
  session("delta", "2026-12-18T00:00:00.000Z"); // only a future session: not active
  const v = view();
  for (const e of v.entries) {
    assert.ok(e.age_days >= 0 && e.card_age_days >= 0, JSON.stringify(e));
    assert.equal(e.behind, false, e.slug);
    assert.equal(e.stale, false, e.slug);
  }
  assert.deepEqual(v.entries.map((e) => [e.slug, e.age_days]), [["alpha", 0], ["bravo", 1], ["charlie", 3]], "the future session neither ages nor reorders charlie");
  card("echo", ago(10));
  session("echo", "2026-12-30T00:00:00.000Z");
  const echo = view().entries.find((e) => e.slug === "echo");
  assert.deepEqual([echo.age_days, echo.behind, echo.stale], [10, false, true]);
  assert.ok(full(view()).includes("  - [echo] 10d · ⚠ state 10d old · goal: echo goal"));
});

it("a garbage or unparseable recency timestamp is ignored without throwing", () => {
  card("alpha", ago(1));
  fs.mkdirSync(path.join(projectsDir(), "bravo"), { recursive: true });
  fs.appendFileSync(recencyFile(), JSON.stringify({ ts: "not-a-date", sid: "g1", slug: "bravo", title: "x" }) + "\n");
  fs.appendFileSync(recencyFile(), JSON.stringify({ ts: "", sid: "g2", slug: "alpha", title: "x" }) + "\n");
  fs.appendFileSync(recencyFile(), JSON.stringify({ ts: 12345, sid: "g3", slug: "alpha", title: "x" }) + "\n");
  const v = view();
  assert.deepEqual(v.entries.map((e) => [e.slug, e.age_days, e.behind]), [["alpha", 1, false]], "bravo has only a garbage session: not active");
});

it("recency without a card reads `no state card` (no ⚠, no legend); a card-less, session-less dir is not active", () => {
  session("alpha", ago(3));
  card("bravo", ago(1));
  fs.mkdirSync(path.join(projectsDir(), "charlie"), { recursive: true });
  const v = view();
  assert.deepEqual(v.entries.map((e) => [e.slug, e.card_age_days, e.stale, e.behind]), [["bravo", 1, false, false], ["alpha", null, false, false]]);
  assert.deepEqual(full(v), ["🗂  Portfolio (2 active projects):", "  - [bravo] 1d · goal: bravo goal", "  - [alpha] 3d · no state card"]);
});

it("past the cap nothing vanishes: a tail names the rest oldest last, and the header counts every active project", () => {
  NATO.slice(0, 9).forEach((s, i) => card(s, ago(i + 1)));
  const v = view("alpha");
  assert.equal(v.entries.length, 6);
  const tailOf = (slug, age_days) => ({ slug, age_days, stale: true, behind: false });
  assert.deepEqual(v.more, [tailOf("golf", 7), tailOf("hotel", 8), tailOf("india", 9)]);
  const lines = full(v);
  assert.equal(lines[0], "🗂  Portfolio (9 active projects):");
  assert.equal(lines[7], "  +3 more: [golf] 7d ⚠, [hotel] 8d ⚠, [india] 9d ⚠", "tail names carry ⚠ too");
  assert.deepEqual(lines.slice(8), [LEGEND], "a tail ⚠ alone triggers the legend");
  assert.deepEqual(t.core.buildPortfolio("alpha", NOW), v.entries, "buildPortfolio keeps its v3.6 shape (entries only)");
});

it("the current project stays inside the cap even when it is the oldest", () => {
  NATO.slice(0, 9).forEach((s, i) => card(s, ago(i + 1)));
  const v = view("india");
  assert.deepEqual(v.entries.map((e) => e.slug), ["alpha", "bravo", "charlie", "delta", "echo", "india"]);
  assert.deepEqual(v.more.map((m) => m.slug), ["foxtrot", "golf", "hotel"]);
});

it("the tail names at most 12 projects, then `+M`", () => {
  NATO.slice(0, 21).forEach((s, i) => card(s, ago(i + 1)));
  const v = view();
  assert.equal(v.more.length, 15);
  const lines = full(v);
  assert.equal(lines[0], "🗂  Portfolio (21 active projects):");
  const tail = lines[7];
  assert.ok(tail.startsWith("  +15 more: [golf] 7d ⚠, [hotel] 8d ⚠, "), tail);
  assert.ok(tail.endsWith(", [romeo] 18d ⚠, +3"), tail);
  assert.equal((tail.match(/\[/g) ?? []).length, 12);
});

it("compact variant: other projects only, one listing line, ⚠ on stale/behind, the legend, ≤ 400 bytes", () => {
  card("alpha", ago(0));
  card("bravo", ago(1));
  card("charlie", ago(9));
  card("delta", ago(12));
  session("delta", ago(2));
  const v = view("alpha", { othersOnly: true });
  assert.ok(!v.entries.some((e) => e.slug === "alpha"), "the named project is left out");
  const lines = t.core.formatPortfolioCompact(v.entries, v.more, v.split);
  assert.deepEqual(lines, ["🗂  Other projects (3): [bravo] 1d · [delta] 2d ⚠ · [charlie] 9d ⚠", LEGEND]);
  assert.ok(Buffer.byteLength(lines.join("\n")) <= 400);
});

it("compact variant with no other active project renders nothing", () => {
  card("alpha", ago(0));
  const v = view("alpha", { othersOnly: true });
  assert.deepEqual([v.entries, v.more], [[], []]);
  assert.deepEqual(t.core.formatPortfolioCompact(v.entries, v.more, v.split), []);
});

it("compact variant overflow: the tail joins the one line, and a crowded store is cut via the tail to stay ≤ 400 bytes", () => {
  NATO.slice(0, 9).forEach((s, i) => card(s, ago(i)));
  const v = view("alpha", { othersOnly: true });
  assert.deepEqual([v.entries.length, v.more.length], [6, 2]);
  const lines = t.core.formatPortfolioCompact(v.entries, v.more, v.split);
  assert.deepEqual(lines, ["🗂  Other projects (8): [bravo] 1d · [charlie] 2d · [delta] 3d · [echo] 4d · [foxtrot] 5d · [golf] 6d · +2 more: [hotel] 7d ⚠, [india] 8d ⚠", LEGEND]);

  // Long slugs, many projects and two split pairs: still ≤ 400 bytes and N counts everything; the split lines go first.
  fs.rmSync(projectsDir(), { recursive: true, force: true });
  const long = (i) => `a-really-long-project-name-number-${String.fromCharCode(97 + i)}${"x".repeat(10)}`;
  for (let i = 0; i < 20; i++) card(long(i), ago(i % 10));
  card("agentrecall", ago(1)); card("agentrecall-x", ago(2)); card("akada", ago(3)); card("akada-web", ago(4));
  const crowded = view(long(0), { othersOnly: true });
  const out = t.core.formatPortfolioCompact(crowded.entries, crowded.more, crowded.split);
  assert.ok(Buffer.byteLength(out.join("\n")) <= 400, `${Buffer.byteLength(out.join("\n"))} bytes:\n${out.join("\n")}`);
  assert.match(out[0], /^🗂 {2}Other projects \(23\): /);
  assert.match(out[0], /\+\d+ more/);
  assert.match(out[0], /\[a-really-long/, "names survive; the split lines were dropped before them");
  assert.equal(out.filter((l) => l.includes("possibly one project under two slugs")).length, 0);
});

it("compact budget: split lines drop before names, and a nameless count line never keeps a split line", () => {
  card("agentrecall", ago(0)); card("agentrecall-x", ago(1)); card("akada", ago(2)); card("akada-web", ago(3));
  const v = view("agentrecall", { othersOnly: true });
  const pairs = (ls) => ls.filter((l) => l.includes("possibly one project")).length;
  const roomy = t.core.formatPortfolioCompact(v.entries, v.more, v.split);
  assert.equal(pairs(roomy), 2);
  const firstLine = Buffer.byteLength(roomy[0]);
  // Room for the line and one pair: the second pair goes, every name stays.
  const onePair = t.core.formatPortfolioCompact(v.entries, v.more, v.split, Buffer.byteLength(roomy.slice(0, 2).join("\n")));
  assert.deepEqual([onePair[0], pairs(onePair)], [roomy[0], 1]);
  // Room for the line only: no pair line, every name stays.
  const noPair = t.core.formatPortfolioCompact(v.entries, v.more, v.split, firstLine);
  assert.deepEqual(noPair, [roomy[0]]);
  // Tighter still: names move into the count; no pair line may sit under a line with no names.
  for (let budget = firstLine - 1; budget >= 30; budget--) {
    const out = t.core.formatPortfolioCompact(v.entries, v.more, v.split, budget);
    assert.ok(Buffer.byteLength(out.join("\n")) <= budget, `${budget}`);
    assert.equal(pairs(out), 0, `${budget}: ${out.join(" | ")}`);
    assert.match(out[0], /^🗂 {2}Other projects \(3\): /);
  }
});

it("compact with a tiny maxBytes falls back to one valid UTF-8 line within budget", () => {
  card("alpha", ago(0)); card("bravo", ago(1)); card("charlie", ago(2));
  const v = view("alpha", { othersOnly: true });
  for (const budget of [0, 1, 2, 3, 5, 10, 25]) {
    const out = t.core.formatPortfolioCompact(v.entries, v.more, v.split, budget);
    assert.equal(out.length, 1, `${budget}`);
    assert.ok(Buffer.byteLength(out[0]) <= budget, `${budget}: ${out[0]}`);
    assert.ok(!out[0].includes("\uFFFD") && Buffer.from(out[0], "utf8").toString("utf8") === out[0], `${budget}: valid UTF-8`);
  }
  assert.equal(t.core.formatPortfolioCompact(v.entries, v.more, v.split, 11)[0], "🗂  Other", "4-byte emoji + 2 spaces + 5");
  assert.equal(t.core.formatPortfolioCompact(v.entries, v.more, v.split, 3)[0], "", "never half an emoji");
});

it("max is clamped to at least 1 (max 0 behaves as 1; a non-finite max is the default)", () => {
  card("alpha", ago(1)); card("bravo", ago(2)); card("charlie", ago(3));
  for (const max of [1, 0, -5]) {
    const v = t.core.buildPortfolioView("charlie", NOW, max);
    assert.deepEqual([v.entries.map((e) => e.slug), v.more.map((m) => m.slug)], [["charlie"], ["alpha", "bravo"]], `max ${max}: current kept`);
    const o = t.core.buildPortfolioView("charlie", NOW, max, { othersOnly: true });
    assert.deepEqual([o.entries.map((e) => e.slug), o.more.map((m) => m.slug)], [["alpha"], ["bravo"]], `max ${max}, others only`);
  }
  assert.equal(t.core.buildPortfolioView("charlie", NOW, Number.NaN).entries.length, 3);
});

it("ties on activity time are ordered by plain code-unit order", () => {
  for (const s of ["bravo", "alpha1", "alpha-2", "alpha"]) card(s, ago(1));
  assert.deepEqual(view().entries.map((e) => e.slug), ["alpha", "alpha-2", "alpha1", "bravo"]);
});

it("split-slug rule: the required matches and non-matches", () => {
  const yes = [["agentrecall", "agentrecall-x"], ["akada", "akada-web"], ["agent-recall", "agentrecall"], ["agent-recall", "agentrecall-x"], ["akada", "akada_web"]];
  const no = [["site", "sitemap"], ["tool", "toolkit"], ["novada", "novada-proxy"], ["general", "manosenergy"], ["a", "ab"], ["general", "general2"]];
  for (const [a, b] of yes) { assert.equal(t.core.looksLikeOneProject(a, b), true, `${a}/${b}`); assert.equal(t.core.looksLikeOneProject(b, a), true, `${b}/${a}`); }
  for (const [a, b] of no) { assert.equal(t.core.looksLikeOneProject(a, b), false, `${a}/${b}`); assert.equal(t.core.looksLikeOneProject(b, a), false, `${b}/${a}`); }
  assert.equal(t.core.looksLikeOneProject("akada", "akada"), false, "a slug is not split from itself");
});

it("split-slug hint still shows when one slug of the pair is past the cap, and that slug is named in the tail", () => {
  card("agentrecall", ago(0));
  NATO.slice(1, 6).forEach((s, i) => card(s, ago(i + 1)));
  card("agentrecall-x", ago(20));
  const v = view("agentrecall");
  assert.deepEqual(v.more.map((m) => m.slug), ["agentrecall-x"]);
  const lines = full(v);
  assert.equal(lines[7], "  +1 more: [agentrecall-x] 20d ⚠");
  assert.ok(lines.includes("  ⚠ possibly one project under two slugs: [agentrecall] / [agentrecall-x] — read both before trusting either state."), lines.join("\n"));
});

it("split-slug hint: one line per pair among ALL active slugs, at most 2, in both variants", () => {
  card("agentrecall", ago(0), { goal: "3.6.4 shipped everywhere" });
  card("agentrecall-x", ago(1), { goal: "next: cut the release" });
  card("agent-recall", ago(2));
  card("akada", ago(3));
  card("akada-web", ago(4));
  card("novada", ago(5));
  card("novada-proxy", ago(6));
  const v = view("agentrecall");
  assert.equal(v.split.length, 2);
  const pairLines = (lines) => lines.filter((l) => l.startsWith("  ⚠ possibly one project under two slugs: "));
  assert.deepEqual(pairLines(full(v)), [
    "  ⚠ possibly one project under two slugs: [agentrecall] / [agentrecall-x] — read both before trusting either state.",
    "  ⚠ possibly one project under two slugs: [agentrecall] / [agent-recall] — read both before trusting either state.",
  ]);
  assert.ok(!full(v).some((l) => l.includes("[novada] / [novada-proxy]")));
  // Compact: the current project is not listed, but it still counts for the hint.
  const c = view("agentrecall", { othersOnly: true });
  assert.ok(!c.entries.some((e) => e.slug === "agentrecall"));
  assert.equal(pairLines(t.core.formatPortfolioCompact(c.entries, c.more, c.split)).length, 2);
  assert.deepEqual(t.core.findSplitSlugPairs(["akada", "akada-web", "agentrecall", "agentrecall-x"], 5), [["akada", "akada-web"], ["agentrecall", "agentrecall-x"]]);
});

it("ERROR PATH: corrupt, binary and unreadable state cards and a malformed recency line never throw; invalid dirs are ignored", async () => {
  // corrupt frontmatter (no valid `updated`) + a session → active, but with no card
  fs.mkdirSync(path.join(projectsDir(), "alpha"), { recursive: true });
  fs.writeFileSync(path.join(projectsDir(), "alpha", "state-card.md"), "---\nkind: state-card\nupdated: not-a-date\n---\n## Goal\nx\n");
  session("alpha", ago(1));
  // binary content, no session → not active
  fs.mkdirSync(path.join(projectsDir(), "bravo"), { recursive: true });
  fs.writeFileSync(path.join(projectsDir(), "bravo", "state-card.md"), "---\nkind: state-card\u0000\n");
  // unreadable: state-card.md is a directory (readFileSync throws EISDIR on every OS)
  fs.mkdirSync(path.join(projectsDir(), "charlie", "state-card.md"), { recursive: true });
  session("charlie", ago(2));
  // a valid card next to them, and a malformed + a schema-less line inside the recency index
  card("delta", ago(3));
  fs.appendFileSync(recencyFile(), "{not json\n" + JSON.stringify({ slug: "delta" }) + "\n");
  session("delta", ago(0, 1));
  // invalid project dirs: `_`/dot namespaces and an invalid slug, each with a valid card and a session
  for (const bad of ["_unclaimed", ".hidden", "_private"]) { card(bad, ago(0)); session(bad, ago(0)); }

  const [v] = await stderrOf(() => view("alpha"));
  assert.deepEqual(v.entries.map((e) => [e.slug, e.card_age_days]), [["delta", 3], ["alpha", null], ["charlie", null]]);
  assert.equal(v.entries.find((e) => e.slug === "delta").behind, true);
  const [lines] = await stderrOf(() => full(v));
  assert.equal(lines[0], "🗂  Portfolio (3 active projects):");

  // a projects path that is a FILE: empty view, still no throw
  fs.rmSync(projectsDir(), { recursive: true, force: true });
  fs.writeFileSync(projectsDir(), "not a directory");
  try {
    assert.deepEqual(view(), { entries: [], more: [], split: [] });
    assert.deepEqual(t.core.formatPortfolioSection([]), []);
  } finally {
    fs.rmSync(projectsDir(), { force: true });
  }
});

it("a project merged into another is not listed under its old name; its sessions count for the project it was merged into", async () => {
  card("agentrecall-x", ago(5), { goal: "ship" });
  session("agentrecall", ago(1)); // recorded under the old name; its folder is back
  assert.deepEqual(view().split, [["agentrecall", "agentrecall-x"]], "without an alias they are two projects");
  const { core } = t;
  const aliases = path.join(t.root, core.PROJECT_ALIASES_FILE);
  fs.writeFileSync(aliases, JSON.stringify({ version: 1, aliases: { agentrecall: { to: "agentrecall-x", created: ago(2), merge_id: null } } }));
  core.resetProjectAliasCache();
  try {
    const v = view();
    assert.deepEqual(v.entries.map((e) => [e.slug, e.age_days, e.card_age_days, e.behind_days]), [["agentrecall-x", 1, 5, 4]]);
    assert.deepEqual([v.more, v.split], [[], []]);
    assert.deepEqual(view("agentrecall-x", { othersOnly: true }).entries, []);
  } finally {
    fs.rmSync(aliases, { force: true });
    core.resetProjectAliasCache();
  }
});

it("session_start: a named call carries the compact section (others only); an unnamed call keeps the full one", async () => {
  const { core } = t;
  core.writeStateCard("alpha", core.mergeStateCard({ previous: null, session: "s1", state: { goal: "ship alpha" } }).card);
  core.writeStateCard("bravo", core.mergeStateCard({ previous: null, session: "s1", state: { goal: "ship bravo" } }).card);
  const named = await core.sessionStart({ project: "alpha", mode: "cards" });
  assert.equal(named.portfolio_compact, true);
  assert.deepEqual(named.portfolio.map((e) => e.slug), ["bravo"]);
  const text = core.renderSessionStart(named);
  assert.match(text, /^🗂 {2}Other projects \(1\): \[bravo\] 0d$/m);
  assert.doesNotMatch(text, /Portfolio \(/);

  const auto = await core.sessionStart({ mode: "cards" });
  assert.equal(auto.portfolio_compact, undefined);
  assert.match(core.renderSessionStart(auto), /🗂 {2}Portfolio \(2 active projects\):/);

  // Unnamed with more active projects than the cap: the gate counts the overflow, and the header says the total.
  for (const s of NATO.slice(2, 8)) core.writeStateCard(s, core.mergeStateCard({ previous: null, session: "s1", state: { goal: `ship ${s}` } }).card);
  const crowded = await core.sessionStart({ mode: "cards" });
  assert.equal(crowded.portfolio.length + (crowded.portfolio_more?.length ?? 0), 8);
  assert.ok(crowded.portfolio_more && crowded.portfolio_more.length >= 2, JSON.stringify(crowded.portfolio_more));
  assert.match(core.renderSessionStart(crowded), /🗂 {2}Portfolio \(8 active projects\):[\s\S]*\n {2}\+\d+ more: /);
  for (const s of NATO.slice(2, 8)) fs.rmSync(path.join(projectsDir(), s), { recursive: true, force: true });

  fs.rmSync(path.join(projectsDir(), "bravo"), { recursive: true, force: true });
  const alone = await core.sessionStart({ project: "alpha", mode: "cards" });
  for (const k of ["portfolio", "portfolio_more", "portfolio_split_slugs", "portfolio_compact"]) assert.equal(k in alone, false, `${k} absent with no other project`);
});
