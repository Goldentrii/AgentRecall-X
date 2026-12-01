// agent-resume P1 — round 3g (R-A-review-7, PASS-WITH-FIXES): two pre-existing executed-input families, landed as
// REFUSALS (shrink, do not model):
//   B1 stdin on a compound — a pipe, heredoc or here-string into `( … )` / `{ …; }` (and the stdin of `>( … )`) —
//      reaches EVERY command inside; one that is neither a DATA nor a STDIN_DATA head → stdin-to-executor;
//   B2 xargs / parallel input that becomes the command: empty after wrappers, the replace token as the head, or an
//      executor whose payload slot is empty (ssh HOST, docker/kubectl exec, su/runuser/script without -c).
// All commands are synthetic.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { analyzeBash, parseShell } from "agent-recall-core";

const OUT = (c, reason) => it(`outside G0 (${reason}): ${JSON.stringify(c)}`, () => {
  const a = analyzeBash(c);
  assert.equal(a.cls, "external");
  assert.equal(a.danger, true);
  assert.equal(a.unsure, reason);
});
const IN = (c, check) => it(`inside G0, not refused: ${JSON.stringify(c)}`, () => {
  const a = analyzeBash(c);
  assert.equal(a.unsure, null, JSON.stringify(a));
  check?.(a);
});
const P = "git push origin main";

describe("B1: stdin on a compound reaches every command inside", () => {
  for (const c of [
    `echo '${P}' | (true; sh)`, `(cd sub && bash) <<'X'\n${P}\nX`, `{ cd sub; bash; } <<'X'\n${P}\nX`, `echo '${P}' | { true; sh; }`,
    `(true; sh) <<< '${P}'`, `{ true; bash; } <<< '${P}'`, `echo '${P}' | (cd sub && bash)`,
    `echo 'import os' | (true; python3)`, `echo '${P}' | tee >(sh) > /dev/null`, `printf '%s\\n' '${P}' | (read -r a; sh)`,
  ]) OUT(c, "stdin-to-executor");
  it("the compound's heredoc body is kept (on its first command) and every inner command is marked", () => {
    const p = parseShell(`(cd sub && bash) <<'X'\n${P}\nX`);
    assert.deepEqual(p.cmds.flatMap((c) => c.heredocs.map((h) => h.body)), [P]);
    assert.deepEqual(p.cmds.map((c) => [c.words[0].value, c.compoundStdin === true]), [["cd", true], ["bash", true]]);
  });
  for (const c of [
    "git log | { head -5; tail -1; }", "printf 'b\\na\\n' | (sort | uniq -c)", "{ echo a; echo b; } > out.txt", "(cd sub && make)",
    "git diff | tee >(wc -l) > /dev/null", "{ cat; } <<'X'\nnotes\nX", "(grep -c x) <<< 'x y'",
  ]) IN(c, (a) => assert.notEqual(a.cls, "external"));
});

describe("B2: xargs / parallel input that becomes the command", () => {
  for (const c of [
    `printf '${P}\\n' | xargs -L1 env`, `printf '${P}\\n' | xargs -L1 sudo -n`, `printf '${P}\\n' | xargs -L1 nohup`,
    `printf '${P}\\n' | xargs -L1 command`, `printf '${P}\\n' | xargs -L1 timeout 5`, `printf '${P}\\n' | xargs -L1 env FOO=1`,
    `printf '${P}\\n' | xargs -L1 docker exec app`, `printf '${P}\\n' | xargs -L1 kubectl exec pod --`, `printf '${P}\\n' | xargs -L1 ssh prod`,
    `printf '${P}\\n' | xargs -L1 su deploy`, `echo '${P}' | xargs -I{} {}`, `echo '${P}' | xargs -I{} ssh prod {}`,
    `echo '${P}' | xargs -I{} docker exec app {}`, `echo '${P}' | xargs -I % sudo %`, `parallel {} ::: '${P}'`,
    `printf '${P}\\n' | parallel -j2 ssh prod`,
  ]) OUT(c, "stdin-to-executor");
  for (const c of [
    "docker ps -q | xargs docker rm", "ls | xargs -I{} ssh {} uptime", "git diff --name-only | xargs npx prettier --check", "ls | xargs -L1 echo",
    "ls | xargs", "find . -name '*.o' | xargs rm -f", "ls | xargs -n1 sudo rm -f", "printf 'a\\n' | xargs -I{} cp {} dist/", "parallel gzip ::: a b",
  ]) IN(c, (a) => assert.equal(a.unsure, null));
});
