/**
 * session-end-usage.test.mjs — session_end's optional `usage` input appends a "## Usage" section to the journal entry,
 * leaves the journal byte-identical when omitted, and is part of the idempotency fingerprint.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { useTempCore } from "./helpers/temp-core.mjs";

const t = useTempCore("ar-se-usage-");

const zero = { requests: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, total: 0 };
const usage = {
  session_id: "11111111-2222-3333-4444-555555555555",
  totals: { requests: 5, input: 21, cache_write: 160, cache_read: 3600, output: 100, total: 3881 },
  by_model: [{ model: "claude-opus-4", requests: 5, input: 21, cache_write: 160, cache_read: 3600, output: 100, total: 3881 }],
  by_role_model: [{ role: "orchestrator", model: "claude-opus-4", requests: 5, input: 21, cache_write: 160, cache_read: 3600, output: 100, total: 3881 }],
  cache: { prompt_tokens: 3781, cache_read_share: 0.9521, cache_write_share: 0.0423, uncached_share: 0.0056 },
};

function journalText(core, slug) {
  const dir = core.journalDir(slug);
  return fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "index.md").sort()
    .map((f) => fs.readFileSync(path.join(dir, f), "utf-8")).join("\n=====\n");
}

it("with usage: the journal gains a ## Usage section after ## Next, containing the totals", async () => {
  const { core } = t;
  const r = await core.sessionEnd({ summary: "Usage report session summary.", trajectory: "ship the report", project: "se-usage-a", usage });
  assert.equal(r.journal_written, true);
  const text = journalText(core, "se-usage-a");
  assert.match(text, /## Brief\nUsage report session summary\./);
  const next = text.indexOf("## Next");
  const use = text.indexOf("## Usage");
  assert.ok(next >= 0 && use > next, "## Usage comes after ## Next");
  assert.ok(text.slice(use).includes("3,881"));
  assert.ok(text.slice(use).includes("claude-opus-4"));
});

it("without usage: no ## Usage section and the entry is exactly what it was before this feature", async () => {
  const { core } = t;
  await core.sessionEnd({ summary: "Plain session summary text.", trajectory: "next thing", project: "se-usage-b" });
  const text = journalText(core, "se-usage-b");
  assert.ok(!text.includes("## Usage"));
  assert.match(text, /## Brief\nPlain session summary text\.\n## Next\nnext thing/);
});

it("fingerprint includes usage: an identical repeat is a no-op, different usage is a new save", async () => {
  const { core } = t, base = { summary: "Fingerprint with usage summary.", project: "se-usage-c" };
  await core.sessionEnd({ ...base, usage });
  const once = journalText(core, "se-usage-c");
  await core.sessionEnd({ ...base, usage });
  assert.equal(journalText(core, "se-usage-c"), once, "identical repeat must not write again");
  const other = { ...usage, totals: { ...usage.totals, total: 7777, input: 7777 - 3860 }, by_model: [{ ...usage.by_model[0], total: 7777, input: 7777 - 3860 }] };
  await core.sessionEnd({ ...base, usage: other });
  const twice = journalText(core, "se-usage-c");
  assert.notEqual(twice, once);
  assert.ok(twice.includes("7,777"));
});

it("an untrusted usage object cannot inject headings or structure into the journal", async () => {
  const { core } = t;
  const hostile = {
    ...usage,
    totals: zero,
    session_id: "x\n## Injected",
    by_model: [{ model: "evil\n## Injected heading | a", ...zero }],
    by_role_model: [{ role: "sub-agent", model: "m\n## Injected too", ...zero }],
  };
  await core.sessionEnd({ summary: "Hostile usage session summary.", project: "se-usage-d", usage: hostile });
  const text = journalText(core, "se-usage-d");
  assert.ok(!text.includes("## Injected"), text);
  assert.equal((text.match(/^## Usage$/gm) ?? []).length, 1);
});

it("R9: an inconsistent usage (rows do not add up to totals) is dropped with a non-fatal usage_warning; the save still succeeds", async () => {
  const { core } = t;
  const bad = { ...usage, totals: { ...usage.totals, total: usage.totals.total + 1 } };
  const r = await core.sessionEnd({ summary: "Inconsistent usage session summary.", project: "se-usage-e", usage: bad });
  assert.equal(r.success, true);
  assert.equal(r.journal_written, true);
  assert.match(r.usage_warning, /by_model rows do not add up/);
  assert.ok(!journalText(core, "se-usage-e").includes("## Usage"));
  const badRequests = { ...usage, totals: { ...usage.totals, requests: 99 } };
  const r2 = await core.sessionEnd({ summary: "Inconsistent requests session summary.", project: "se-usage-f", usage: badRequests });
  assert.ok(r2.usage_warning);
  assert.ok(!journalText(core, "se-usage-f").includes("## Usage"));
});

it("R9: a consistent usage has no usage_warning key at all, and an empty by_model is not checked", async () => {
  const { core } = t;
  const r = await core.sessionEnd({ summary: "Consistent usage session summary.", project: "se-usage-g", usage });
  assert.equal("usage_warning" in r, false);
  const none = { ...usage, by_model: [], by_role_model: [] };
  const r2 = await core.sessionEnd({ summary: "Empty by_model usage session summary.", project: "se-usage-h", usage: none });
  assert.equal("usage_warning" in r2, false);
  assert.ok(journalText(core, "se-usage-h").includes("## Usage"));
  assert.equal(core.usageIsConsistent(usage), true);
});
