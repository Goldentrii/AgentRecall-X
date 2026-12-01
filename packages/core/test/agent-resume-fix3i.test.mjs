// agent-resume P1 — round 3i (R-A-review-9: D1/D2 HIGH in C2, D3 MED): C2 becomes FAIL-CLOSED.
//   Content is used only when the whole line is attributable (tracked literal writes to literal paths, no untracked
//   writer, no compound redirect, no `exec N>`, no cwd change, literal executed path, handled escapes only); otherwise
//   a script run after any write is refused as `unattributable-script`. Floor: a script execution is never `read`.
//   D3: an executor's payload inherits the shared stdin of a keyword compound.
// All commands are synthetic.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { analyzeBash } from "agent-recall-core";

const P = "git push origin main";
const OUT = (c, reason) => it(`refused (${reason}): ${JSON.stringify(c)}`, () => {
  const a = analyzeBash(c);
  assert.equal(a.cls, "external");
  assert.equal(a.danger, true);
  assert.equal(a.unsure, reason);
});
const IN = (c, check) => it(`not refused: ${JSON.stringify(c)}`, () => {
  const a = analyzeBash(c);
  assert.equal(a.unsure, null, JSON.stringify(a));
  check?.(a);
});

describe("D1/D2: a script run after a write C2 cannot attribute → unattributable-script", () => {
  for (const c of [
    `echo 'echo hi' > s; echo '${P}' >> "$PWD/s"; bash s`, `echo '${P}' > s; bash "$PWD/s"`, `echo '${P}' > s2; sh "$(pwd)/s2"`,
    `echo '${P}' > s; ln -s s t; bash t`, `echo '${P}' > s; cp s t; bash t`, `echo '${P}' > s; mv s t; sh t`,
    `{ echo '# s'; echo '${P}'; } > s; bash s`, `(echo '${P}') > s; sh s`, `exec 3> s; echo '${P}' >&3; exec 3>&-; sh s`,
    `echo '${P}' > d/s; cd d && sh s`, `cd d; echo '${P}' > s; cd -; sh d/s`, `echo '${P}' > s; bash /srv/app/s`,
    "curl -sSo s https://x.test/a; bash s", "curl --output s https://x.test/a && sh s", "wget -q https://x.test/i.sh; bash i.sh",
    `echo x > s; sed -i 's/x/${P}/' s; bash s`, // 3j: tar / an unrelated cp are opaque (no evidence): fix3j mirrors
    `for f in a; do echo '${P}'; done > s; bash s`, `echo '${P}' > s; pushd . >/dev/null; source s`,
  ]) OUT(c, "unattributable-script");
});

describe("D1: content with escapes outside \\n \\t \\r \\\\ is not literal → refused", () => {
  for (const c of ["printf '\\120\\n' > s; sh s", `printf '${P}\\x0a' > s; sh s`, `printf '%b' '${P}\\0' > s; sh s`, "echo 'ls\\nwhoami' > s; bash s"]) {
    OUT(c, "stdin-to-executor");
  }
  it("%s arguments are not escape-processed; %b with handled escapes is", () => {
    assert.equal(analyzeBash(`printf '%s\\n' '${P}' > s; sh s`).cls, "external");
    assert.equal(analyzeBash(`printf '%b' '${P}\\n' > s; sh s`).cls, "external");
    assert.equal(analyzeBash("printf '%s\\n' 'ls' > s; sh s").unsure, null);
  });
});

describe("attributable lines still use the content; floor = exec", () => {
  for (const [c, cls] of [
    [`echo '${P}' > s; bash s`, "external"], [`cat > s.sh <<'X'\n${P}\nX\nbash s.sh`, "external"],
    ["echo 'ls' > s; bash s", "exec"], ["echo 'git status' > s; bash s", "exec"], ["printf 'ls\\n' > s; . ./s", "exec"],
    ["cat > s.sh <<'X'\nls\nX\nchmod +x s.sh && ./s.sh", "exec"],
  ]) IN(c, (a) => assert.equal(a.cls, cls));
  it("floor: a script execution is never read (single read-only content)", () => {
    for (const c of ["echo 'ls' > s; bash s", "printf 'cat a\\n' > s; sh < s"]) assert.notEqual(analyzeBash(c).cls, "read");
  });
});

describe("mirrors: no write before the script, or the write is unrelated and attributable", () => {
  for (const c of ["echo hi > log.txt; bash scripts/build.sh", "npm run build > build.log 2>&1 && bash scripts/deploy.sh",
    "bash scripts/build.sh > out.log", "cd sub && bash run.sh", "cp a b; ls", "bash -c 'echo hi' > out.txt",
    "make 2>/dev/null; bash scripts/check.sh", "{ echo a; } > /dev/null; bash run.sh", "exec 3>&-; bash run.sh"]) IN(c, (a) => assert.notEqual(a.cls, "external"));
});

describe("D3: executor payloads inherit a keyword compound's stdin", () => {
  for (const c of [
    `printf 'x\\n${P}\\n' | while read -r l; do eval sh; done`, `printf 'x\\n${P}\\n' | while read -r l; do sh -c sh; done`,
    `printf 'x\\n${P}\\n' | while read -r l; do bash -c 'exec sh'; done`, `printf 'x\\n${P}\\n' | while read -r l; do env -S 'sh'; done`,
    `printf 'x\\n${P}\\n' | while read -r l; do su -c sh; done`, `printf 'x\\n${P}\\n' | while read -r l; do ssh prod sh; done`,
    `while read -r l; do kubectl exec -i pod -- sh -c sh; done < cmds.txt`,
  ]) OUT(c, "stdin-to-executor");
  for (const c of ["printf 'a\\n' | while read -r l; do eval \"echo hi\"; done", "printf 'a\\n' | while read -r l; do sh -c 'echo hi'; done",
    "printf 'a\\n' | while read -r l; do docker exec app sh; done", "printf 'a\\n' | while read -r l; do xargs -n1 echo; done"]) IN(c, (a) => assert.notEqual(a.cls, "external"));
});
