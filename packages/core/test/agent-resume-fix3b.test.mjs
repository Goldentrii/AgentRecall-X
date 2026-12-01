// agent-resume P1 — fix round 3, coordinator additions: quote-aware segments(), stable exports for lane G's
// effect-key, more MCP write verbs. Red-first.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import {
  segments, headAndRest, innerCommands, commandsDeep, DEPLOY_SCRIPT_RES, classifyAction, isDangerousCommand, sideEffectToolMatcher,
} from "agent-recall-core";

describe("quote-aware segments + stable exports + more MCP write verbs (coordinator round-3 additions)", () => {
  it("segments: curl 'https://x/?a=1&b=2' → 1 segment", () => assert.deepEqual(segments("curl 'https://x/?a=1&b=2'"), ["curl 'https://x/?a=1&b=2'"]));
  it(`segments: echo "a;b" | grep a → 2 segments`, () => assert.deepEqual(segments(`echo "a;b" | grep a`), [`echo "a;b"`, "grep a"]));
  it("segments: unbalanced quote → fail-closed (whole string is one segment, classified by the strictest class)", () => {
    assert.deepEqual(segments("echo 'a; rm -rf /"), ["echo 'a; rm -rf /"]);
    assert.equal(classifyAction("Bash", { command: "echo 'a; rm -rf /" }).cls, "external");
    assert.equal(isDangerousCommand("echo 'a; rm -rf /"), true);
  });
  it("segments: redirections 2>&1 / &> are not separators; $( ) and backticks run even inside double quotes", () => {
    assert.deepEqual(segments("make build 2>&1 | tee log"), ["make build 2>&1", "tee log"]);
    assert.equal(isDangerousCommand(`echo "$(git push origin main)"`), true);
    assert.equal(isDangerousCommand("echo '$(git push origin main)'"), false, "single quotes: literal text");
  });
  it("quoted URL with & keeps the curl classification intact", () => {
    assert.equal(classifyAction("Bash", { command: "curl 'https://x.test/?a=1&b=2'" }).externalRead, true);
    assert.equal(classifyAction("Bash", { command: "curl -X POST 'https://x.test/?a=1&b=2'" }).externalRead, false);
  });
  it("stable named exports for lane G (segments, headAndRest, innerCommands, commandsDeep, DEPLOY_SCRIPT_RES)", () => {
    assert.deepEqual(headAndRest("git push origin"), ["git", " push origin"]);
    assert.deepEqual(innerCommands("bash -c 'git push'"), ["git push"]);
    assert.ok(commandsDeep("timeout 5 bash -c 'npm publish'").includes("npm publish"));
    assert.ok(Array.isArray(DEPLOY_SCRIPT_RES) && DEPLOY_SCRIPT_RES.some((re) => re.test("./deploy.sh")));
  });
  it("new write verbs (charge, pay, refund, order, purchase, notify, email, sms, message, tweet, invoice) make a read-verb tool a side effect", () => {
    const re = new RegExp(sideEffectToolMatcher());
    for (const t of ["get_then_charge", "list_and_notify", "search_and_email", "get_or_refund", "find_and_message", "read_and_tweet", "query_invoice", "list_order", "get_pay_link", "fetch_and_sms", "lookup_purchase"]) {
      assert.ok(re.test(`mcp__x__${t}`), t);
    }
  });
});
