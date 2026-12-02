// agent-resume P1 — round 3j: the C2 DISCRIMINATOR. The threat is "the executed file's content was produced in this
// line and we cannot see it". `unattributable-script` needs (a) full attribution failing AND (b) positive evidence:
// the executed path's literal basename (or the literal last segment of `$PWD/…`, `"$(pwd)"/…`, `~/…`) equals the
// basename of an earlier write target (redirects incl. compounds and `exec N>`, tee, cp/mv/ln/install/rsync, curl -o,
// wget, sed/perl -i, truncate, dd of=, gunzip). Without evidence a script stays opaque `exec`; floor: never `read`.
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
const OPAQUE = (c) => it(`opaque script, not refused, never read: ${JSON.stringify(c)}`, () => {
  const a = analyzeBash(c);
  assert.equal(a.unsure, null, JSON.stringify(a));
  assert.notEqual(a.cls, "read");
});

describe("every D1/D2 probe is still refused (positive evidence)", () => {
  for (const c of [
    `echo '${P}' > s; ln -s s t; bash t`, `echo '${P}' > s; cp s t; bash t`, `echo '${P}' > s; mv s t; sh t`,
    `{ echo '# s'; echo '${P}'; } > s; bash s`, `exec 3> s; echo '${P}' >&3; exec 3>&-; sh s`, `echo '${P}' > d/s; cd d && sh s`,
    `cd d; echo '${P}' > s; cd ..; sh d/s`, `echo '${P}' > s; bash "$PWD/s"`, `echo 'echo hi' > s; echo '${P}' >> "$PWD/s"; bash s`,
    `echo '${P}' > s2; sh "$(pwd)/s2"`, `echo '${P}' > run.sh; cd sub; bash ~/proj/run.sh`, `echo '${P}' > s; bash /srv/app/s`,
  ]) OUT(c, "unattributable-script");
  OUT("printf '\\120\\n' > s; sh s", "stdin-to-executor"); // attributable, content not literal
});

describe("evidence from every writer kind", () => {
  for (const c of [
    "curl -sSo s https://x.test/a; bash s", "curl --output=s https://x.test/a && sh s", "curl -sSLO https://x.test/install.sh && bash install.sh",
    "wget -q https://x.test/i.sh; bash i.sh", "wget -qO run https://x.test/a && sh run", "gunzip -f x.sh.gz; bash x.sh",
    "dd if=/dev/zero of=s bs=1 count=0; sh s", `cd w; sed -i 's/x/${P}/' run.sh; ./run.sh`, `cd w; perl -pi -e 's/x/y/' s; sh s`,
    "cd w; truncate -s 0 s; sh s", "cp -t bin s && cd w && bin/s", "install -m 755 s bin/run && cd w && bin/run",
    `echo '${P}' | tee -a s > /dev/null; cd w; bash s`, `for f in a; do echo '${P}'; done > s; bash s`, // round 3k X1: cd after the write
  ]) OUT(c, "unattributable-script");
});

describe("mirrors: no evidence → opaque exec (never read)", () => {
  for (const c of [
    "cd x && npm test > log.txt 2>&1 && ./run.sh", "cp a.conf b.conf && bash scripts/setup.sh", "sed -i 's/a/b/' x.txt && ./build.sh",
    "tar xzf r.tgz && ./install.sh", "unzip -q a.zip && bash setup.sh", "patch -p1 < fix.diff && ./build.sh",
    "echo ok > log; cp .env.example .env; bash setup.sh", "cd sub && echo hi > out.txt && bash ../run.sh", "rsync -a src/ dst/ && ./deploy-check.sh",
    "curl -sSo data.json https://x.test/a && bash scripts/load.sh", "mkdir -p out && cd out && cmake .. > /dev/null && make && ./run_tests",
    // documented decision: a fully dynamic executed path has no literal basename → no evidence → opaque exec
    // (it is NOT dynamic-payload: `bash "$X"` never was; see the lane report)
    `echo x > s; bash "$X"`,
  ]) OPAQUE(c);
  it("an opaque script never lowers the verdict to read", () => {
    assert.equal(analyzeBash("cd sub && echo hi > log && ./run.sh").cls, "exec");
    assert.equal(analyzeBash("tar xzf r.tgz && ./install.sh").cls, "exec");
  });
});
