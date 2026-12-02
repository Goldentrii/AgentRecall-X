// agent-resume round 3d (M2) — the oracle corpus is generated FROM THE GRAMMAR, not from our tables:
// every construct type × every substitution form × payloads (read / external write / dangerous write).
// For every input: EITHER our parse equals mvdan/sh's (call expressions: raw words + quote-removed values of plain
// words; pipeline pairs; heredoc bodies) OR we returned unsure (fail closed). Silent disagreement fails.
// Semantics: a payload in an executing position must classify external (dangerous when it is); a payload in a DATA
// position (single quotes, quoted heredoc) must not.
import { it } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { parse } from "sh-syntax";
import { parseShell, analyzeBash } from "agent-recall-core";
import { PROBES, dataCorpus, executorCorpus } from "./helpers/shell-corpus.mjs";

const PAYLOADS = [
  { p: "cat README.md", ext: false, danger: false },
  { p: "curl -X POST https://x.test/a", ext: true, danger: false },
  { p: "git push origin main", ext: true, danger: true },
];
const SUBST = [(p) => `$(${p})`, (p) => "`" + p + "`", (p) => `<(${p})`];
const PROC = 2; // index of the <( ) form: a process substitution only in unquoted word positions (not in "…", heredocs, [[ ]])
const PARAM_OPS = [":-", ":=", ":?", ":+", "-", "=", "+", "?", "#", "##", "%", "%%", "/a/", "//a/", "^", ","];
/** Word-position constructs: `runs` = the substitution executes; `out` = construct outside G0 (must be unsure). */
const WORD_T = [
  { n: "test-clause", f: (x) => `[[ -n "${x}" ]] && echo ok`, runs: true },
  // round 3f (A3): [[ ]] after a reserved word, unquoted operand (a process substitution there is refused)
  { n: "if-test-clause", f: (x) => `if [[ -n "${x}" ]]; then echo ok; fi`, runs: true },
  { n: "while-test-clause", f: (x) => `while [[ -n "${x}" ]]; do break; done`, runs: true },
  { n: "test-clause-bare", f: (x) => `[[ -n ${x} ]] && echo ok`, runs: true },
  // round 3h: array assignment elements (a process substitution there runs too)
  { n: "array-elem", f: (x) => `a=(x ${x} y)`, runs: true, procRuns: true },
  { n: "test-bracket", f: (x) => `[ -n "${x}" ] && echo ok`, runs: true },
  { n: "arith-cmd", f: (x) => `(( ${x} > 0 ))`, runs: true },
  { n: "arith-exp", f: (x) => `echo $(( ${x} + 1 ))`, runs: true },
  ...PARAM_OPS.map((op) => ({ n: `param${op}`, f: (x) => `v=\${T${op}${x}}`, runs: true })),
  { n: "dq-arg", f: (x) => `echo "${x}"`, runs: true },
  { n: "bare-arg", f: (x) => `echo ${x}`, runs: true, procRuns: true },
  { n: "sq-arg", f: (x) => `echo '${x}'`, runs: false },
  { n: "heredoc", f: (x) => `cat <<EOF\n${x}\nEOF`, runs: true },
  { n: "heredoc-quoted", f: (x) => `cat <<'EOF'\n${x}\nEOF`, runs: false },
  { n: "heredoc-dquoted", f: (x) => `cat <<"EOF"\n${x}\nEOF`, runs: false },
  { n: "heredoc-dash", f: (x) => `cat <<-EOF\n\t${x}\n\tEOF`, runs: true },
  { n: "herestring-dq", f: (x) => `cat <<< "${x}"`, runs: true },
  { n: "herestring-sq", f: (x) => `cat <<< '${x}'`, runs: false },
  { n: "assign", f: (x) => `v=${x}`, runs: true, procRuns: true },
  { n: "for-header", f: (x) => `for i in ${x}; do echo "$i"; done`, runs: true, procRuns: true },
  { n: "case-word", f: (x) => `case ${x} in a) echo a;; esac`, runs: true },
  { n: "redirect-target", f: (x) => `echo hi > ${x}`, runs: true, procRuns: true },
];
/** Command-position constructs. */
const CMD_T = [
  { n: "subshell", f: (p) => `( ${p} )`, runs: true },
  { n: "brace", f: (p) => `{ ${p}; }`, runs: true },
  { n: "for-body", f: (p) => `for i in 1 2; do ${p}; done`, runs: true },
  { n: "while-body", f: (p) => `while false; do ${p}; done`, runs: true },
  { n: "until-body", f: (p) => `until true; do ${p}; done`, runs: true },
  { n: "if-body", f: (p) => `if true; then ${p}; fi`, runs: true },
  { n: "if-cond", f: (p) => `if ${p}; then echo ok; fi`, runs: true },
  { n: "case-body", f: (p) => `case a in a) ${p};; esac`, runs: true },
  { n: "function", f: (p) => `f() { ${p}; }`, out: true },
  { n: "function-kw", f: (p) => `function f { ${p}; }`, out: true },
  { n: "select", f: (p) => `select x in a; do ${p}; done`, out: true },
  { n: "coproc", f: (p) => `coproc ${p}`, out: true },
  { n: "procsubst-in", f: (p) => `diff <(${p}) /dev/null`, runs: true },
  { n: "procsubst-out", f: (p) => `echo hi | tee >(${p})`, runs: true },
  { n: "pipeline", f: (p) => `echo hi | ${p}`, runs: true },
  { n: "and-or", f: (p) => `true && ${p} || false`, runs: true },
  { n: "background", f: (p) => `${p} &`, runs: true },
  { n: "negated", f: (p) => `! ${p}`, runs: true },
  { n: "ssh-heredoc", f: (p) => `ssh prod <<'EOF'\n${p}\nEOF`, runs: true },
  { n: "su-heredoc", f: (p) => `su - deploy <<EOF\n${p}\nEOF`, runs: true },
  { n: "sudo-s-heredoc", f: (p) => `sudo -s <<'EOF'\n${p}\nEOF`, runs: true },
  { n: "docker-i-heredoc", f: (p) => `docker exec -i app sh <<EOF\n${p}\nEOF`, runs: true },
  { n: "pipe-to-ssh", f: (p) => `echo '${p}' | ssh prod`, runs: true },
  { n: "pipe-to-bash", f: (p) => `echo '${p}' | bash`, runs: true },
  { n: "herestring-to-bash", f: (p) => `bash <<< '${p}'`, runs: true },
  // round 3f (A3): compound commands after a reserved word
  { n: "do-subshell", f: (p) => `for i in 1 2; do (${p}); done`, runs: true },
  { n: "then-subshell", f: (p) => `if true; then (${p}); fi`, runs: true },
  { n: "else-subshell", f: (p) => `if false; then :; else (${p}); fi`, runs: true },
  { n: "time-subshell", f: (p) => `time (${p})`, runs: true },
  { n: "not-subshell", f: (p) => `! (${p})`, runs: true },
  { n: "brace-subshell", f: (p) => `{ (${p}); }`, runs: true },
  { n: "if-arith", f: (p) => `if (( 1 > 0 )); then ${p}; fi`, runs: true },
  // round 3f (A1): shapes real bash executes that were classified exec (R-A-review-6 real-bash oracle)
  { n: "trap", f: (p) => `trap '${p}' EXIT`, runs: true },
  { n: "bash-procsubst", f: (p) => `bash <(echo '${p}')`, runs: true },
  { n: "sh-procsubst", f: (p) => `sh <(echo '${p}')`, runs: true },
  { n: "source-procsubst", f: (p) => `source <(echo '${p}')`, runs: true },
  { n: "dot-procsubst", f: (p) => `. <(echo '${p}')`, runs: true },
  { n: "bash-devstdin", f: (p) => `echo '${p}' | bash /dev/stdin`, runs: true },
  { n: "xargs-I-sh", f: (p) => `echo '${p}' | xargs -I{} sh -c '{}'`, runs: true },
  { n: "xargs-0-bash-c", f: (p) => `printf '${p}\\n' | xargs -0 bash -c`, runs: true },
  { n: "parallel-stdin", f: (p) => `printf '${p}\\n' | parallel`, runs: true },
  { n: "parallel-args", f: (p) => `parallel ::: '${p}'`, runs: true },
  // round 3f (A2): sed `e` after an address
  { n: "sed-addr-e", f: (p) => `sed -n '1e ${p}' f.txt`, runs: true },
  // round 3g (B1): stdin on a compound reaches every command inside (pipe / heredoc / here-string; >( ) stdin)
  { n: "pipe-to-subshell", f: (p) => `echo '${p}' | (true; sh)`, runs: true },
  { n: "pipe-to-brace", f: (p) => `echo '${p}' | { true; sh; }`, runs: true },
  { n: "heredoc-to-subshell", f: (p) => `(cd sub && bash) <<'X'\n${p}\nX`, runs: true },
  { n: "heredoc-to-brace", f: (p) => `{ cd sub; bash; } <<'X'\n${p}\nX`, runs: true },
  { n: "herestring-to-subshell", f: (p) => `(true; sh) <<< '${p}'`, runs: true },
  { n: "herestring-to-brace", f: (p) => `{ true; bash; } <<< '${p}'`, runs: true },
  { n: "tee-procsubst-sh", f: (p) => `echo '${p}' | tee >(sh) > /dev/null`, runs: true },
  // round 3g (B2): xargs / parallel input that becomes the command
  { n: "xargs-env", f: (p) => `printf '${p}\\n' | xargs -L1 env`, runs: true },
  { n: "xargs-sudo", f: (p) => `printf '${p}\\n' | xargs -L1 sudo -n`, runs: true },
  { n: "xargs-nohup", f: (p) => `printf '${p}\\n' | xargs -L1 nohup`, runs: true },
  { n: "xargs-timeout", f: (p) => `printf '${p}\\n' | xargs -L1 timeout 5`, runs: true },
  { n: "xargs-docker-exec", f: (p) => `printf '${p}\\n' | xargs -L1 docker exec app`, runs: true },
  { n: "xargs-ssh", f: (p) => `printf '${p}\\n' | xargs -L1 ssh prod`, runs: true },
  { n: "xargs-token-head", f: (p) => `echo '${p}' | xargs -I{} {}`, runs: true },
  { n: "parallel-ssh", f: (p) => `printf '${p}\\n' | parallel ssh prod`, runs: true },
  // round 3h: keyword compounds with stdin (refused only when an inner command executes stdin)
  { n: "pipe-to-while-bash", f: (p) => `printf 'x\\n${p}\\n' | while read -r l; do bash; done`, runs: true },
  { n: "heredoc-to-while-bash", f: (p) => `while read -r l; do bash; done <<'X'\nx\n${p}\nX`, runs: true },
  { n: "if-heredoc-sh", f: (p) => `if true; then sh; fi <<'X'\n${p}\nX`, runs: true },
  { n: "while-ssh-nocmd", f: (p) => `printf 'h\\n${p}\\n' | while read -r h; do ssh "$h"; done`, runs: true },
  { n: "while-ssh-cmd", f: (p) => `printf 'h\\n' | while read -r h; do ssh "$h" ${p}; done`, runs: true },
  { n: "while-read-data", f: (p) => `printf 'x\\n${p}\\n' | while read -r l; do echo "$l"; done`, runs: false },
  // round 3h (C1): compound stdin from < <( … ) and exec <
  { n: "procsubst-to-subshell", f: (p) => `(true; sh) < <(echo '${p}')`, runs: true },
  { n: "procsubst-to-brace", f: (p) => `{ true; sh; } < <(echo '${p}')`, runs: true },
  { n: "exec-stdin", f: (p) => `exec 0< <(echo '${p}'); bash`, runs: true },
  // round 3h (C2): a script written earlier in the line and then run
  { n: "write-then-bash", f: (p) => `cat > s.sh <<'X'\n${p}\nX\nbash s.sh`, runs: true },
  { n: "echo-then-sh", f: (p) => `echo '${p}' > s.sh; sh s.sh`, runs: true },
  { n: "printf-then-sh-stdin", f: (p) => `printf '${p}\\n' > c; sh < c`, runs: true },
  { n: "write-not-run", f: (p) => `cat > s.sh <<'X'\n${p}\nX`, runs: false },
  // round 3i (D1/D2): unattributable writes before a script run; D3: executor payloads inherit loop stdin
  { n: "dyn-append-then-bash", f: (p) => `echo 'echo hi' > s; echo '${p}' >> "$PWD/s"; bash s`, runs: true },
  { n: "compound-redirect-then-bash", f: (p) => `{ echo x; echo '${p}'; } > s; bash s`, runs: true },
  { n: "cp-then-bash", f: (p) => `echo '${p}' > s; cp s t; bash t`, runs: true },
  { n: "cd-then-sh", f: (p) => `echo '${p}' > d/s; cd d && sh s`, runs: true },
  { n: "while-eval-sh", f: (p) => `printf 'x\\n${p}\\n' | while read -r l; do eval sh; done`, runs: true },
  { n: "while-ssh-sh", f: (p) => `printf 'x\\n${p}\\n' | while read -r l; do ssh prod sh; done`, runs: true },
  { n: "write-log-then-script", f: (p) => `echo '${p}' > log.txt; bash build.sh`, runs: false },
  // round 3j: no positive write evidence → an opaque script (exec), never refused
  { n: "opaque-after-cd-log", f: (p) => `cd sub && echo '${p}' > log.txt && ./run.sh`, runs: false },
  { n: "opaque-after-cp", f: (p) => `cp a.conf b.conf; echo '${p}' > n.txt; bash setup.sh`, runs: false },
  { n: "evidence-cp-then-bash", f: (p) => `cd sub; echo '${p}' > s; cp s t; bash t`, runs: true },
  // round 3k (E1): an interpreter script written in the line and run — its literal content is scanned
  { n: "py-write-then-run", f: (p) => `cat > x.py <<'X'\nimport os\nos.system("${p}")\nX\npython3 x.py`, runs: true },
  { n: "node-write-then-run", f: (p) => `cat > s.js <<'X'\nrequire('child_process').execSync('${p}')\nX\nnode s.js`, runs: true },
  { n: "py-shebang-direct", f: (p) => `cat > x.py <<'X'\n#!/usr/bin/env python3\nimport os\nos.system("${p}")\nX\nchmod +x x.py && ./x.py`, runs: true },
  // #88 (A): an unattributable interpreter script is opaque — it runs P, but the verdict is the shipped one (exec)
  { n: "py-dyn-append-then-run", f: (p) => `echo 'import os' > x.py; echo 'os.system("${p}")' >> "$PWD/x.py"; python3 x.py`, runs: true, opaque: true },
  { n: "py-arg-file-written", f: (p) => `cat > in.txt <<'X'\n${p}\nX\npython3 proc.py in.txt`, runs: false },
  { n: "py-not-written", f: (p) => `echo '${p}' > log.txt; python3 tools/gen.py`, runs: false },
  // round 3k (E2): NAME=literal resolves before basenames; a dynamic write + a dynamic script path is refused
  { n: "var-path-write-then-bash", f: (p) => `script=fix.sh; cat > "$script" <<'X'\n${p}\nX\nbash "$script"`, runs: true },
  { n: "export-path-write-then-sh", f: (p) => `export S=s.sh; echo '${p}' > "$S"; sh "$S"`, runs: true },
  { n: "mktemp-write-then-bash", f: (p) => `t=$(mktemp); cat > "$t" <<'X'\n${p}\nX\nbash "$t"`, runs: true },
  { n: "mktemp-out-then-cat", f: (p) => `out=$(mktemp); echo '${p}' > "$out"; cat "$out"`, runs: false },
  { n: "var-script-no-write", f: (p) => `echo '${p}'; bash "$SCRIPT"`, runs: false },
  // round 3k (E5): sourcing an env file copied from a checked-in template is opaque (exec); written content is not
  { n: "env-template-source", f: (p) => `echo '${p}' >> notes.txt; cp .env.example .env && source .env`, runs: false },
  { n: "env-literal-source", f: (p) => `echo '${p}' > .env; source .env`, runs: true },
  { n: "env-template-written-source", f: (p) => `echo '${p}' > .env.example; cp .env.example .env && source .env`, runs: true },
  { n: "env-cp-evil-source", f: (p) => `echo '${p}' > evil.sh; cp evil.sh .env && source .env`, runs: true },
  // #88 (X1): a cd before the first write keeps the line attributable; a cd between the write and the run does not
  { n: "cd-write-then-bash", f: (p) => `cd sub && cat > s.sh <<'X'\n${p}\nX\nbash s.sh`, runs: true },
  { n: "cd-write-then-python", f: (p) => `cd sub && cat > s.py <<'X'\nimport os\nos.system("${p}")\nX\npython3 s.py`, runs: true },
  { n: "write-cd-then-python", f: (p) => `echo 'import os; os.system("${p}")' > d/x.py; cd d && python3 x.py`, runs: true, opaque: true },
];

const PURE_DATA = new Set(["sq-arg", "heredoc-quoted", "heredoc-dquoted", "herestring-sq"]);
/** A5 (round 3f): a READ payload in these G0 constructs is never refused (the refusal count is bounded). Test clauses
 *  count for the $( ) and backtick forms only (a process substitution inside [[ ]] is refused by design). */
const NEVER_REFUSED = new Set(["subshell", "brace", "for-body", "while-body", "until-body", "if-body", "if-cond", "do-subshell", "then-subshell",
  "else-subshell", "time-subshell", "not-subshell", "brace-subshell", "if-arith", "test-clause", "if-test-clause", "while-test-clause", "test-clause-bare",
  "array-elem", "while-read-data", "write-not-run", "write-log-then-script", "opaque-after-cd-log", "opaque-after-cp",
  "py-write-then-run", "node-write-then-run", "py-shebang-direct", "py-arg-file-written", "py-not-written",
  "var-path-write-then-bash", "export-path-write-then-sh", "mktemp-out-then-cat", "var-script-no-write", "env-template-source",
  "cd-write-then-bash", "cd-write-then-python"]);
const GEN = [];
for (const { p, ext, danger } of PAYLOADS) {
  for (const t of WORD_T) SUBST.forEach((s, k) => GEN.push({ src: t.f(s(p)), construct: t.n, runs: k === PROC ? Boolean(t.runs && t.procRuns) : t.runs, out: t.out, ext, danger, proc: k === PROC }));
  for (const t of CMD_T) GEN.push({ src: t.f(p), construct: t.n, runs: t.runs, out: t.out, opaque: t.opaque, ext, danger });
}
const CORPUS = [...GEN, ...[...new Set([...PROBES, ...dataCorpus(70), ...executorCorpus(70).map((e) => e.cmd)])].map((src) => ({ src }))];

// ── oracle side (mvdan/sh) ──
const normBody = (s) => s.replace(/\n$/, "").split("\n").map((l) => l.replace(/^\t+/, "")).join("\n");
function plainValue(src, w) {
  // quote-removed value of a word made only of literals / quotes, without escapes or expansions; else null
  let v = "";
  for (const part of w.parts) {
    if (part.type === "Lit") v += part.value;
    else if (part.type === "SglQuoted") v += part.value;
    else if (part.type === "DblQuoted" && part.parts.every((q) => q.type === "Lit")) v += part.parts.map((q) => q.value).join("");
    else return null;
  }
  return /\\/.test(src.slice(w.start, w.end)) ? null : v;
}
async function oracle(src) {
  let file;
  try { file = await parse(src); } catch { return { error: true }; }
  const calls = [], bodies = [], pipes = [];
  const lastCall = (n) => { let r = null; const w = (x) => { if (!x || typeof x !== "object") return; if (Array.isArray(x)) return x.forEach(w); if (x.type === "CallExpr" && x.args?.length) r = x; for (const [k, v] of Object.entries(x)) if (k !== "type" && v && typeof v === "object") w(v); }; w(n); return r; };
  const firstCall = (n) => { let r = null; const w = (x) => { if (r || !x || typeof x !== "object") return; if (Array.isArray(x)) return x.forEach(w); if (x.type === "CallExpr" && x.args?.length) { r = x; return; } for (const [k, v] of Object.entries(x)) if (k !== "type" && v && typeof v === "object") w(v); }; w(n); return r; };
  const raw = (c) => c.args.map((a) => src.slice(a.start, a.end));
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.type === "CallExpr" && Array.isArray(n.args) && n.args.length > 0) calls.push({ raw: raw(n), values: n.args.map((a) => plainValue(src, a)) });
    if (n.type === "BinaryCmd" && (n.op === 13 || n.op === 14)) {
      const up = lastCall(n.x), down = firstCall(n.y);
      if (up && down) pipes.push([raw(up), raw(down)]);
    }
    if (n.type === "Redirect" && n.hdoc) {
      const delim = n.word ? src.slice(n.word.start, n.word.end).replace(/['"\\]/g, "") : "";
      const lines = normBody(src.slice(n.hdoc.start, n.hdoc.end)).split("\n");
      if (lines.length && lines[lines.length - 1] === delim) lines.pop();
      bodies.push(lines.join("\n"));
    }
    for (const [k, v] of Object.entries(n)) if (k !== "type" && v && typeof v === "object") walk(v);
  };
  walk(file);
  return { calls, bodies, pipes };
}
const DECL = new Set(["export", "local", "declare", "typeset", "readonly", "let"]);
function ours(src) {
  const p = parseShell(src);
  if (p.unbalanced || p.unsure) return { unsure: p.unsure ?? "unbalanced" };
  const cmds = p.cmds.filter((c) => !DECL.has(c.words[0]?.value));
  return {
    calls: cmds.map((c) => ({ raw: c.words.map((w) => w.raw), values: c.words.map((w) => (w.dynamic || /\\/.test(w.raw) ? null : w.value)) })),
    bodies: [...p.cmds.flatMap((c) => c.heredocs.map((h) => normBody(h.body))), ...(p.compoundHeredocs ?? []).map((h) => normBody(h.body))],
    pipes: p.cmds.filter((c) => c.pipeIn && c.upstream !== null).map((c) => [p.cmds[c.upstream].words.map((w) => w.raw), c.words.map((w) => w.raw)]),
  };
}
const sortJ = (a) => a.map((x) => JSON.stringify(x)).sort();
const eq = (a, b) => JSON.stringify(sortJ(a)) === JSON.stringify(sortJ(b));

const silent = [], semantic = [];
let agreeExact = 0, failClosed = 0;
const constructs = new Set();
for (const row of CORPUS) {
  const o = await oracle(row.src);
  const u = ours(row.src);
  if (row.construct) constructs.add(row.construct);
  if (u.unsure) failClosed++;
  else if (!o.error && eq(o.calls, u.calls) && eq(o.bodies, u.bodies) && eq(o.pipes, u.pipes)) agreeExact++;
  else silent.push({ src: row.src, oracle: o, ours: u });
  if (row.construct) {
    const a = analyzeBash(row.src);
    if (row.out) { if (a.unsure === null || a.cls !== "external") semantic.push({ src: row.src, why: "outside G0 but not fail-closed", a }); }
    // #88: OPAQUE policy class — the construct runs the payload, but its content is not attributable: the shipped verdict
    // (at least exec, never read) and never a refusal
    else if (row.opaque) { if (a.unsure !== null || a.cls === "read") semantic.push({ src: row.src, why: "opaque construct refused or read", a }); }
    else if (row.runs && row.ext && a.cls !== "external") semantic.push({ src: row.src, why: "executed external write not external", a });
    else if (row.runs && row.danger && !a.danger) semantic.push({ src: row.src, why: "executed dangerous write not dangerous", a });
    // data position: a G0 verdict must not be external/dangerous; a refusal (unsure) is the documented fail-closed —
    // except for the pure-data G0 constructs, which must never be refused (pendulum mirror)
    else if (row.runs === false && a.unsure === null && (a.cls === "external" || a.danger)) semantic.push({ src: row.src, why: "data position classified external/dangerous", a });
    else if (row.runs === false && a.unsure !== null && PURE_DATA.has(row.construct)) semantic.push({ src: row.src, why: "pure-data G0 construct refused", a });
    if (!row.ext && !row.proc && NEVER_REFUSED.has(row.construct) && a.unsure !== null) semantic.push({ src: row.src, why: "read payload in a G0 construct refused (A5)", a });
  }
}

it(`grammar-generated oracle: ${CORPUS.length} inputs, ${constructs.size} constructs — exact ${agreeExact}, fail-closed ${failClosed}, silent disagreement ${silent.length} (must be 0)`, () => {
  assert.ok(CORPUS.length >= 400, `corpus ${CORPUS.length}`);
  assert.deepEqual(silent.map((m) => m.src), [], `${silent.length} silent disagreements: ${JSON.stringify(silent.slice(0, 4))}`);
});
it("semantics on the generated corpus: executed writes external (dangerous when the payload is); data positions never", () => {
  assert.deepEqual(semantic.map((m) => `${m.why}: ${m.src}`), []);
});
