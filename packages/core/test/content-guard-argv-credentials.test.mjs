// The argv credential rows of the secret scrubber (content-guard: ARGV_CREDENTIAL_ROWS in SECRET_VALUE_PATTERNS).
// Added by the agent-resume work (lane A, fix rounds 1 and 3: M9, N5) but NOT resume-only: every platform scrubs with
// them, the Windows 3.6.1 path included (archive, card, working memory). So these run everywhere (seam review 4 LOW-1;
// moved out of the POSIX-only agent-resume files unchanged).
import { it, describe } from "node:test";
import assert from "node:assert/strict";
import { scrubForCloud, scrubSecretsStrict } from "agent-recall-core";

describe("M9: argv credentials are scrubbed (class rows)", () => {
  const PW = "Hx" + "9k2Lq" + "zz";
  const cases = [`mysql -uroot -p${PW} db`, `psql --password=${PW} -h db`, `curl -u alice:${PW} https://x.test`, `PGPASSWORD=${PW} psql -h db`,
    `redis-cli -h r -a ${PW} ping`, `docker login -u bob -p ${PW} registry.test`, `mysqldump --password ${PW} db`];
  for (const c of cases) {
    it(`scrubForCloud: ${c.replace(PW, "<pw>")}`, () => assert.ok(!scrubForCloud(c).includes(PW), scrubForCloud(c)));
    it(`scrubSecretsStrict jsonl: ${c.replace(PW, "<pw>")}`, () => assert.ok(!scrubSecretsStrict(JSON.stringify({ command: c }), "jsonl").content.includes(PW)));
  }
  it("no false positives on ordinary flags", () => {
    for (const c of ["mkdir -p src/x", "docker login --password-stdin", "curl -u https://x.test", "grep -a foo", "ls -p"]) assert.equal(scrubForCloud(c), c);
  });
});

describe("N5: argv credential rows — tighter", () => {
  const PW = "Hx" + "9k2Lq" + "zz";
  for (const c of [`sshpass -p ${PW} ssh host`, `kubectl create secret generic s --from-literal=password=${PW}`, `az login -u bob -p ${PW}`, `htpasswd -b .htpasswd bob ${PW}`]) {
    it(`scrubbed: ${c.replace(PW, "<pw>")}`, () => assert.ok(!scrubForCloud(c).includes(PW), scrubForCloud(c)));
  }
  for (const c of ["docker run -u 1000:1000 img", "podman run --user 0:0 img", "mysql --password -h db", "psql --password --host db"]) {
    it(`kept: ${c}`, () => assert.equal(scrubForCloud(c), c));
  }
});

describe("M9 rows stay linear on long runs", () => {
  for (const [name, s] of [["mysql run", "mysql ".repeat(200_000)], ["redis-cli run", "redis-cli -a".repeat(100_000)], ["--password run", "--password=" + "b".repeat(1_000_000)], ["-u run", " -u a:".repeat(150_000)]]) {
    it(name, () => { const t0 = Date.now(); scrubSecretsStrict(s, "jsonl"); assert.ok(Date.now() - t0 < 4000, `${Date.now() - t0} ms`); });
  }
});
