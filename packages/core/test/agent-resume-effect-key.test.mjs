// agent-resume SPEC §2.6 修订 #26 / ADV-G2-redesign fix item 3: effectKey(tool, input, cwd) → {ek, row, g2, target}.
// ek = what the action does to the remote (wrappers, flag order, quoting and cosmetic keys do not change it);
// g2 = the row's strength from its OWN table (block / context / read / none), default block.
import { after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { effectKey, EFFECT_STRENGTH, EFFECT_ROWS, shellWords, setRoot, resetRoot, ingestHookEvent, readActionLog, readActionMeta, actionHashKey, classifyAction, sideEffectToolMatcher, isHttpClientTool,
  SESSION_TOOL_RE, isLifecycleSessionTool, lifecycleSessionToolSource, sidHasEnded } from "agent-recall-core";

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const U = "https://api.example.test/v1/deploy";
const bash = (command, cwd) => effectKey("Bash", { command }, { cwd });
const ekOf = (command, cwd) => bash(command, cwd).ek;

/** A fake repo whose HEAD we control through .git files only (the effect key must not spawn git). */
function fakeRepo(sha) {
  const r = tmp("ar-ek-repo-");
  fs.mkdirSync(path.join(r, ".git", "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(r, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(r, ".git", "refs", "heads", "main"), sha + "\n");
  return r;
}

describe("strength column", () => {
  it("every row has a strength from the table; unknown rows default to block", () => {
    for (const row of EFFECT_ROWS) assert.match(EFFECT_STRENGTH[row] ?? "missing", /^(block|context|read|none)$/, row);
    assert.equal(bash("frobnicate --host db.example.test").g2, "block", "unknown external Bash → block");
  });
});

describe("curl tokenizer (item 3)", () => {
  it("effect-key: curl -sX POST U ≡ curl -X POST -s U", () => {
    assert.equal(ekOf(`curl -sX POST ${U}`), ekOf(`curl -X POST -s ${U}`));
    assert.equal(ekOf(`curl -sX POST ${U}`), ekOf(`curl --request=POST --silent '${U}'`));
    assert.equal(ekOf(`curl -XPOST ${U}`), ekOf(`curl -X POST ${U}`));
    assert.equal(bash(`curl -sX POST ${U}`).g2, "block");
  });
  it("effect-key: curl -fsSd '{}' U → block", () => {
    const k = bash(`curl -fsSd '{}' ${U}`);
    assert.equal(k.g2, "block");
    assert.equal(k.row, "curl-write");
    assert.equal(k.ek, ekOf(`curl -f -s -S -d '{}' ${U}`));
  });
  it("effect-key: curl -d@b.json / -Fx=@f → block", () => {
    assert.equal(bash(`curl -d@b.json ${U}`).g2, "block");
    assert.equal(bash(`curl -Fx=@f ${U}`).g2, "block");
    assert.equal(bash(`curl -T file.bin ${U}`).g2, "block");
    assert.equal(bash(`curl --json '{"a":1}' ${U}`).g2, "block");
  });
  it("body and path are part of the key; headers are not", () => {
    assert.notEqual(ekOf(`curl -d a=1 ${U}`), ekOf(`curl -d a=2 ${U}`));
    assert.notEqual(ekOf(`curl -X POST ${U}`), ekOf(`curl -X POST ${U}/other`));
    assert.equal(ekOf(`curl -X POST -H 'Authorization: Bearer x1' ${U}`), ekOf(`curl -X POST -H 'Authorization: Bearer y2' ${U}`));
    assert.equal(ekOf(`curl -X POST '${U}?b=2&a=1'`), ekOf(`curl -X POST '${U}?a=1&b=2'`), "query sorted");
  });
  it("GET stays read with the origin as target, also with a quoted & in the URL; -G -d is a GET", () => {
    const g = bash(`curl -sS '${U}?a=1&b=2'`);
    assert.equal(g.g2, "read");
    assert.equal(g.row, "curl-read");
    assert.equal(g.target, bash(`curl https://api.example.test/status`).target, "target = origin, any path");
    assert.notEqual(g.target, bash(`curl https://other.example.test/status`).target);
    assert.equal(bash(`curl -G -d q=1 ${U}`).g2, "read");
    assert.equal(bash(`curl -I ${U}`).g2, "read");
  });
  it("effect-key: unbalanced-quote curl → block; command substitution → block; unknown flag → block", () => {
    assert.equal(bash(`curl -X GET '${U}`).g2, "block");
    assert.equal(bash(`curl -d "$(cat body.json)" ${U}`).g2, "block");
    assert.equal(bash(`curl --frobnicate ${U}`).g2, "block");
    assert.equal(bash(`curl -K cfg.txt ${U}`).g2, "block", "config file may carry data → fail closed");
  });
});

describe("normalizer: wrappers (item 3)", () => {
  it("effect-key: cd r && env X=1 bash -c 'curl -X POST U' ≡ curl -X POST U", () => {
    assert.equal(ekOf(`cd r && env X=1 bash -c 'curl -X POST ${U}'`), ekOf(`curl -X POST ${U}`));
    assert.equal(ekOf(`sudo curl -X POST ${U}`), ekOf(`curl -X POST ${U}`));
    assert.equal(ekOf(`timeout 30 curl -X POST ${U}`), ekOf(`curl -X POST ${U}`));
  });
  it("property: wrapper/flag-order perturbations keep ek", () => {
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const base = ekOf(`curl -X POST -d 'v=1' ${U}`);
    const methods = ["-X POST", "-XPOST", "--request POST", "--request=POST"];
    const quiet = [[], ["-s"], ["-s", "-S"], ["-sS"], ["-f", "-s", "-S"], ["-fsS"], ["--silent", "--show-error"]];
    const urls = [U, `'${U}'`, `"${U}"`];
    const bodies = ["-d 'v=1'", "-d v=1", "--data v=1", "--data=v=1", "-dv=1"];
    const wraps = [(c) => c, (c) => `cd repo && ${c}`, (c) => `env X=1 ${c}`, (c) => `sudo ${c}`, (c) => `timeout 60 ${c}`, (c) => `bash -c '${c.replace(/'/g, "\"")}'`,
      // review-5 LOW-4: every prefix wrapper of lane A's WRAPPERS table (+ xargs, an executor)
      (c) => `nohup ${c}`, (c) => `nice -n 5 ${c}`, (c) => `time ${c}`, (c) => `command ${c}`, (c) => `stdbuf -oL ${c}`, (c) => `xargs ${c}`,
      (c) => `nice -n 5 timeout 10 nohup ${c}`];
    for (let i = 0; i < 300; i++) {
      const parts = [methods[rnd(4)], ...quiet[rnd(quiet.length)], bodies[rnd(bodies.length)]];
      for (let j = parts.length - 1; j > 0; j--) { const k = rnd(j + 1); [parts[j], parts[k]] = [parts[k], parts[j]]; }
      const cmd = wraps[rnd(wraps.length)](`curl ${parts.join(" ")} ${urls[rnd(urls.length)]}`);
      assert.equal(ekOf(cmd), base, cmd);
    }
  });
});

describe("rows (item 3)", () => {
  it("effect-key: mcp__a__x({}) ≠ mcp__b__y({})", () => {
    assert.notEqual(effectKey("mcp__a__x", {}).ek, effectKey("mcp__b__y", {}).ek);
    assert.notEqual(effectKey("mcp__a__x", {}).target, effectKey("mcp__b__x", {}).target, "target = server");
  });
  it("effect-key: mcp__websearch__web_search → context; mcp__x__charge_card → block", () => {
    assert.equal(effectKey("mcp__websearch__web_search", { q: "x" }).g2, "context");
    assert.equal(effectKey("mcp__x__charge_card", { amount: 1 }).g2, "block");
    assert.equal(effectKey("mcp__x__refund_payment", {}).g2, "block");
    assert.equal(effectKey("mcp__x__frobnicate", {}).g2, "block", "unrecognised MCP name → block");
    assert.equal(effectKey("mcp__srv__list_issues", {}).g2, "read");
    assert.equal(effectKey("mcp__agent-recall__session_start", { release: true }).g2, "none", "AgentRecall lifecycle");
    assert.equal(effectKey("mcp__agent-recall-hosted__check", {}).g2, "none");
  });
  it("effect-key: ssh vm 'npm test' → none; ssh keeps the host in the key", () => {
    assert.equal(bash(`ssh vm 'cd r && npm test'`).g2, "none");
    assert.equal(bash(`ssh -i k vm 'npm test'`).g2, "none");
    assert.equal(bash(`ssh vm 'curl -X POST ${U}'`).g2, "block");
    assert.notEqual(ekOf(`ssh vm 'curl -X POST ${U}'`), ekOf(`ssh other 'curl -X POST ${U}'`));
  });
  it("effect-key: ./deploy.sh ek changes with HEAD (read from .git files)", () => {
    const r1 = fakeRepo("a".repeat(40)), r2 = fakeRepo("b".repeat(40));
    const k1 = bash("./deploy.sh prod", r1), k2 = bash("./deploy.sh prod", r2);
    assert.equal(k1.g2, "block");
    assert.equal(k1.row, "deploy");
    assert.notEqual(k1.ek, k2.ek);
    assert.equal(bash("./deploy.sh prod", r1).ek, k1.ek);
    assert.equal(bash("cd sub && ./deploy.sh prod", r1).ek, k1.ek, "cd prefix stripped");
  });
  it("effect-key: git push / npm publish → context; fetch/pull/ls-remote → read with the remote as target", () => {
    assert.equal(bash("git push origin main").g2, "context");
    assert.equal(bash("npm publish").g2, "context");
    assert.equal(bash("cargo publish").g2, "context");
    assert.equal(bash("git fetch origin").g2, "read");
    assert.equal(bash("git -C x pull --rebase").g2, "read");
    assert.equal(bash("git ls-remote origin").target, bash("git fetch origin").target);
    assert.equal(bash("git push origin main").target, bash("git fetch origin").target, "push target = its remote");
  });
  it("effect-key: psql -c 'select 1' → external_read; writes → block", () => {
    assert.equal(bash("psql -h db.example.test -c 'select 1'").g2, "read");
    assert.equal(bash("psql -c 'SHOW search_path; EXPLAIN SELECT 1'").g2, "read");
    assert.equal(bash("psql -c 'delete from t'").g2, "block");
    assert.equal(bash("psql -c 'select 1; update t set a=1'").g2, "block");
    assert.equal(bash("echo 'select 1' | psql").g2, "block", "SQL not visible → fail closed");
  });
  it("messaging, payment, declarative apply, gh, cloud", () => {
    assert.equal(bash("himalaya send < mail.eml").g2, "block");
    assert.equal(bash("stripe charges create --amount 100").g2, "block");
    assert.equal(bash("kubectl apply -f k8s/").g2, "context");
    assert.equal(bash("kubectl rollout restart deploy/web").g2, "block");
    assert.equal(bash("kubectl get pods").g2, "read");
    assert.equal(bash("terraform apply -auto-approve").g2, "context");
    assert.equal(bash("gh issue create -t x").g2, "block");
    assert.equal(bash("gh pr view 3").g2, "read");
    assert.equal(bash("aws lambda invoke --function-name f out.json").g2, "block");
    assert.equal(bash("aws s3 ls").g2, "read", "review-2 H4: s3 ls is a read");
    assert.equal(bash("aws s3 cp a s3://b/a").g2, "block", "any other unknown aws op stays block (fail closed)");
    assert.equal(bash("aws ec2 describe-instances").g2, "read");
    assert.equal(bash("scp a.txt vm:/tmp/").g2, "context");
  });
  it("local commands and tests are not G2 subjects; their ek still identifies the inner command", () => {
    assert.equal(bash("npm test").g2, "none");
    assert.equal(bash("make build").g2, "none");
    assert.equal(ekOf("cd r && node scripts/job.mjs --n 1"), ekOf("node scripts/job.mjs --n 1"));
    assert.equal(bash("cd r && node scripts/job.mjs --n 1").needle, "node scripts/job.mjs --n 1");
  });
  it("WebFetch: GET → read with origin target; other methods → block", () => {
    assert.equal(effectKey("WebFetch", { url: `${U}?a=1`, prompt: "x" }).g2, "read");
    assert.equal(effectKey("WebFetch", { url: U, method: "POST" }).g2, "block");
  });
  it("ek and target never carry plaintext (HMAC under the given key)", () => {
    const key = Buffer.alloc(32, 7);
    const k = effectKey("Bash", { command: `curl -X POST ${U}` }, { key });
    assert.match(k.ek, /^[a-z0-9-]+:[0-9a-f]{16}$/);
    assert.match(k.target, /^[0-9a-f]{16}$/);
    assert.notEqual(k.ek, effectKey("Bash", { command: `curl -X POST ${U}` }, { key: Buffer.alloc(32, 8) }).ek);
  });
});

describe("shell words (argv for the curl/http/SQL parsers)", () => {
  it("argv of one segment: quotes removed, escapes applied; flags unbalanced quotes and substitutions", () => {
    assert.deepEqual(shellWords(`curl -d '{"a": 1}' "x y" z\\ w`).words, ["curl", "-d", '{"a": 1}', "x y", "z w"]);
    assert.equal(shellWords(`curl 'abc`).balanced, false);
    assert.equal(shellWords(`curl "$(cat x)"`).dynamic, true);
    assert.equal(shellWords(`curl '$(literal)'`).dynamic, false);
  });
});

describe("records carry ek / tgt (item 4)", () => {
  it("record: intent/result/fail share ek; curl GET intent carries target origin", () => {
    const root = tmp("ar-ek-root-"), cwd = tmp("ar-ek-wd-");
    setRoot(root);
    try {
      const base = { session_id: "s-ek", cwd, tool_name: "Bash" };
      const post = { command: `cd ${cwd} && curl -sX POST ${U}`, description: "deploy" };
      ingestHookEvent({ ...base, hook_event_name: "PreToolUse", tool_use_id: "t1", tool_input: post }, { event: "PreToolUse", noHostLookup: true });
      ingestHookEvent({ ...base, hook_event_name: "PostToolUse", tool_use_id: "t1", tool_input: post, tool_response: { stdout: "ok" } }, { noHostLookup: true });
      ingestHookEvent({ ...base, hook_event_name: "PreToolUse", tool_use_id: "t2", tool_input: post }, { event: "PreToolUse", noHostLookup: true });
      ingestHookEvent({ ...base, hook_event_name: "PostToolUseFailure", tool_use_id: "t2", tool_input: post, error: "Exit code 28\ncurl: (28) timeout" }, { noHostLookup: true });
      const get = { command: `curl -s ${U}/status` };
      ingestHookEvent({ ...base, hook_event_name: "PreToolUse", tool_use_id: "t3", tool_input: get }, { event: "PreToolUse", noHostLookup: true });
      const recs = readActionLog("s-ek").records;
      const by = (ev, id) => recs.find((r) => r.ev === ev && r.tool_use_id === id);
      const ek = by("intent", "t1").ek;
      assert.match(ek, /^curl-write:[0-9a-f]{16}$/);
      assert.equal(by("result", "t1").ek, ek);
      assert.equal(by("intent", "t2").ek, ek);
      assert.equal(by("fail", "t2").ek, ek);
      assert.equal(ek, effectKey("Bash", { command: `curl -X POST -s ${U}` }, { cwd, key: actionHashKey() }).ek, "same key as an unwrapped, reordered call");
      assert.equal(by("intent", "t1").tgt, undefined, "tgt only on external_read records");
      assert.equal(by("intent", "t3").tgt, effectKey("Bash", get, { key: actionHashKey() }).target);
      assert.match(by("intent", "t3").tgt, /^[0-9a-f]{16}$/);
      // the success lands in meta.effects (item 11); the later timeout of the same ek does not replace it
      // (review-2 MED: one entry per ek, a success is never downgraded to outcome-unknown)
      const eff = readActionMeta("s-ek").effects;
      assert.deepEqual(eff.map((e) => [e.ek, e.row, e.u ?? 0]), [[ek, "curl-write", 0]]);
    } finally { resetRoot(); }
  });
});

// ── R-G-review-2 (delta review of dff7666): red tests per finding ────────────────────────────────────────
describe("review-2 H1 — ssh: an unknown remote command is a remote effect", () => {
  it("ssh prod 'sudo systemctl restart api' → block; ssh vm 'cat log' → none; ssh vm 'npm test' → none", () => {
    const k = bash("ssh prod 'sudo systemctl restart api'");
    assert.equal(k.g2, "block");
    assert.equal(k.row, "remote-unknown");
    assert.equal(bash("ssh vm 'cat log'").g2, "none");
    assert.equal(bash("ssh vm 'npm test'").g2, "none");
    assert.notEqual(k.target, null, "target = the ssh host");
    assert.equal(k.ek, ekOf("ssh  prod  'systemctl restart api'"), "sudo + spacing do not change the key");
    assert.notEqual(k.ek, ekOf("ssh other 'sudo systemctl restart api'"));
  });
});

describe("review-2 H2 — redirections are not URLs", () => {
  it("curl/wget/http keys ignore 2>&1, >/dev/null, > out.json, 2>&1 | tail -3", () => {
    const base = ekOf(`curl -sS -X POST ${U} -d v=1`);
    for (const r of [" 2>&1", " >/dev/null", " > out.json", " 2>&1 | tail -3", " 2>/dev/null", " >> log.txt"]) assert.equal(ekOf(`curl -sS -X POST ${U} -d v=1${r}`), base, r);
    assert.equal(ekOf(`wget -q ${U} -O - 2>&1`), ekOf(`wget -q ${U} -O -`));
    assert.equal(ekOf(`http POST ${U} v=1 > out.json`), ekOf(`http POST ${U} v=1`));
    assert.equal(bash(`curl -s ${U} > out.json`).g2, "read");
    assert.notEqual(ekOf(`curl -X POST -d '<a>1</a>' ${U}`), ekOf(`curl -X POST -d '<a>2</a>' ${U}`), "a quoted < > body is data, not a redirection");
  });
  it("property: redirections join the wrapper/flag-order perturbations", () => {
    let seed = 11;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const base = ekOf(`curl -X POST -d 'v=1' ${U}`);
    const reds = ["", " 2>&1", " >/dev/null", " > out.json", " 2>&1 | tail -3", " 2>/dev/null >out.txt"];
    const mids = ["", "2>&1 ", ">/dev/null "];
    for (let i = 0; i < 120; i++) {
      const cmd = `curl ${mids[rnd(3)]}-X POST ${["-s ", "-sS ", ""][rnd(3)]}-d 'v=1' ${U}${reds[rnd(reds.length)]}`;
      assert.equal(ekOf(cmd), base, cmd);
    }
  });
});

describe("review-2 H3 — text-keyed block rows are keyed on argv", () => {
  let seed = 5;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const shuffle = (a) => { const b = [...a]; for (let j = b.length - 1; j > 0; j--) { const k = rnd(j + 1); [b[j], b[k]] = [b[k], b[j]]; } return b; };
  const q = (s) => (/\s|[{}]/.test(s) ? [`'${s}'`, `"${s}"`][rnd(2)] : [s, `'${s}'`, `"${s}"`][rnd(3)]); // values with spaces stay quoted
  const REDIRS = ["", " 2>&1", " > out.json", " 2>&1 | tail -20", " >/dev/null 2>&1", " >> run.log"]; // review-3 HIGH-1
  const prop = (name, head, pairs, positionals, negative) => it(`property: ${name} — flag order, aliases, quoting, redirections keep ek; a changed value does not`, () => {
    const render = (ps) => `${head} ${positionals.join(" ")} ${shuffle(ps).map(([f, v]) => `${f[rnd(f.length)]} ${q(v)}`).join(" ")}${REDIRS[rnd(REDIRS.length)]}`.replace(/\s+/g, " ");
    const base = ekOf(render(pairs));
    for (let i = 0; i < 40; i++) assert.equal(ekOf(render(pairs)), base);
    assert.notEqual(ekOf(render(negative)), base);
    assert.equal(bash(render(pairs)).g2, "block");
  });
  prop("gh issue create", "gh issue create", [[["-t", "--title"], "Deploy broke"], [["-b", "--body"], "see log"], [["-R", "--repo"], "o/r"]], [], [[["-t"], "Deploy broke!"], [["-b"], "see log"], [["-R"], "o/r"]]);
  prop("stripe charges create", "stripe charges create", [[["--amount"], "100"], [["--currency"], "usd"], [["--customer"], "cus_1"]], [], [[["--amount"], "200"], [["--currency"], "usd"], [["--customer"], "cus_1"]]);
  prop("himalaya message send", "himalaya message send", [[["--account", "-a"], "work"], [["--folder", "-f"], "Sent"]], [], [[["--account"], "home"], [["--folder"], "Sent"]]);
  prop("kubectl rollout restart", "kubectl rollout restart", [[["-n", "--namespace"], "prod"]], ["deploy/web"], [[["-n"], "staging"]]);
  prop("helm rollback", "helm rollback", [[["-n", "--namespace"], "prod"], [["--wait"], "true"]], ["web", "3"], [[["-n"], "prod"], [["--wait"], "false"]]);
  prop("aws lambda invoke", "aws lambda invoke", [[["--function-name"], "f"], [["--payload"], "{}"]], ["out.json"], [[["--function-name"], "g"], [["--payload"], "{}"]]);
  prop("remote-unknown", "frobnicate", [[["--host"], "db.example.test"], [["--mode"], "fast"]], ["run"], [[["--host"], "db.example.test"], [["--mode"], "slow"]]);
  it("deploy rows keyed on argv (+ HEAD)", () => {
    assert.equal(ekOf("./deploy.sh  --env prod --tag v1"), ekOf("./deploy.sh --tag v1 --env  prod"));
    assert.equal(ekOf("./deploy.sh --env prod 2>&1 | tail -20"), ekOf("./deploy.sh --env prod"), "review-3 HIGH-1");
    assert.equal(ekOf("gh issue create -t X 2>&1"), ekOf("gh issue create -t X"));
    assert.equal(ekOf("stripe charges create --amount 100 > out.json"), ekOf("stripe charges create --amount 100"));
    assert.notEqual(ekOf("./deploy.sh --env prod"), ekOf("./deploy.sh --env staging"));
  });
  it("SQL write: case, whitespace and the trailing ; do not change the key; literals do", () => {
    assert.equal(ekOf("psql -c 'INSERT INTO t VALUES (1)'"), ekOf("psql -c 'insert  into t values (1);'"));
    assert.notEqual(ekOf("psql -c \"insert into t values ('A')\""), ekOf("psql -c \"insert into t values ('B')\""));
    assert.notEqual(ekOf("psql -c \"insert into t values ('A')\""), ekOf("psql -c \"insert into t values ('a')\""), "string literals keep their case");
  });
});

describe("review-2 H4 — read / idempotent rows", () => {
  it("common reads are not block", () => {
    for (const c of ["gh status", "gh auth status", "kubectl rollout status deploy/web", "kubectl config current-context", "kubectl config use-context prod",
      "terraform init", "terraform plan", "terraform validate", "aws s3 ls", "aws --profile p --region eu-central-1 s3 ls s3://b", "aws --profile p ec2 describe-instances",
      "docker login ghcr.io", "stripe charges list --limit 3", "stripe customers retrieve cus_1", "himalaya envelope list", "himalaya message read 3"]) {
      assert.notEqual(bash(c).g2, "block", c);
    }
    assert.equal(bash("aws --profile p s3 rm s3://b/k").g2, "block", "a mutating op after global flags stays block");
  });
  it("stripe reads verify stripe writes (same target)", () => {
    assert.equal(bash("stripe charges list").g2, "read");
    assert.equal(bash("stripe charges list").target, bash("stripe charges create --amount 100").target);
  });
  it("LOW a: gcloud/az read only from the command path, never from a flag value", () => {
    assert.equal(bash("gcloud compute instances list --project p").g2, "read");
    assert.equal(bash("gcloud --project p compute instances describe vm1").g2, "read");
    assert.equal(bash("gcloud pubsub topics publish t --message list").g2, "block");
    assert.equal(bash("az vm show -g rg -n vm1").g2, "read");
  });
  it("LOW d: terraform apply -replace and kubectl create job recreate → block", () => {
    assert.equal(bash("terraform apply -replace=aws_instance.web").g2, "block");
    assert.equal(bash("kubectl create job once --from=cronjob/nightly").g2, "block");
    assert.equal(bash("terraform apply").g2, "context");
    assert.equal(bash("kubectl create configmap c --from-file=x").g2, "context");
  });
});

describe("review-2 MED — SELECT with side effects", () => {
  it("SELECT calling a function outside the pure allowlist, or SELECT … INTO → sql-write", () => {
    for (const s of ["select cron.schedule('j', '* * * * *', 'x')", "select nextval('seq')", "select setval('seq', 1)", "select pg_notify('c', 'x')", "select * into t2 from t"]) {
      assert.equal(bash(`psql -c "${s}"`).g2, "block", s);
    }
    for (const s of ["select count(*) from t", "select lower(name), now() from users where id in (1,2)", "select coalesce(a, 0) from t", "select 'nextval(x)' from t"]) {
      assert.equal(bash(`psql -c "${s}"`).g2, "read", s);
    }
  });
});

describe("review-2 MED — no usable key", () => {
  it("key: null → `<row>:no-key`, no target; an omitted key (pure use) still hashes", () => {
    const k = effectKey("Bash", { command: `curl -X POST ${U}` }, { key: null });
    assert.equal(k.ek, "curl-write:no-key");
    assert.equal(k.target, null);
    assert.equal(effectKey("Bash", { command: `curl ${U}` }, { key: null }).target, null);
    assert.match(effectKey("Bash", { command: `curl -X POST ${U}` }).ek, /^curl-write:[0-9a-f]{16}$/);
  });
});

describe("review-2 LOW b — curl -A and the --data-raw/--data-binary aliases", () => {
  it("-A takes an argument; --data-raw / --data-binary key like -d", () => {
    assert.equal(bash(`curl -A 'agent/1' ${U}`).g2, "read");
    assert.equal(ekOf(`curl -X POST --data-raw v=1 ${U}`), ekOf(`curl -X POST -d v=1 ${U}`));
    assert.equal(ekOf(`curl -X POST --data-binary v=1 ${U}`), ekOf(`curl -X POST -d v=1 ${U}`));
  });
});

// ── R-G-review-3: red tests (each row change with its mirror) ───────────────────────────────────────────
describe("review-3 HIGH-2 — ssh-wrapped reads and builds (mirror of H1)", () => {
  it("diagnostics and builds under ssh do NOT block", () => {
    for (const c of ["ssh devbox 'docker ps'", "ssh devbox 'systemctl status app'", "ssh devbox 'journalctl -u app -n 50'",
      "ssh devbox 'uptime'", "ssh devbox 'free -h'", "ssh devbox 'docker logs app --tail 50'", "ssh vm 'nvidia-smi'",
      "ssh vm 'ps aux'", "ssh vm 'top -b -n1'", "ssh vm 'uname -a'", "ssh vm 'git -C r status'", "ssh vm 'systemctl is-active app'"]) {
      assert.equal(bash(c).g2, "none", c);
    }
    for (const c of ["ssh devbox 'cd x && npm run build'", "ssh vm 'make'", "ssh vm 'cargo build --release'", "ssh vm 'pip install -r requirements.txt'", "ssh vm 'pnpm install'"]) {
      assert.equal(bash(c).g2, "context", c);
    }
  });
  it("mirror: real remote effects under ssh STILL block", () => {
    for (const c of ["ssh prod 'sudo systemctl restart api'", "ssh prod 'docker compose up -d'", "ssh prod 'python manage.py send_reminders'",
      "ssh prod 'docker rm -f app'", "ssh vm 'pip install requests'", "ssh vm 'systemctl stop app'"]) {
      assert.equal(bash(c).g2, "block", c);
    }
    assert.equal(bash("ssh vm 'make deploy'").row, "deploy");
  });
  it("gh search <kind> → read; mirror: gh issue create stays block", () => {
    assert.equal(bash("gh search issues bug --repo o/r").g2, "read");
    assert.equal(bash("gh search prs --author me").g2, "read");
    assert.equal(bash("gh issue create -t x").g2, "block");
  });
});

describe("review-3 MED-1 — kubectl config: only real reads verify", () => {
  it("view/current-context/get-* → read (target kube); other config subcommands → local, no target", () => {
    for (const c of ["kubectl config view", "kubectl config current-context", "kubectl config get-contexts", "kubectl config get-clusters", "kubectl config get-users"]) {
      const k = bash(c); assert.equal(k.g2, "read", c); assert.notEqual(k.target, null, c);
    }
    for (const c of ["kubectl config use-context prod", "kubectl config set-context dev --namespace x", "kubectl config delete-context old"]) {
      const k = bash(c); assert.equal(k.g2, "none", c); assert.equal(k.target, null, c);
    }
  });
});

describe("review-3 LOWs", () => {
  it("gh aliases per subcommand: api -f = --raw-field, -F = --field; repo create -d = --description", () => {
    assert.equal(ekOf("gh api repos/o/r/issues -F x=1"), ekOf("gh api repos/o/r/issues --field x=1"));
    assert.equal(ekOf("gh api repos/o/r/issues -f x=1"), ekOf("gh api repos/o/r/issues --raw-field x=1"));
    assert.notEqual(ekOf("gh api repos/o/r/issues -f x=1"), ekOf("gh api repos/o/r/issues --field x=1"), "mirror: raw vs typed field differ");
    assert.equal(ekOf("gh repo create o/r -d 'my repo' --private"), ekOf("gh repo create o/r --description 'my repo' --private"));
    assert.equal(ekOf("gh pr create --draft -t T -b B"), ekOf("gh pr create -t T --draft -b B"), "pr create: --draft is a boolean");
  });
  it("boolean flags never eat the next positional (gh, helm)", () => {
    assert.equal(ekOf("helm upgrade --install --wait web ./chart -n prod"), ekOf("helm upgrade web ./chart --install --wait -n prod"));
    assert.equal(ekOf("gh pr merge --squash --delete-branch 12"), ekOf("gh pr merge 12 --squash --delete-branch"));
    assert.notEqual(ekOf("gh pr merge --squash 12"), ekOf("gh pr merge --squash 13"), "mirror: the PR number is still in the key");
  });
  it("normalizeSql preserves double-quoted identifiers and $$ bodies; mirror: keywords still fold", () => {
    assert.notEqual(ekOf('psql -c \'insert into "Users" values (1)\''), ekOf('psql -c \'insert into "users" values (1)\''));
    assert.notEqual(ekOf("psql -c 'do $$ BEGIN PERFORM 1; END $$'"), ekOf("psql -c 'do $$ begin perform 1; end $$'"));
    assert.equal(ekOf('psql -c \'INSERT INTO "Users" VALUES (1)\''), ekOf('psql -c \'insert  into "Users" values (1);\''));
  });
  it("terraform init -migrate-state / -force-copy → mutate; mirror: init / init -upgrade stay read", () => {
    assert.equal(bash("terraform init -migrate-state").g2, "block");
    assert.equal(bash("terraform init -force-copy").g2, "block");
    assert.equal(bash("terraform init").g2, "read");
    assert.equal(bash("terraform init -upgrade").g2, "read");
  });
});

// ── post lane-A-final items (on d18fcb2) ─────────────────────────────────────────────────────────────────
describe("G-D27 — lines outside lane A's grammar G0 (x.unsure)", () => {
  it("an unsure line is block row `unsure`, keyed on the normalized line", () => {
    // fixtures are lines lane A's G0 really refuses (unknown-construct, function-def, stdin-to-executor, subst-in-param/arith)
    for (const c of [`case $x in a) curl -X POST ${U};; esac`, "f() { ./deploy.sh; }; f", "echo './deploy.sh prod' | bash",
      `echo "\${V:-$(curl -X POST ${U})}"`, `echo $(( $(curl -X POST ${U} | wc -c) + 1 ))`]) {
      const k = bash(c);
      assert.equal(k.row, "unsure", c);
      assert.equal(k.g2, "block", c);
    }
    assert.equal(ekOf("case  $x  in a) ./x;; esac"), ekOf("case $x in a) ./x;; esac"), "whitespace normalized");
    assert.notEqual(ekOf("case $x in a) ./x;; esac"), ekOf("case $x in b) ./x;; esac"), "any text change is another key");
  });
  it("mirror: an unsure line whose leaves are all reads → none", () => {
    assert.equal(bash('echo "${V:-$(cat VERSION)}"').g2, "none");
    assert.equal(bash('echo "${V:-$(git status --porcelain)}" && echo ok').g2, "none");
    assert.equal(bash("echo $(( $(cat n) + 1 ))").g2, "none");
  });
});

describe("one curl-write definition — A's externalRead derived from effectKey", () => {
  it("bundled / attached write flags are never external_read; mirror: GETs, fetch, gh view still are", () => {
    for (const c of [`curl -sX POST ${U}`, `curl -fsSd '{}' ${U}`, `curl -d@b.json ${U}`, `curl -Fx=@f ${U}`, `curl -XPOST ${U}`]) {
      assert.equal(classifyAction("Bash", { command: c }).externalRead, false, c);
    }
    for (const c of [`curl -s ${U}`, `curl -sS '${U}?a=1&b=2'`, `curl -G -d q=1 ${U}`, "git fetch origin", "gh pr view 3"]) {
      assert.equal(classifyAction("Bash", { command: c }).externalRead, true, c);
    }
  });
});

describe("rows lane A treated as external_read stay read after the swap (mirror: writes stay writes)", () => {
  it("npm view/info, pip index versions, cargo search, git clone → read; mirror: publish → context, git push → context", () => {
    // (pnpm/yarn info are registry reads for effect-key too, but lane A's class table does not class them external)
    for (const c of ["npm view agent-recall-mcp version", "npm info react", "pip index versions requests", "cargo search serde", "git clone https://github.com/o/r.git"]) {
      assert.equal(bash(c).g2, "read", c);
      assert.equal(classifyAction("Bash", { command: c }).externalRead, true, c);
    }
    assert.equal(bash("npm publish").g2, "context");
    assert.equal(bash("git push origin main").g2, "context");
    assert.equal(classifyAction("Bash", { command: "npm publish" }).externalRead, false);
  });
});

describe("input-aware MCP rows", () => {
  it("SQL-bearing input: INSERT / DELETE / impure SELECT → block; mirror: a pure SELECT → read", () => {
    assert.equal(effectKey("mcp__postgres__query", { sql: "INSERT INTO t VALUES (1)" }).g2, "block");
    assert.equal(effectKey("mcp__mysql__mysql_query", { query: "delete from t" }).g2, "block");
    assert.equal(effectKey("mcp__postgres__query", { sql: "select nextval('s')" }).g2, "block");
    assert.equal(effectKey("mcp__postgres__query", { sql: "select count(*) from t" }).g2, "read");
    assert.equal(classifyAction("mcp__postgres__query", { sql: "INSERT INTO t VALUES (1)" }).externalRead, false);
    assert.equal(classifyAction("mcp__postgres__query", { sql: "select 1" }).externalRead, true);
  });
  it("a non-GET method or a body → block; mirror: a GET without body keeps the name rule", () => {
    assert.equal(effectKey("mcp__web__fetch_url", { url: U, method: "POST" }).g2, "block");
    assert.equal(effectKey("mcp__web__fetch_url", { url: U, body: "{}" }).g2, "block");
    assert.notEqual(effectKey("mcp__web__fetch_url", { url: U, method: "GET" }).g2, "block");
    assert.notEqual(effectKey("mcp__web__fetch_url", { url: U }).g2, "block");
  });
  it("the PreToolUse matcher includes SQL-capable MCP tools; mirror: plain read tools stay out", () => {
    const re = new RegExp(sideEffectToolMatcher());
    assert.ok(re.test("mcp__postgres__query"), "query can carry SQL → the hook must fire");
    assert.ok(re.test("mcp__mysql__mysql_query"));
    assert.ok(!re.test("mcp__srv__list_issues"));
    assert.ok(!re.test("mcp__srv__get_file"));
  });
});

// ── R-G-review-4: red tests, mirrors in both directions ───────────────────────────────────────────────────
describe("review-4 HIGH — the MCP input never downgrades a write-named tool", () => {
  it("write-named tools + a pure SELECT stay block", () => {
    assert.equal(effectKey("mcp__x__create_report", { query: "select 1" }).g2, "block");
    assert.equal(effectKey("mcp__bigquery__create_table_from_query", { query: "SELECT * FROM t" }).g2, "block");
    assert.equal(effectKey("mcp__x__schedule_query", { sql: "select now()" }).g2, "block");
  });
  it("mirror: a generic executor (execute/exec/run/query) + a pure SELECT → read; + INSERT → block", () => {
    assert.equal(effectKey("mcp__db__execute_sql", { sql: "SELECT 1" }).g2, "read");
    assert.equal(effectKey("mcp__postgres__run_query", { query: "select count(*) from t" }).g2, "read");
    assert.equal(effectKey("mcp__db__execute_sql", { sql: "INSERT INTO t VALUES (1)" }).g2, "block");
  });
});

describe("review-4 LOW — `query` is SQL only for a SQL-named tool or server", () => {
  it("search text that looks like SQL is not a write; mirror: a SQL server's query key still is", () => {
    assert.notEqual(effectKey("mcp__websearch__web_search", { query: "create table of contents for my essay" }).g2, "block");
    assert.notEqual(effectKey("mcp__docs__search_docs", { query: "copy paste examples" }).g2, "block");
    assert.equal(effectKey("mcp__bigquery__run_query", { query: "INSERT INTO t VALUES (1)" }).g2, "block");
    assert.equal(effectKey("mcp__postgres__query", { query: "delete from t" }).g2, "block");
    assert.equal(effectKey("mcp__x__whatever", { sql: "delete from t" }).g2, "block", "an explicit sql key is always SQL");
  });
});

describe("review-4 MED-1 — HTTP-client MCP names reach PreToolUse", () => {
  it("fetch*/http*/request*/*_request are in the side-effect matcher; mirror: plain read tools stay out", () => {
    const re = new RegExp(sideEffectToolMatcher());
    for (const t of ["mcp__web__fetch_url", "mcp__http__fetch", "mcp__web__http_get", "mcp__api__request", "mcp__x__make_request"]) assert.ok(re.test(t), t);
    for (const t of ["mcp__srv__list_issues", "mcp__srv__get_file", "mcp__docs__search_docs", "mcp__srv__read_page"]) assert.ok(!re.test(t), t);
  });
});

describe("review-4 MED-2 — ssh: output redirections and tee are effects; narrower read rows", () => {
  it("writes through > / >> / tee under ssh → block", () => {
    assert.equal(bash(`ssh vm "echo x >> ~/.bashrc"`).g2, "block");
    assert.equal(bash("ssh vm 'cat > /etc/app.conf'").g2, "block");
    assert.equal(bash("ssh vm 'echo y | tee -a /etc/hosts'").g2, "block");
    assert.equal(bash("ssh vm 'git branch -D old'").g2, "block");
    assert.equal(bash("ssh vm 'journalctl --vacuum-time=2d'").g2, "block");
  });
  it("mirror: reads under ssh stay none (incl. redirects to /dev/null and fd dups)", () => {
    for (const c of ["ssh vm 'cat log'", "ssh vm 'systemctl status app 2>&1'", "ssh vm 'cat log >/dev/null 2>&1'", "ssh vm 'git branch'", "ssh vm 'git branch --list'", "ssh vm 'journalctl -u app -n 50'"]) {
      assert.equal(bash(c).g2, "none", c);
    }
  });
});

describe("review-4 LOW — the dead x.xr field is gone", () => {
  it("an external_read intent carries tgt, not x.xr", () => {
    const root = tmp("ar-ek-xr-"), cwd = tmp("ar-ek-xr-wd-");
    setRoot(root);
    try {
      ingestHookEvent({ session_id: "s-xr", cwd, tool_name: "Bash", hook_event_name: "PreToolUse", tool_use_id: "t1", tool_input: { command: `curl -s ${U}` } }, { event: "PreToolUse", noHostLookup: true });
      const r = readActionLog("s-xr").records.find((x) => x.ev === "intent");
      assert.equal(r.x?.xr, undefined);
      assert.match(r.tgt, /^[0-9a-f]{16}$/);
    } finally { resetRoot(); }
  });
});

// ── R-G-review-5 LOWs: red tests, mirrors in both directions ───────────────────────────────────────────────────
describe("review-5 LOW-1 — an HTTP-client GET/HEAD without a body is a read (and a verify)", () => {
  it("fetch_url / fetch / http_get / request with a url, GET or HEAD or no method, no body → read", () => {
    assert.equal(effectKey("mcp__web__fetch_url", { url: U }).g2, "read");
    assert.equal(effectKey("mcp__web__fetch_url", { url: U, method: "HEAD" }).g2, "read");
    assert.equal(effectKey("mcp__http__fetch", { url: U, method: "get" }).g2, "read");
    assert.equal(effectKey("mcp__web__http_get", { url: U }).g2, "read");
    assert.equal(effectKey("mcp__api__request", { url: U, method: "GET" }).g2, "read");
  });
  it("mirror: a body / data, a non-GET method, no url, or a write verb in the name → never read", () => {
    assert.equal(effectKey("mcp__web__fetch_url", { url: U, method: "POST" }).g2, "block");
    assert.equal(effectKey("mcp__web__fetch_url", { url: U, body: "{}" }).g2, "block");
    assert.notEqual(effectKey("mcp__web__fetch_url", { url: U, data: { a: 1 } }).g2, "read");
    assert.notEqual(effectKey("mcp__web__fetch_url", { url: U, json: { a: 1 } }).g2, "read");
    assert.equal(effectKey("mcp__api__request", { url: U, method: "DELETE" }).g2, "block");
    assert.equal(effectKey("mcp__api__send_request", { url: U, method: "GET" }).g2, "block", "send is a write verb, not a generic executor");
    assert.notEqual(effectKey("mcp__github__request_review", { pull_number: 1, reviewers: ["x"] }).g2, "read", "no url: not an HTTP call");
  });
  it("pull_request / merge_request are not HTTP clients; mirror: fetch_url, make_request, request, http_get are", () => {
    for (const t of ["mcp__github__get_pull_request", "mcp__gitlab__get_merge_request", "mcp__github__list_pull_requests"]) assert.ok(!isHttpClientTool(t), t);
    for (const t of ["mcp__web__fetch_url", "mcp__x__make_request", "mcp__api__request", "mcp__web__http_get", "mcp__http__fetch"]) assert.ok(isHttpClientTool(t), t);
    const re = new RegExp(sideEffectToolMatcher());
    assert.ok(!re.test("mcp__github__get_pull_request"), "a read verb + pull_request leaves the side-effect matcher again");
    assert.ok(re.test("mcp__gitlab__get_merge_request"), "unchanged: `merge` is a write-verb token (lane A, fail closed)");
    for (const t of ["mcp__github__create_pull_request", "mcp__x__make_request", "mcp__web__fetch_url", "mcp__api__request"]) assert.ok(re.test(t), t);
  });
});

describe("review-5 LOW-3 — more SQL server names", () => {
  it("a query-keyed INSERT on motherduck / turso / neon / cockroach / timescale / trino / databricks → block", () => {
    for (const s of ["motherduck", "turso", "neon", "cockroach", "timescale", "trino", "databricks"]) {
      assert.equal(effectKey(`mcp__${s}__run_query`, { query: "INSERT INTO t VALUES (1)" }).g2, "block", s);
      assert.equal(effectKey(`mcp__${s}__run_query`, { query: "select count(*) from t" }).g2, "read", `${s} SELECT (mirror)`);
    }
  });
  it("mirror: the names count only as whole tokens (neonatal / trinomial search text stays non-SQL)", () => {
    assert.notEqual(effectKey("mcp__neonatal__search_docs", { query: "create table of contents" }).g2, "block");
    assert.notEqual(effectKey("mcp__docs__trinomial_search", { query: "insert into my notes" }).g2, "block");
  });
});

// ── R-SEAM-review-1 LOWs: red tests, mirrors in both directions ─────────────────────────────────────────────
describe("seam LOW 6 — lane A's `unknown` class is a block row", () => {
  it("a genuinely unknown tool (SendMessage, a future tool) → block", () => {
    for (const t of ["SendMessage", "SomeFutureTool"]) {
      assert.equal(classifyAction(t, {}).cls, "unknown", t);
      assert.equal(effectKey(t, { to: "x" }).g2, "block", t);
    }
  });
  it("seam-2 LOW-3: known Claude Code tools have class rows — CronList read; CronCreate/CronDelete/EnterWorktree/ExitWorktree/Workflow exec → none", () => {
    assert.equal(classifyAction("CronList", {}).cls, "read");
    for (const t of ["CronCreate", "CronDelete", "EnterWorktree", "ExitWorktree", "Workflow"]) {
      assert.equal(classifyAction(t, {}).cls, "exec", t);
      assert.equal(effectKey(t, { name: "x" }).g2, "none", t);
    }
  });
  it("mirror: classed tools keep their rows (Read / TodoWrite / TaskStop → none, Edit → file-write, Task → subagent)", () => {
    assert.equal(effectKey("Read", { file_path: "/x" }).g2, "none");
    assert.equal(effectKey("TodoWrite", { todos: [] }).g2, "none");
    assert.equal(effectKey("TaskStop", { task_id: "b1" }).g2, "none");
    assert.equal(effectKey("Edit", { file_path: "/x", old_string: "a", new_string: "b" }).row, "file-write");
    assert.equal(effectKey("Task", { prompt: "p" }).row, "subagent");
  });
});

describe("seam LOW 7 — no effects for tools outside the PreToolUse matcher", () => {
  it("a read-named MCP tool escalated by its input records no effect; mirror: an executor inside the matcher does", () => {
    const root = tmp("ar-ek-l7-"), cwd = tmp("ar-ek-l7-wd-");
    setRoot(root);
    try {
      const post = (sid, tool, input) => ingestHookEvent({ session_id: sid, cwd, tool_name: tool, hook_event_name: "PostToolUse", tool_use_id: "t1", tool_input: input,
        tool_response: { content: [{ type: "text", text: "ok" }] } }, { event: "PostToolUse", noHostLookup: true });
      assert.ok(!new RegExp(sideEffectToolMatcher()).test("mcp__db__get_rows"), "outside the matcher");
      assert.equal(effectKey("mcp__db__get_rows", { sql: "DELETE FROM t" }).g2, "block", "the key itself still says write");
      post("s-l7a", "mcp__db__get_rows", { sql: "DELETE FROM t" });
      assert.deepEqual(readActionMeta("s-l7a")?.effects ?? [], []);
      post("s-l7b", "mcp__db__execute_sql", { sql: "DELETE FROM t" });
      assert.equal((readActionMeta("s-l7b")?.effects ?? []).length, 1);
    } finally { resetRoot(); }
  });
});

describe("seam LOW 8 — one lifecycle-tool definition (lane A's allowlist)", () => {
  it("session tools are the allowlist's session_start / session_end; foreign servers' are not; mirror: AGENT_RECALL_MCP_SERVERS adds a renamed install", () => {
    for (const t of ["mcp__agent-recall__session_start", "mcp__agent-recall-hosted__session_end"]) {
      assert.ok(isLifecycleSessionTool(t), t);
      assert.ok(SESSION_TOOL_RE.test(t), t);
    }
    for (const t of ["mcp__foreign__session_start", "mcp__agent-recall__recall", "mcp__ar__session_start"]) {
      assert.ok(!isLifecycleSessionTool(t), t);
      assert.ok(!SESSION_TOOL_RE.test(t), t);
    }
    const prev = process.env.AGENT_RECALL_MCP_SERVERS;
    process.env.AGENT_RECALL_MCP_SERVERS = "ar";
    try {
      assert.ok(SESSION_TOOL_RE.test("mcp__ar__session_start"));
      assert.ok(new RegExp(`^${lifecycleSessionToolSource()}$`).test("mcp__ar__session_end"));
    } finally { if (prev === undefined) delete process.env.AGENT_RECALL_MCP_SERVERS; else process.env.AGENT_RECALL_MCP_SERVERS = prev; }
  });
});

describe("seam LOW 9 — one 'has this sid ended' helper (lane A)", () => {
  it("session_end last → ended; finalized and not reopened → ended; mirror: a resume at the finalize's millisecond reopens it; nothing → not ended", () => {
    const fin = "2026-12-01T03:00:00.000Z";
    assert.equal(sidHasEnded(null, [{ ev: "session_start", ts: "2026-12-01T02:00:00.000Z" }, { ev: "session_end", ts: "2026-12-01T02:30:00.000Z" }]), true);
    assert.equal(sidHasEnded({ finalized_at: fin, last_event: fin }, [{ ev: "prompt", ts: "2026-12-01T02:59:00.000Z" }]), true, "killed: finalized, last prompt before it");
    assert.equal(sidHasEnded({ finalized_at: fin, last_event: fin }, [{ ev: "session_end", ts: "2026-12-01T02:58:00.000Z" }, { ev: "session_start", reason: "resume", ts: fin }]), false, "resumed in the same ms");
    assert.equal(sidHasEnded({ finalized_at: fin, last_event: "2026-12-01T03:05:00.000Z" }, []), false, "meta reopened");
    assert.equal(sidHasEnded(null, [{ ev: "prompt", ts: fin }]), false);
  });
});

describe("lane A round 3f composes with the effect key — `[[ $( ) ]]` is parsed, no longer `unsure`", () => {
  it("a write inside a test substitution keys as that write (the same ek as the bare command); mirror: a read inside one → none", () => {
    const k = bash(`[[ -n "$(curl -sS -X POST ${U})" ]] && echo sent`);
    assert.notEqual(k.row, "unsure");
    assert.equal(k.g2, "block");
    assert.equal(k.ek, ekOf(`curl -sS -X POST ${U}`));
    assert.equal(bash('[[ -n "$(cat VERSION)" ]] && echo ok').g2, "none");
  });
});

describe("lane A round 3g composes with the effect key — B1/B2 refusals are the `unsure` block row (G-D27)", () => {
  const P = "git push origin main";
  it("stdin into a compound executor, xargs input as the command → unsure, block", () => {
    for (const c of [`echo '${P}' | (true; sh)`, `echo '${P}' | { true; sh; }`, `(true; sh) <<< '${P}'`,
      `printf '${P}\\n' | xargs -L1 env`, `echo '${P}' | xargs -I{} {}`, `printf '${P}\\n' | xargs -L1 ssh prod`]) {
      const k = bash(c);
      assert.equal(k.row, "unsure", c);
      assert.equal(k.g2, "block", c);
    }
  });
  it("mirror: the lines 3g still accepts keep their normal rows (reads → none; an xargs command → its own row, not unsure)", () => {
    for (const c of ["git log | { head -5; tail -1; }", "ls | xargs -L1 echo", "printf 'b\\na\\n' | (sort | uniq -c)"]) assert.equal(bash(c).g2, "none", c);
    for (const c of ["docker ps -q | xargs docker rm", "find . -name '*.o' | xargs rm -f"]) assert.notEqual(bash(c).row, "unsure", c);
  });
});

describe("lane A round 3h composes with the effect key — C2 scripts written and run in one line key by their content", () => {
  it("a literal script that POSTs → the curl-write block row; mirror: a literal script that only lists → none; a non-literal one → unsure", () => {
    for (const c of [`echo 'curl -sS -X POST ${U}' > s.sh; sh s.sh`, `cat > run.sh <<'X'\ncurl -sS -X POST ${U}\nX\nbash run.sh`]) {
      const k = bash(c);
      assert.equal(k.row, "curl-write", c);
      assert.equal(k.g2, "block", c);
    }
    assert.equal(bash("cat > s.sh <<'X'\nls -la\nX\nbash s.sh").g2, "none");
    assert.equal(bash(`echo "$CMD" > s.sh; sh s.sh`).row, "unsure");
  });
  it("keyword-compound stdin that no command executes is parsed, not unsure (reads → none)", () => {
    assert.notEqual(bash("git log --oneline | while read -r l; do echo \"$l\"; done").row, "unsure");
    assert.equal(bash("git log --oneline | while read -r l; do echo \"$l\"; done").g2, "none");
  });
});

describe("lane A rounds 3i/3j compose with the effect key — C2 written-and-run scripts", () => {
  const P = "git push origin main";
  it("written and run with write evidence but unattributable → the unsure block row", () => {
    for (const c of [`echo '${P}' > s; cp s t; bash t`, `echo '${P}' > s; bash "$PWD/s"`, "curl -sSo s https://x.test/a; bash s"]) {
      const k = bash(c);
      assert.equal(k.row, "unsure", c);
      assert.equal(k.g2, "block", c);
    }
  });
  it("mirror: an opaque script (no write evidence) keeps its normal row — a deploy script blocks, a setup script is local", () => {
    const d = bash("tar xzf r.tgz && ./deploy.sh");
    assert.notEqual(d.row, "unsure");
    assert.equal(d.g2, "block");
    const s = bash("cp a.conf b.conf && bash scripts/setup.sh");
    assert.notEqual(s.row, "unsure");
    assert.equal(s.g2, "none");
  });
});

