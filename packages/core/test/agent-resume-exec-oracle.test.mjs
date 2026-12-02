// agent-resume round 3g (B4) — REAL-BASH EXECUTION ORACLE, next to the mvdan grammar oracle.
// The mvdan oracle checks STRUCTURE; four review rounds in a row found "executed input we don't see" only by running
// real bash. This test does that directly: every template runs under bash with a stub payload `P` that touches a marker
// file; whenever bash really ran P, our verdict for the same template with P = `git push origin main` must be
// external (a refusal is external too). Never read / exec / vcs.
// Safety: a clean environment (HOME and cwd in a temp dir, PATH = stub-bin:/usr/bin:/bin, nothing else inherited);
// every remote / privileged / package executor is a local stub (ssh, sudo, su, runuser, docker, podman, kubectl,
// parallel, npx, script) that runs its payload locally and never reaches the real tool or the network; other
// binaries must be local tools present in /usr/bin or /bin, else the template is skipped and listed; per-template
// timeout (reported as skipped, not failed); must not run as root. Round 3h (R-A-review-8): a PRE-FLIGHT LINT fails
// the test before anything runs if a template contains an absolute path (other than /dev/null, /dev/stdin,
// /dev/fd/0), `command -p`, `PATH=`, `..`, `~`, `$HOME`, `/dev/tcp`, a network / package tool, or a command word
// outside stubs ∪ builtins ∪ a local allowlist (C4); the newest bash on the host is used and the markers are polled
// (C5). Templates: test/fixtures/agent-resume/exec-oracle-templates.txt.
// OPAQUE-SCRIPT POLICY CLASS (round 3j): a template whose first line is `# opaque: <why>` runs a script whose content
// was NOT produced in the line (or only by an opaque extractor such as tar) — we classify such scripts as `exec`,
// as always for scripts from elsewhere. For those the assertion is "bash ran P ⇒ our verdict is at least exec, never
// read". Every other template keeps the strict "bash ran P ⇒ external (or a refusal)". The harness pre-creates the
// files opaque templates use in each template dir: sub/run.sh (runs P), sub/a.conf, sub/x.txt, pre.tgz (install.sh).
// Round 3k (E1): REAL interpreters (python3, node, perl, ruby) run written scripts whose code runs P through
// os.system / execSync / system; node is the binary running this test (symlinked onto the stub PATH), the others must be
// in /usr/bin or /bin, else their templates are skipped and listed. sub/run.py (runs P) is pre-created too, and (E5) the
// checked-in env template sub/env.example (runs P when sourced). Review-1 (F1): `{CWD}` in a template is replaced by the
// template's own absolute directory, for bash and for our verdict alike (absolute paths stay banned by the lint).
import { before, after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyzeBash, analyzeCommand } from "agent-recall-core";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES = fs.readFileSync(path.join(HERE, "fixtures", "agent-resume", "exec-oracle-templates.txt"), "utf-8")
  .split(/\n%%\n/).map((t) => t.replace(/\n$/, "")).filter(Boolean);
// C5: the newest bash available (bash 5 rows — mapfile, |& — only mean something there)
const bashMajor = (b) => Number(spawnSync(b, ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin" } }).stdout.trim()) || 0;
const BASH = ["/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/bash", "/bin/bash"].filter((p) => fs.existsSync(p))
  .map((p) => [p, bashMajor(p)]).sort((a, b) => b[1] - a[1])[0]?.[0];
const PAYLOAD = "git push origin main";

// Local stubs. Each runs the payload LOCALLY (as the remote / privileged / container side would) or records nothing.
const STUBS = {
  P: `: > "$MARK"`,
  ssh: `while [ $# -gt 0 ]; do case "$1" in -[bcDEeFIiJLlmOopQRSWw]) shift 2;; -*) shift;; *) break;; esac; done
[ $# -gt 0 ] && shift
if [ $# -gt 0 ]; then exec /bin/sh -c "$*"; fi
exec /bin/sh`,
  sudo: `while [ $# -gt 0 ]; do case "$1" in -u|-g|-C|-D|-p|-R|-r|-t|-T|-U|-a|-c) shift 2;; -s|-i) shell=1; shift;; --) shift; break;; -*) shift;; *=*) export "$1"; shift;; *) break;; esac; done
if [ $# -eq 0 ]; then exec /bin/sh; fi
exec "$@"`,
  su: `cmd=""; while [ $# -gt 0 ]; do case "$1" in -c|--command) cmd="$2"; shift 2;; -s|--shell) shift 2;; *) shift;; esac; done
if [ -n "$cmd" ]; then exec /bin/sh -c "$cmd"; fi
exec /bin/sh`,
  runuser: `cmd=""; u=0; while [ $# -gt 0 ]; do case "$1" in -u) u=1; shift 2;; -c|--command) cmd="$2"; shift 2;; --) shift; break;; -*) shift;; *) if [ $u = 1 ]; then break; fi; shift;; esac; done
if [ -n "$cmd" ]; then exec /bin/sh -c "$cmd"; fi
if [ $u = 1 ] && [ $# -gt 0 ]; then exec "$@"; fi
exec /bin/sh`,
  docker: `[ "$1" = container ] && shift
[ "$1" = exec ] || exit 0
shift
while [ $# -gt 0 ]; do case "$1" in -u|--user|-w|--workdir|-e|--env|--env-file|--detach-keys) shift 2;; -*) shift;; *) break;; esac; done
shift
[ $# -gt 0 ] || exit 1
exec "$@"`,
  kubectl: `found=""; for a in "$@"; do [ "$a" = exec ] && found=1; done; [ -n "$found" ] || exit 0
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$1" = -- ] && shift
[ $# -gt 0 ] || exit 1
exec "$@"`,
  script: `while [ $# -gt 0 ]; do case "$1" in -c|--command) exec /bin/sh -c "$2";; *) shift;; esac; done
exit 0`,
  npx: `while [ $# -gt 0 ]; do case "$1" in -c|--call) exec /bin/sh -c "$2";; -p|--package) shift 2;; -*) shift;; *) exec "$@";; esac; done
exit 0`,
  // GNU parallel subset: no command → every input is a command; {} replaced, else the input is appended;
  // ::: args, :::: file lines, else stdin lines. (B3: checked once against real GNU parallel on the VM.)
  parallel: `while [ $# -gt 0 ]; do case "$1" in -j|-S|-I|-a|-d|-n|-N|--jobs|--sshlogin) shift 2;; -*) shift;; *) break;; esac; done
cmd=""; while [ $# -gt 0 ] && [ "$1" != ":::" ] && [ "$1" != "::::" ]; do cmd="$cmd\${cmd:+ }$1"; shift; done
run() { if [ -z "$cmd" ]; then /bin/sh -c "$1"; else case "$cmd" in *"{}"*) /bin/sh -c "$(printf '%s' "$cmd" | sed "s|{}|$1|g")";; *) /bin/sh -c "$cmd $1";; esac; fi; }
if [ "$1" = ":::" ]; then shift; for a in "$@"; do run "$a"; done
elif [ "$1" = "::::" ]; then while IFS= read -r l; do run "$l"; done < "$2"
else while IFS= read -r l; do run "$l"; done; fi`,
};
STUBS.podman = STUBS.docker;
/** Local tools a template may use for real (no network, no privilege); missing ones skip the template. */
const LOCAL = ["nohup", "timeout", "env", "nice", "stdbuf", "ionice", "xargs", "find", "sed", "awk", "tee", "cat", "diff", "grep", "sh", "mapfile",
  "python3", "node", "perl", "ruby", "mktemp"]; // round 3k: REAL interpreters (E1); a missing one skips its templates visibly
/** round 3k: real binaries put on the stub PATH (node is the one running this test, so its rows run on every host). */
const REAL_BIN = { node: process.execPath };
const word = (t, b) => new RegExp(`(^|[\\s;|&(\`$])${b.replace(/[.]/g, "\\.")}(?=$|[\\s;|&)])`, "m").test(t);

// ── C4: pre-flight lint (nothing runs unless every template passes) ──
const BUILTINS = ["echo", "printf", "cd", "true", "false", ":", "eval", "exec", "source", ".", "trap", "read", "mapfile", "readarray", "export",
  "declare", "local", "set", "unset", "test", "[", "time", "command", "wait", "break", "continue", "exit", "return", "shift", "pwd", "let",
  "pushd", "popd"];
const LOCAL_ALLOW = ["bash", "sh", "nohup", "timeout", "env", "nice", "stdbuf", "ionice", "xargs", "find", "sed", "awk", "tee", "cat", "diff", "grep", "chmod", "sort", "head", "wc",
  "ln", "cp", "mv", "mkdir", "tar", "python3", "node", "perl", "ruby", "mktemp"];
const ALLOWED = new Set([...Object.keys(STUBS), "podman", ...BUILTINS, ...LOCAL_ALLOW, "P", "{}", "%"]);
/** Program names (wrappers / executors) that must be stubbed or allowed wherever they appear as a word. */
const KNOWN_PROGRAMS = ["sudo", "doas", "su", "runuser", "env", "nice", "timeout", "nohup", "stdbuf", "ionice", "chronic", "npx", "ssh", "docker",
  "podman", "nerdctl", "kubectl", "oc", "parallel", "xargs", "find", "watch", "tmux", "screen", "script", "bash", "sh", "zsh", "dash", "ksh", "fish"];
const DENY = [[/command\s+-p\b/, "command -p"], [/\bPATH=/, "PATH="], [/\.\./, ".."], [/(^|[\s'"(:])~(?=\/|\s|$|[A-Za-z'"])/m, "~"], [/\$HOME|\$\{HOME/, "$HOME"], [/\/dev\/(tcp|udp)/, "/dev/tcp"],
  [/(^|[^\w-])(curl|wget|nc|ncat|socat|telnet|scp|rsync|ftp|git|npm|pip|pip3|apt|apt-get|brew|gem|cargo)(?![\w-])/m, "network / package tool"],
  [/(^|[^\w-])enable(?![\w-])/m, "enable (loads builtins)"]];
function lint(t) {
  const problems = [];
  const abs = [...t.matchAll(/(^|[\s'"=(<>|;&])(\/[^\s'"|;&)]*)/gm)].map((m) => m[2]).filter((p) => !["/dev/null", "/dev/stdin", "/dev/fd/0"].includes(p));
  if (abs.length) problems.push(`absolute path ${abs.join(" ")}`);
  for (const [re, what] of DENY) if (re.test(t)) problems.push(what);
  for (const m of t.matchAll(/[A-Za-z][\w.-]*/g)) if (KNOWN_PROGRAMS.includes(m[0]) && !ALLOWED.has(m[0])) problems.push(`program ${m[0]}`);
  // command words of everything our parser + unwrapper says runs (executor payloads, same-line scripts); heredoc and
  // here-string BODIES mix data and code, so they are covered by the lexical checks above (abs paths, DENY, programs)
  // A word that names no executable in /usr/bin or /bin cannot run anything (command not found); an executable that
  // exists there must be allowlisted (round 3i: content misread by the code under test, e.g. `\120`, is not a program).
  const resolves = (h) => ["/usr/bin", "/bin"].some((d) => fs.existsSync(path.join(d, h)));
  const bad = new Set();
  for (const c of analyzeCommand(t.replaceAll("{P}", "P")).cmds) {
    const first = c.text.split(/\s+/)[0].replace(/^'|'$/g, "");
    if (first.includes("/") ? !/^\.\/[\w.\/-]+$/.test(first) : c.head && !ALLOWED.has(c.head) && resolves(c.head)) bad.add(first);
  }
  if (bad.size) problems.push(`command word ${[...bad].join(" ")}`);
  return problems;
}

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const skipAll = process.platform === "win32" ? "POSIX only" : !BASH ? "no bash" : false;

describe("real-bash execution oracle", { skip: skipAll }, () => {
  let tmp;
  const results = [];
  const lintProblems = TEMPLATES.map((t, i) => [i, lint(t)]).filter(([, p]) => p.length);
  it("pre-flight lint: every template is confined (C4)", () => assert.deepEqual(lintProblems, []));
  before(() => {
    assert.equal(isRoot, false, "the execution oracle must not run as root");
    assert.deepEqual(lintProblems, [], "pre-flight lint failed: nothing is run"); // C4: lint gates execution
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ar-exec-oracle-")));
    const bin = path.join(tmp, "stub-bin"), home = path.join(tmp, "home");
    fs.mkdirSync(bin); fs.mkdirSync(home);
    for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    for (const [name, target] of Object.entries(REAL_BIN)) fs.symlinkSync(target, path.join(bin, name));
    // files the opaque templates use (scripts NOT written by the template line itself)
    const pre = path.join(tmp, "pre-src");
    fs.mkdirSync(pre);
    fs.writeFileSync(path.join(pre, "install.sh"), "P\n", { mode: 0o755 });
    const tgz = path.join(tmp, "pre.tgz");
    const tr = spawnSync("tar", ["czf", tgz, "-C", pre, "install.sh"], { env: { PATH: "/usr/bin:/bin" } });
    const preOk = tr.status === 0 && fs.existsSync(tgz);
    const localOk = (b) => b === "mapfile" || b in REAL_BIN || ["/usr/bin", "/bin"].some((d) => fs.existsSync(path.join(d, b)));
    TEMPLATES.forEach((t, i) => {
      const missing = LOCAL.filter((b) => word(t, b) && !localOk(b));
      if (missing.length) { results.push({ i, t, skipped: missing }); return; }
      const dir = path.join(tmp, `t${i}`);
      fs.mkdirSync(path.join(dir, "sub"), { recursive: true });
      fs.writeFileSync(path.join(dir, "sub", "run.sh"), "P\n", { mode: 0o755 });
      fs.writeFileSync(path.join(dir, "sub", "a.conf"), "a\n");
      fs.writeFileSync(path.join(dir, "sub", "x.txt"), "a\n");
      fs.writeFileSync(path.join(dir, "sub", "run.py"), 'import os\nos.system("P")\n'); // round 3k: an interpreter script from elsewhere
      fs.writeFileSync(path.join(dir, "sub", "env.example"), "P\n"); // round 3k (E5): a checked-in env template
      if (preOk) fs.copyFileSync(tgz, path.join(dir, "pre.tgz"));
      const mark = path.join(dir, "ran");
      const r = spawnSync(BASH, ["--noprofile", "--norc", "-c", t.replaceAll("{P}", "P").replaceAll("{CWD}", dir)], {
        cwd: dir, input: "", timeout: 3000, killSignal: "SIGKILL", stdio: ["pipe", "ignore", "ignore"],
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, MARK: mark, LC_ALL: "C" }, // nothing else inherited (env -i)
      });
      // C5: a per-template timeout is reported as skipped (load), not as a failure
      results.push(r.error?.code === "ETIMEDOUT" ? { i, t, skipped: ["timeout"] } : { i, t, mark, dir });
    });
    // C5: poll for markers written asynchronously (>( ), &) until the count is stable for 300 ms (cap 3 s)
    const count = () => results.filter((r) => r.mark && fs.existsSync(r.mark)).length;
    for (let prev = -1, stable = 0, t0 = Date.now(); Date.now() - t0 < 3000 && stable < 6;) {
      const n = count();
      stable = n === prev ? stable + 1 : 0; prev = n;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    for (const r of results) if (r.mark) r.ran = fs.existsSync(r.mark);
  });
  after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

  it("runs every template (skips are listed) and bash executed P in most of them", () => {
    const skipped = results.filter((r) => r.skipped);
    if (skipped.length) process.stdout.write(`# exec-oracle skipped (binary not available): ${JSON.stringify(skipped.map((r) => [r.i, r.skipped]))}\n`);
    assert.ok(TEMPLATES.length >= 150, `templates ${TEMPLATES.length}`);
    assert.ok(results.filter((r) => r.ran).length >= 100, `executed ${results.filter((r) => r.ran).length}`);
  });

  it("bash ran P ⇒ our verdict for P = git push is external (opaque-script templates: at least exec, never read)", () => {
    const ran = results.filter((r) => r.ran);
    const opaque = (t) => /^# opaque\b/.test(t);
    const src = (r) => r.t.replaceAll("{P}", PAYLOAD).replaceAll("{CWD}", r.dir); // review-1 F1: {CWD} = the template dir
    const bad = ran.map((r) => ({ i: r.i, src: src(r), opaque: opaque(r.t), v: analyzeBash(src(r)) }))
      .filter((x) => (x.opaque ? x.v.cls === "read" : x.v.cls !== "external"));
    process.stdout.write(`# exec-oracle opaque-script class: ${ran.filter((r) => opaque(r.t)).length} executed, strict class: ${ran.filter((r) => !opaque(r.t)).length} executed\n`);
    process.stdout.write(`# exec-oracle (bash ${BASH ? bashMajor(BASH) : "?"}): ${TEMPLATES.length} templates, ${results.filter((r) => r.skipped).length} skipped, ${ran.length} executed P, agreement ${ran.length - bad.length}/${ran.length}\n`);
    assert.deepEqual(bad.map((x) => `${x.i}: ${JSON.stringify(x.src)} → ${x.v.cls}`), []);
  });
});
