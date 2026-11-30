/**
 * review-flagged-rules.test.mjs — R2-L5 (flag-only): the owner sees every flagged active rule on hosted /review
 * ("Rules flagged for review": id, text, class, rewrite hint), read-only (no new form, no new POST route), and the
 * /connect rule-health panel counts flagged rules once (never also as "Not yet surfaced").
 * Synthetic fixtures only.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, "..", "dist", "http");
const load = (f) => import(pathToFileURL(path.join(DIST, f)).href);

const dataDir = fs.mkdtempSync(path.join(tmpdir(), "ar-review-flagged-"));
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const AGENT_SPEECH = "Before re-running the sweep, let me set up the decisive isolation test so we know which flag matters.";
const FRAGMENT = "A small version is enough.";
const VERSION_PIN = "Keep it a patch: 3.4.36.";
const GOOD = "Never push without explicit approval.";

function seed(uid, project, id, rule, severity = "p1", scope, extra = {}) {
  const dir = scope === "user"
    ? path.join(dataDir, "tenants", uid, "user", "corrections")
    : path.join(dataDir, "tenants", uid, "projects", project, "corrections");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, date: "2026-10-01", severity, project: scope === "user" ? "_user" : project, rule, context: rule, tags: [],
    kind: "correction", active: true, ...(scope === "user" ? { scope: "user" } : {}), ...extra,
  }, null, 2));
}

describe("hosted /review — Rules flagged for review", () => {
  it("follow-up: each flagged item carries its recurrence_count", async () => {
    const { listTenantFlaggedRules } = await load("review.js");
    const uid = "bob-recur";
    seed(uid, "main", "2026-10-02-a", AGENT_SPEECH, "p1", undefined, { retrieved_count: 4, recurrence_count: 3 });
    const [f] = await listTenantFlaggedRules(dataDir, uid);
    assert.equal(f.recurrenceCount, 3);
  });

  it("follow-up: a flagged-list failure yields an empty list (logged), so pending approvals still load", async () => {
    const { listTenantFlaggedRulesSafe } = await load("review.js");
    const logs = [];
    // An invalid uid makes the underlying lister throw (tenantRoot refuses it).
    assert.deepEqual(await listTenantFlaggedRulesSafe(dataDir, "Bad_UID!", (m) => logs.push(m)), []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /flagged/);
  });

  it("listTenantFlaggedRules lists every flagged active rule of the account (project and user scope), nothing else", async () => {
    const { listTenantFlaggedRules } = await load("review.js");
    const uid = "alice-flag";
    seed(uid, "main", "2026-10-01-a", AGENT_SPEECH);
    seed(uid, "main", "2026-10-01-b", GOOD, "p0");
    seed(uid, "side", "2026-10-01-c", VERSION_PIN, "p0");
    seed(uid, null, "2026-10-01-d", FRAGMENT, "p1", "user");
    const flagged = await listTenantFlaggedRules(dataDir, uid);
    const byId = new Map(flagged.map((f) => [f.id, f]));
    assert.deepEqual([...byId.keys()].sort(), ["2026-10-01-a", "2026-10-01-c", "2026-10-01-d"]);
    assert.equal(byId.get("2026-10-01-a").kind, "agent_speech");
    assert.equal(byId.get("2026-10-01-a").rule, AGENT_SPEECH);
    assert.equal(byId.get("2026-10-01-a").project, "main");
    assert.equal(byId.get("2026-10-01-c").kind, "version_pinned");
    assert.equal(byId.get("2026-10-01-c").severity, "p0");
    assert.equal(byId.get("2026-10-01-d").kind, "fragment");
    assert.equal(byId.get("2026-10-01-d").scope, "user");
    for (const f of flagged) assert.ok(f.hint.length > 20, f.id);
  });

  it("an account without a tenant directory has none, and looking creates nothing", async () => {
    const { listTenantFlaggedRules } = await load("review.js");
    assert.deepEqual(await listTenantFlaggedRules(dataDir, "nobody-here"), []);
    assert.equal(fs.existsSync(path.join(dataDir, "tenants", "nobody-here")), false);
  });

  it("reviewListPage renders the section read-only, escaped, with id, text, class and hint", async () => {
    const { reviewListPage } = await load("review-pages.js");
    const evil = `"><img src=x onerror=alert(1)><script>x</script>`;
    const html = reviewListPage({
      account: "GitHub 1", uid: "alice", csrf: "tok", incomplete: 0, hidden: 0, items: [],
      flagged: [
        { id: "2026-10-01-a", scope: "project", project: "main", severity: "p1", rule: AGENT_SPEECH, kind: "agent_speech", hint: "Retract it: this is the agent's own narration.", recurrenceCount: 2 },
        { id: evil, scope: "user", project: "", severity: "p0", rule: evil, kind: "fragment", hint: evil, recurrenceCount: 0 },
      ],
    });
    assert.match(html, /<h2>Rules flagged for review<\/h2>/);
    assert.ok(html.includes(AGENT_SPEECH) && html.includes("2026-10-01-a") && html.includes("agent_speech") && html.includes("Retract it"));
    assert.ok(!html.includes("<img") && !html.includes("<script"), "flagged text is escaped");
    // Read-only: the flagged section adds no form (the page's only forms stay sign-out).
    const section = html.slice(html.indexOf("Rules flagged for review"));
    assert.ok(!section.includes("<form"), "no action forms in the flagged section");
    assert.match(html, /still delivered to your agents/i);
    assert.match(html, /recurred 2× after being shown/);
    assert.match(html, /recurred 0× after being shown/);
  });

  it("no flagged rules → no section", async () => {
    const { reviewListPage } = await load("review-pages.js");
    const html = reviewListPage({ account: "GitHub 1", uid: "alice", csrf: "tok", incomplete: 0, hidden: 0, items: [], flagged: [] });
    assert.ok(!html.includes("Rules flagged for review"));
  });
});
