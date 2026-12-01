import { it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runCli, tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";
import { ON_WINDOWS } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: Windows keeps the 3.6.1 hooks

after(cleanupTmp);
const lock = (root, f) => fs.readFileSync(path.join(root, f), "utf-8").trim();
const hook = (root, name, stdin, sid) => runCli(root, ["--project", "hsid", name], { stdin, env: sid ? { CLAUDE_CODE_SESSION_ID: sid } : {} });

it("hook-start: stdin session_id beats env; two sessions in one hour both get context", async () => {
  const root = tmpDir("ar-hsid-");
  await hook(root, "hook-start", '{"session_id":"stdin-sid"}', "env-sid");
  assert.equal(lock(root, ON_WINDOWS ? ".hook-start-lock" : ".locks/stdin-sid.start"), "stdin-sid"); // agent-resume §1.6-4: per-sid lock (Windows: 3.6.1)
  for (const s of ["sess-a", "sess-b"]) assert.match((await hook(root, "hook-start", undefined, s)).stdout, /AgentRecall — hsid/, s);
});
it("hook-end lock and hook-ambient working memory use CLAUDE_CODE_SESSION_ID", async () => {
  const root = tmpDir("ar-hsid-");
  await hook(root, "hook-end", "{}", "end-sid");
  await hook(root, "hook-ambient", JSON.stringify({ prompt: "how do I fix the checkout bug in the payment service" }), "amb-sid");
  assert.equal(lock(root, ON_WINDOWS ? ".hook-end-lock" : ".locks/end-sid.end"), "end-sid-end"); // agent-resume §1.6-4: per-sid lock (Windows: 3.6.1)
  assert.ok(fs.existsSync(path.join(root, "working-memory", "amb-sid.jsonl")));
});
it("hook-ambient: non-JSON stdin is still the prompt text; the id comes from CLAUDE_CODE_SESSION_ID", async () => {
  const root = tmpDir("ar-hsid-");
  await hook(root, "hook-ambient", "how do I fix the checkout bug in the payment service", "plain-sid");
  const wm = path.join(root, "working-memory", "plain-sid.jsonl");
  assert.ok(fs.existsSync(wm));
  assert.match(fs.readFileSync(wm, "utf-8"), /checkout bug in the payment service/);
});
it("hook-start: SessionStart source compact/clear re-injects despite the same session_id; startup stays deduped", async () => {
  const root = tmpDir("ar-hsid-");
  const start = (source) => hook(root, "hook-start", JSON.stringify({ session_id: "long-sid", source }));
  assert.match((await start("startup")).stdout, /AgentRecall — hsid/, "first start injects");
  assert.match((await start("compact")).stdout, /AgentRecall — hsid/, "compact re-injects");
  assert.equal(lock(root, ON_WINDOWS ? ".hook-start-lock" : ".locks/long-sid.start"), "long-sid", "lock is still written on compact");
  assert.match((await start("clear")).stdout, /AgentRecall — hsid/, "clear re-injects");
  assert.equal((await start("startup")).stdout, "", "same id + startup is deduped");
  assert.equal((await start("resume")).stdout, "", "same id + resume is deduped");
});
