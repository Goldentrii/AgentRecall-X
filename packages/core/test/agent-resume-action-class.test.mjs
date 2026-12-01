// agent-resume P1-11 (external class table, H4 / L2 / N4) + P1-18 (secret paths, L5) — table driven.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { classifyAction, classifyBash, isExternalReadCommand, isSecretPath, privatizePath, recordsForHookEvent } from "agent-recall-core";

const EXTERNAL = [
  // network
  "curl -s https://example.test/x", "wget example.test/f", "http POST api.test", "httpie get x", "xh get x", "nc example.test 80", "ssh build", "scp a b",
  "sftp host", "ftp host", "rsync -a dist/ host:/srv/",
  // db
  "psql -c 'select 1'", "mysql -e 'x'", "mariadb x", "mongo x", "mongosh x", "redis-cli ping", "cqlsh x", "clickhouse-client q", "bq query x", "sqlcmd -Q x",
  // cloud
  "aws s3 cp a s3://b", "gcloud run deploy", "gsutil cp a gs://b", "az vm start", "kubectl apply -f x", "helm install x", "terraform apply",
  "pulumi up", "doctl x", "flyctl deploy", "fly deploy", "heroku x", "vercel --prod", "netlify deploy", "wrangler deploy", "railway up", "supabase db push", "firebase deploy",
  // publish
  "git push origin main", "git fetch", "git pull", "npm publish", "pnpm publish", "yarn npm publish", "cargo publish", "twine upload dist/*", "gem push x.gem",
  "docker push img", "docker login", "gh pr create", "gh issue comment 1", "gh release create v1", "gh api repos/x -X POST", "gh repo create", "gh workflow run ci", "glab mr create",
  // messaging
  "mail -s hi a@b", "sendmail a", "mutt a", "himalaya send", "slack chat", "dws send", "twilio x", "stripe x", "opencli twitter post hi",
  // deploy scripts
  "./deploy.sh", "scripts/release-prod.sh", "make deploy", "npm run publish:prod",
  // prefix noise
  "sudo kubectl delete pod x", "env FOO=1 aws s3 ls", "npx vercel --prod", "cd repo && git push",
];
const URL_DSN = [
  "python3 fetch.py https://api.example.test/v1", "node x.js http://203.0.113.7:8080", "./tool user@203.0.113.7:/srv", "mytool --host db.internal",
  "mytool -h db.example.test", "app postgres://u@h/db", "app postgresql://h/db", "app mysql://h/db", "app mongodb+srv://h/db", "app redis://h:6379",
];
const NOT_READ = ["find . -delete", "git diff --output=x", "git branch -D x", "tail -f log", "ls\nrm -rf x", "cat a > b", "ls | xargs rm", "grep x a; rm b", "echo $(rm x)", "cat a | tee b"];

describe("Bash external prefix table (P1-11)", () => {
  for (const c of EXTERNAL) it(`external: ${JSON.stringify(c)}`, () => assert.equal(classifyBash(c), "external"));
  for (const c of URL_DSN) it(`URL/DSN heuristic: ${c}`, () => assert.equal(classifyBash(c), "external"));
  it("curl … | grep is external, not read", () => assert.equal(classifyBash("curl -s https://x.test | grep ok"), "external"));
  it("supabase start/status are not external", () => { assert.notEqual(classifyBash("supabase start"), "external"); assert.notEqual(classifyBash("supabase status"), "external"); });
  it("sqlite3 is local", () => assert.equal(classifyBash("sqlite3 a.db 'select 1'"), "exec"));
  it("-h localhost is not remote", () => assert.equal(classifyBash("mytool -h localhost"), "exec"));
});

describe("read regex holes (L2)", () => {
  for (const c of NOT_READ) it(`not read: ${JSON.stringify(c)}`, () => assert.notEqual(classifyBash(c), "read"));
  for (const c of ["ls -la", "cat a.txt", "git status", "git diff", "git log --oneline -3", "git branch", "git branch --list", "rg foo src", "wc -l a"]) {
    it(`read: ${c}`, () => assert.equal(classifyBash(c), "read"));
  }
  it("vcs", () => { for (const c of ["git commit -m x", "git reset --hard", "git checkout -b x", "git stash", "git tag v1"]) assert.equal(classifyBash(c), "vcs", c); });
  it("exec + background job", () => {
    assert.equal(classifyBash("npm test"), "exec");
    const c = classifyAction("Bash", { command: "ls", run_in_background: true });
    assert.equal(c.cls, "exec");
    assert.equal(c.bg.cmd_prefix, "ls");
  });
});

describe("external_read sub-table (N4, review 3 #4)", () => {
  const yes = ["gh pr list", "gh pr view 3", "gh run view 1", "gh api repos/o/r", "kubectl get pods", "kubectl logs x", "npm view pkg version", "npm info pkg",
    "pip index versions x", "cargo search x", "curl https://x.test", "curl -X GET https://x.test", "curl -XHEAD https://x.test", "wget https://x.test/f",
    "aws s3api list-buckets", "aws ec2 describe-instances", "gcloud run services list", "az vm list", "git ls-remote origin", "git fetch --dry-run"];
  const no = ["curl -XPOST https://x.test", "curl -X POST https://x.test", "curl --request=PUT https://x.test", "curl --request DELETE https://x.test",
    "curl -d a=1 https://x.test", "curl --data-binary @f https://x.test", "curl --json '{}' https://x.test", "curl -F f=@a https://x.test", "curl -T f https://x.test",
    "wget --post-data=a https://x.test", "wget --method=PUT https://x.test", "gh api repos/o/r -X POST", "gh api repos/o/r -f a=1", "gh pr create", "git push"];
  for (const c of yes) it(`external_read: ${c}`, () => { assert.equal(classifyBash(c), "external"); assert.equal(isExternalReadCommand(c), true); });
  for (const c of no) it(`not external_read: ${c}`, () => assert.equal(isExternalReadCommand(c), false));
});

describe("tool classes", () => {
  const cases = [["Read", "read"], ["Grep", "read"], ["Glob", "read"], ["WebSearch", "read"], ["Write", "file_write"], ["Edit", "file_write"], ["MultiEdit", "file_write"],
    ["NotebookEdit", "file_write"], ["TodoWrite", "plan"], ["Task", "exec"], ["Agent", "exec"], ["mcp__srv__tool", "external"], ["WebFetch", "external"], ["SomethingNew", "unknown"]];
  for (const [t, cls] of cases) it(`${t} → ${cls}`, () => assert.equal(classifyAction(t, {}).cls, cls));
});

describe("secret paths (P1-18, L5)", () => {
  const home = "/home/u";
  for (const p of [".env", "config/.env.local", "/home/u/.ssh/id_ed25519", "/home/u/.aws/credentials", "/home/u/.secrets/x.txt", "a/server.pem", "k.key", ".npmrc", ".netrc", "c.p12", "my-secret.json"]) {
    it(`secret: ${p}`, () => { assert.equal(isSecretPath(p, home), true); assert.equal(privatizePath(p, { home }), "<secret-path>"); });
  }
  it("ordinary paths are privatized, not hidden", () => {
    assert.equal(privatizePath("/home/u/w/repo/src/a.ts", { repoRoot: "/home/u/w/repo", home }), "src/a.ts");
    assert.equal(privatizePath("/home/u/notes/x.md", { home }), "~/notes/x.md");
    assert.equal(privatizePath("/opt/tool/bin/run", { home }), "run");
  });
  it("Write to .env / config/.env.local / ~/.ssh/id_ed25519 → pre_sha and post_sha skipped-secret-path, `in` is <secret-path>", () => {
    for (const fp of ["/home/u/w/repo/.env", "/home/u/w/repo/config/.env.local", "/home/u/.ssh/id_ed25519"]) {
      const base = { session_id: "s1", cwd: "/home/u/w/repo", tool_name: "Write", tool_input: { file_path: fp, content: "K=" + "v" }, tool_use_id: "toolu_s" };
      const [intent] = recordsForHookEvent({ ...base, hook_event_name: "PreToolUse" }, { home, repoRoot: "/home/u/w/repo" });
      const [result] = recordsForHookEvent({ ...base, hook_event_name: "PostToolUse", tool_response: {} }, { home, repoRoot: "/home/u/w/repo" });
      assert.equal(intent.pre_sha, "skipped-secret-path", fp);
      assert.equal(result.post_sha, "skipped-secret-path", fp);
      assert.match(intent.in, /^<secret-path> bytes=3$/, fp);
    }
  });
});
