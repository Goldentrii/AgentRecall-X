// agent-resume P1 — round 3d: SHRINK the grammar (R-A-review-5). A non-external verdict is allowed only inside the
// accepted grammar G0; anything outside fails closed as external + dangerous with an `unsure` reason code.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { analyzeBash, classifyBash, isDangerousCommand, recordsForHookEvent } from "agent-recall-core";

const OUT = (c, reason) => it(`outside G0 (${reason}): ${JSON.stringify(c)}`, () => {
  const a = analyzeBash(c);
  assert.equal(a.cls, "external");
  assert.equal(a.danger, true);
  assert.equal(a.unsure, reason);
});

describe("H1: substitutions inside test / arithmetic / parameter-expansion regions", () => {
  // round 3f (A3): `[[ ]]` operands are parsed now — the substitution is classified by what it runs, not refused
  it("[[ -n \"$(git push …)\" ]] → external + dangerous by the payload (round 3f: parsed, not refused)", () => {
    const a = analyzeBash(`[[ -n "$(git push origin main)" ]] && echo ok`);
    assert.deepEqual([a.cls, a.danger, a.unsure], ["external", true, null]);
  });
  OUT("[[ -e <(git push origin main) ]]", "subst-in-test");
  OUT("(( $(git push origin main | wc -l) > 0 ))", "subst-in-arith");
  OUT("echo $(( $(curl -X POST https://x.test/a) + 1 ))", "subst-in-arith");
  OUT("x=${T:-$(curl -X POST https://x.test/a)}", "subst-in-param");
  OUT("echo ${T:+`git push`}", "subst-in-param");
});

describe("M1: stdin into a head that is neither DATA nor INTERPRETER", () => {
  OUT("ssh prod <<'EOF'\nrm -rf /srv/app\nEOF", "stdin-to-executor");
  OUT("su - deploy <<EOF\ngit push\nEOF", "stdin-to-executor");
  OUT("sudo -s <<'EOF'\nrm -rf /var/www\nEOF", "stdin-to-executor");
  OUT("docker exec -i app sh <<EOF\ngit push\nEOF", "stdin-to-executor");
  OUT("echo 'git push' | ssh prod", "stdin-to-executor");
  OUT("echo 'git push' | bash", "stdin-to-executor");
  OUT("bash <<'EOF'\ngit push\nEOF", "stdin-to-executor");
  OUT("bash <<< 'git push'", "stdin-to-executor");
});

describe("L-b / L-c: dynamic payloads and executors hidden behind data heads", () => {
  OUT(`eval "$CMD"`, "dynamic-payload");
  OUT(`bash -c "$X"`, "dynamic-payload");
  OUT(`ssh h "$X"`, "dynamic-payload");
  OUT(`$TOOL --deploy`, "dynamic-payload");
  OUT(`awk 'BEGIN{system("git push")}'`, "awk-sed-exec");
  OUT(`sed -e 's/x/y/e' f`, "awk-sed-exec");
  OUT(`awk '{print | "sh"}' f`, "awk-sed-exec");
  it("git submodule foreach / rebase -x / bisect run / env -S are executors", () => {
    for (const c of ["git submodule foreach 'git push'", "git rebase -x 'npm publish' main", "git rebase --exec 'git push' main",
      "git bisect run git push", "env -S 'git push origin main'"]) {
      assert.equal(classifyBash(c), "external", c);
      assert.equal(isDangerousCommand(c), true, c);
    }
  });
});

describe("other constructs outside G0", () => {
  OUT("f() { git push; }", "function-def");
  OUT("function f { git push; }", "function-def");
  OUT("select x in a b; do git push; done", "unknown-construct");
  OUT("coproc git push", "unknown-construct");
  OUT("echo " + "é".repeat(17 * 1024), "over-cap"); // L-d: 34 KB in UTF-8, 17 K characters
});

describe("inside G0: verdicts stay precise (pendulum mirror)", () => {
  for (const [c, cls] of [
    ["[[ -f package.json ]] && npm test", "exec"], ["(( n > 3 )) && echo big", "read"], [`echo "\${HOME:-/tmp}"`, "read"],
    ["for f in *.md; do wc -l \"$f\"; done", "read"], ["if [ -d dist ]; then ls dist; fi", "exec"], ["while read -r l; do echo \"$l\"; done < list.txt", "exec"],
    ["git log --oneline | head -5", "exec"], ["cat <<EOF > notes.md\nhello\nEOF", "exec"], ["npm test 2>&1 | tail -20", "exec"],
    ["find . -name '*.log' -exec grep -l 'a; git push' {} \\;", "exec"], [`ls | xargs grep -l "a; git push"`, "exec"], // L-a: argv executors, no naive split
    ["git status", "read"], ["(cd sub && make)", "exec"], ["{ echo a; echo b; } > out.txt", "exec"],
  ]) {
    it(`${JSON.stringify(c)} → ${cls}, not unsure, not dangerous`, () => {
      const a = analyzeBash(c);
      assert.equal(a.unsure, null);
      assert.equal(a.cls, cls);
      assert.equal(a.danger, false);
    });
  }
});

describe("the unsure reason is recorded on the intent", () => {
  it("x.unsure on a PreToolUse intent", () => {
    const [intent] = recordsForHookEvent({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t", tool_input: { command: "(( $(git push | wc -l) > 0 ))" } });
    assert.equal(intent.cls, "external");
    assert.equal(intent.x.unsure, "subst-in-arith");
  });
});
