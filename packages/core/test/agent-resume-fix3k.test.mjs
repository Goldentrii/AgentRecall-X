// agent-resume — round 3k (RB-1, release blockers before the first npm release of agent resume; R-A-review-10 E1/E2/E5).
//   E1 — an INTERPRETER script written in the line and run (`python|python3|node|ruby|perl|php|bun|deno [opts] FILE`, or
//        `./FILE` whose literal shebang names one of them) is a script execution for C2. Discriminator: the FILE operand
//        the interpreter runs (not an argument file, not `-c`/`-e` code, not `-m` module) was written earlier in this line.
//        Attributable literal content → scanned by the existing interpreter-body heuristics (URLs / DSNs, quoted strings
//        that parse as external commands, SQL, danger rows) → external when they fire, else exec (floor, never read).
//        Decision #88 (A): written but NOT attributable → opaque exec, the shipped (pre-RB-1) verdict — never
//        `unattributable-script`, and a tracked write whose content is not literal (another program's output, an
//        unquoted heredoc with expansions) is not attributable either → opaque exec, never `stdin-to-executor` (the shell
//        forms keep 3j's refusal). Not written in the line → opaque exec.
//   E2 — a `$NAME` / `${NAME}` path word stands for the literal assigned by `NAME=…` / `export NAME=…` earlier in the line
//        when that assignment is the SOLE binding of NAME in the line (top level); resolved before basenames are taken for
//        write targets and executed paths. A line that writes to a fully dynamic target AND runs a fully dynamic script
//        path (no literal basename: `t=$(mktemp); cat > "$t" …; bash "$t"`) → `unattributable-script`. Discriminator:
//        the line itself both produced an unseen file and ran an unseen path. Mirrors: no same-line write → opaque exec.
//   E5 — `cp|install SRC DST` with SRC named `*.example|*.sample|*.template|*.dist|*.default` (and SRC not itself written
//        earlier in the line), DST then `source`d / `.`'d → opaque exec, not refused. Discriminator: DST holds the checked-in
//        template's pre-existing content, not content produced in this line. Mirrors: DST also written in the line, SRC not
//        a template name, or the template written in the line → classified / refused as before.
//   X1 — decision #88: a cwd change (cd / pushd / popd) BEFORE the first write in the line does not break attribution
//        (the write and the run share the new cwd); one between the first write and the run still does, unless the run
//        path is absolute and was itself a literal write target. With any cwd change in the line, a run basename written
//        under two spellings (`s` and `../s`, `/tmp/x.sh` and `x.sh`) is ambiguous → not attributed. Shell AND
//        interpreter scripts; for shell scripts the #71 evidence rule is unchanged.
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
const is = (cls, danger) => (a) => { assert.equal(a.cls, cls, JSON.stringify(a)); if (danger !== undefined) assert.equal(a.danger, danger, JSON.stringify(a)); };
const notRead = (a) => assert.notEqual(a.cls, "read");
const notExt = (a) => assert.notEqual(a.cls, "external", JSON.stringify(a));

describe("E1: an interpreter script written in the line and run → its literal content is scanned", () => {
  for (const [c, cls, danger] of [
    [`cat > x.py <<'X'\nimport os\nos.system("${P}")\nX\npython3 x.py`, "external", true],
    [`cat > x.py <<'X'\nimport subprocess\nsubprocess.run("${P}", shell=True)\nX\npython x.py`, "external", true],
    [`cat > s.js <<'X'\nrequire('child_process').execSync('${P}')\nX\nnode s.js`, "external", true],
    [`cat > s.mjs <<'X'\nimport { execSync } from 'node:child_process'\nexecSync('${P}')\nX\nnode s.mjs`, "external", true],
    [`cat > r.rb <<'X'\nsystem('${P}')\nX\nruby r.rb`, "external", true],
    [`cat > p.pl <<'X'\nsystem("${P}");\nX\nperl p.pl`, "external", true],
    [`cat > p.php <<'X'\n<?php exec('${P}');\nX\nphp p.php`, "external", true],
    [`cat > s.ts <<'X'\nBun.spawnSync(['sh', '-c', '${P}'])\nX\nbun run s.ts`, "external", true],
    [`cat > s.ts <<'X'\nnew Deno.Command('sh', { args: ['-c', '${P}'] }).outputSync()\nX\ndeno run -A s.ts`, "external", true],
    [`cat > h.py <<'X'\nimport requests\nrequests.post("https://x.test/hook", json={"a": 1})\nX\npython3 h.py`, "external", false],
    [`cat > f.mjs <<'X'\nawait fetch('https://x.test/api', { method: 'POST', body: '{}' })\nX\nnode f.mjs`, "external", false],
    [`cat > m.py <<'X'\nimport psycopg2\npsycopg2.connect("postgres://db.internal/app")\nX\npython3 m.py`, "external", false],
    [`cat > d.py <<'X'\nimport sqlite3\nsqlite3.connect('a.db').execute('DROP TABLE users')\nX\npython3 d.py`, "exec", true],
    // options before FILE, arguments after it, tee / echo / printf writers, a shebang'd ./FILE
    [`cat > x.py <<'X'\nimport os\nos.system("${P}")\nX\npython3 -u -W ignore x.py --dry-run a b`, "external", true],
    [`cat > s.js <<'X'\nrequire('child_process').execSync('${P}')\nX\nnode --no-warnings -r ./env.js s.js`, "external", true],
    [`echo 'import os; os.system("${P}")' > x.py; python3 x.py`, "external", true],
    [`printf 'import os\\nos.system("${P}")\\n' > x.py && python3 ./x.py`, "external", true],
    [`cat <<'X' | tee x.py > /dev/null\nimport os\nos.system("${P}")\nX\npython3 x.py`, "external", true],
    [`cat > x.py <<'X'\n#!/usr/bin/env python3\nimport os\nos.system("${P}")\nX\nchmod +x x.py && ./x.py`, "external", true],
    // X1: a cd before the first write keeps the line attributable
    [`cd w; cat > x.py <<'X'\nimport os\nos.system("${P}")\nX\npython3 x.py`, "external", true],
  ]) IN(c, is(cls, danger));
});

describe("E1 floor: a written interpreter script whose content is all reads → exec, never read, never refused", () => {
  for (const c of [
    "cat > x.py <<'X'\nimport json\nprint(json.load(open('a.json'))['v'])\nX\npython3 x.py",
    "echo 'console.log(1)' > s.js && node s.js",
    // a python ./FILE (shebang) is python, not shell: `def f():` is not a shell function definition
    "cat > x.py <<'X'\n#!/usr/bin/env python3\ndef f():\n    print('hi')\nf()\nX\nchmod +x x.py && ./x.py",
  ]) IN(c, (a) => { assert.equal(a.cls, "exec", JSON.stringify(a)); assert.equal(a.danger, false); });
});

describe("E1 (A, #88): written but not attributable → opaque exec (the shipped verdict), never refused, never read", () => {
  for (const c of [
    `echo 'import os' > x.py; echo 'os.system("${P}")' >> "$PWD/x.py"; python3 x.py`,
    `cat > a.py <<'X'\nimport os\nos.system("${P}")\nX\ncp a.py b.py; python3 b.py`,
    `cat > s.js <<'X'\nrequire('child_process').execSync('${P}')\nX\nmv s.js t.js && node t.js`,
    "sed -i 's/a/b/' x.py && python3 x.py",
    `echo 'import os; os.system("${P}")' > d/x.py; cd d && python3 x.py`, // cd between the write and the run
    `t=$(mktemp); cat > "$t" <<'X'\nimport os\nos.system("${P}")\nX\npython3 "$t"`, // E2 dynamic write + dynamic run
  ]) IN(c, is("exec"));
  IN("curl -sSo i.py https://x.test/i.py && python3 i.py", (a) => assert.equal(a.cls, "external")); // curl itself is external
  // a tracked write whose content is not literal cannot be attributed either → the shipped verdict (measured: 43 real
  // lines, mostly python in unquoted heredocs with `$`, would otherwise be new refusals)
  for (const c of ["npm run gen > g.js; node g.js", `python3 gen.py > out.py && python3 out.py`, `echo "$CODE" > x.py; python3 x.py`,
    "cd x && npm run gen > g.js && node g.js", 'cd x && cat > s.py <<EOF\nimport os\nprint("$HOME")\nEOF\npython3 s.py']) IN(c, is("exec"));
  // mirrors: the SHELL forms keep 3j's refusal (#71 unchanged)
  for (const c of ["npm run gen > g.sh; bash g.sh", 'cat > s.sh <<EOF\necho "$X"\nEOF\nbash s.sh', `echo "$CODE" > s; sh s`]) OUT(c, "stdin-to-executor");
});

describe("E1 mirrors: the interpreter's FILE was not written in the line → opaque exec (unchanged), never refused", () => {
  for (const c of [
    "python3 x.py", "node scripts/build.js", "echo hi > log.txt; python3 tools/gen.py", "python3 -m pytest tests/ -q > out.txt; python3 -m pytest",
    "cd sub && python3 run.py > out.log 2>&1", "npm run build > build.log 2>&1 && node dist/index.js",
    // the written file is an ARGUMENT (data), not the script
    `cat > in.txt <<'X'\n${P}\nX\npython3 proc.py in.txt`, `echo '${P}' > cmds.txt && node replay.js cmds.txt`,
    // code options / module mode: no script FILE
    `echo '{}' > a.json && node -e "console.log(require('./a.json'))"`, "echo x > a.py; python3 -c 'print(1)' a.py", "echo x > http.py; python3 -m http.server",
    "python3 x.py > x.log; cat x.log",
  ]) IN(c, notExt);
  it("an interpreter script not written in the line stays exec (never read)", () => {
    for (const c of ["python3 x.py", "echo hi > log.txt; node s.js"]) assert.equal(analyzeBash(c).cls, "exec");
  });
});

describe("E2: NAME=literal earlier in the line resolves before basenames (attributed when the line is attributable)", () => {
  for (const [c, cls] of [
    [`script=fix.sh; cat > "$script" <<'EOF'\n${P}\nEOF\nbash "$script"`, "external"],
    [`script=/tmp/fix.sh; cat > "$script" <<'EOF'\n${P}\nEOF\nbash "$script"`, "external"],
    [`export S=s.sh; echo '${P}' > "$S"; sh "$S"`, "external"],
    [`S=s.sh; echo '${P}' > "\${S}"; source "\${S}"`, "external"],
    [`F=x.py; cat > "$F" <<'X'\nimport os\nos.system("${P}")\nX\npython3 "$F"`, "external"],
    [`script=fix.sh; echo 'ls' > "$script"; bash "$script"`, "exec"],
    [`S=s.sh; cd w; echo '${P}' > "$S"; bash "$S"`, "external"], // X1: the cd precedes the first write
  ]) IN(c, is(cls));
});

describe("E2: refused — resolved with evidence but unattributable, or a dynamic write AND a dynamic script path", () => {
  for (const c of [
    `S=s.sh; echo '${P}' > "$S"; cd w; bash "$S"`, // a cd between the write and the run
    `t=$(mktemp); cat > "$t" <<'EOF'\n${P}\nEOF\nbash "$t"`,
    `t=$(mktemp); echo '${P}' > "$t"; source "$t"`,
    `t=$(mktemp); printf '%s\n' '${P}' | tee "$t" > /dev/null; sh "$t"`,
    `t=$(mktemp -d); cat > "$t/run.sh" <<'EOF'\n${P}\nEOF\nbash "$t/run.sh"`,
    // not the sole binding of NAME → unresolved (fully dynamic on both sides)
    `s=a.sh; s=b.sh; echo '${P}' > "$s"; bash "$s"`,
    `for s in a.sh; do echo '${P}' > "$s"; bash "$s"; done`,
  ]) OUT(c, "unattributable-script");
});

describe("E2 mirrors: no same-line write of an unseen file, or the dynamic write is not run → not refused", () => {
  for (const c of [
    `bash "$SCRIPT"`, `echo hi > log.txt; bash "$SCRIPT"`, `script=fix.sh; bash "$script"`,
    `out=$(mktemp); npm test > "$out" 2>&1; cat "$out"`, `out=$(mktemp); echo '${P}' > "$out"; tail -5 "$out"; rm -f "$out"`,
    `LOG=build.log; npm run build > "$LOG" 2>&1; bash scripts/check.sh`, `S=deploy-check.sh; echo hi > log.txt; bash scripts/build.sh`,
  ]) IN(c, (a) => { notExt(a); notRead(a); });
  it("a prefix assignment (`S=x cmd`) is not a binding of the shell variable: never used to attribute", () => {
    const a = analyzeBash(`echo '${P}' > s.sh; S=s.sh bash "$S"`);
    assert.equal(a.unsure, null, JSON.stringify(a));
    assert.equal(a.cls, "exec");
  });
});

describe("E5: an env file instantiated from a checked-in template and then sourced → opaque exec, not refused", () => {
  for (const c of [
    "cp .env.example .env && source .env", "cp .env.example .env && . ./.env", "cp .env.sample .env; set -a; source .env; set +a",
    "cp config/env.template .env.local && source .env.local", "cp .env.dist .env && . .env", "cp settings.default settings && source settings",
    "install -m 600 .env.example .env && source .env", "[ -f .env ] || cp .env.example .env; source .env",
    "cp -n .env.example .env 2>/dev/null; source .env && npm test", "cd app && cp .env.example .env && source .env",
  ]) IN(c, (a) => { assert.equal(a.cls, "exec", JSON.stringify(a)); assert.equal(a.danger, false); });
});

describe("E5 mirrors: the sourced file's content is produced in the line → classified or refused as before", () => {
  IN("echo 'curl -X POST https://x.test/a' > .env; source .env", is("external"));
  for (const c of [
    `cp .env.example .env && echo '${P}' >> .env && source .env`, // the template copy is then written in the line
    "cp .env.example .env && sed -i 's/A=1/A=2/' .env && source .env",
    `cp evil.sh .env && source .env`, // evidence: SRC is not a template name
    `echo '${P}' > .env.example; cp .env.example .env && source .env`, // the template itself is written in the line
    "cp .env.example .env && bash .env", // scope (RB-1 brief): only `source` / `.` of the template copy is exempt
  ]) OUT(c, "unattributable-script");
  for (const c of ["npm run env > .env; source .env", `echo "TOKEN=$(gen)" > .env; source .env`]) OUT(c, "stdin-to-executor");
});

describe("X1 (#88): a cwd change before the first write keeps attribution (shell and interpreter scripts)", () => {
  for (const [c, cls] of [
    [`cd x && cat > s.sh <<'X'\n${P}\nX\nbash s.sh`, "external"],
    [`cd x && cat > s.py <<'X'\nimport os\nos.system("${P}")\nX\npython3 s.py`, "external"],
    [`pushd x > /dev/null; echo '${P}' > s; sh s`, "external"],
    ["cd x; echo 'ls' > s; bash s", "exec"],
    ["cd x && cat > s.py <<'X'\nprint(1)\nX\npython3 s.py", "exec"],
    // a cd between the write and the run: an absolute run path that was itself a literal write target is cwd-independent
    [`cat > /tmp/x.py <<'X'\nimport os\nos.system("${P}")\nX\ncd proj && python3 /tmp/x.py`, "external"],
    [`echo '${P}' > /tmp/s.sh; cd proj; bash /tmp/s.sh`, "external"],
  ]) IN(c, is(cls));
});

describe("X1 mirrors: a cd between the write and the run, or a run file written under two spellings → still refused (shell)", () => {
  for (const c of [
    `echo '${P}' > d/s; cd d && sh s`, `cd d; echo '${P}' > s; cd ..; sh d/s`, `echo '${P}' > s; cd sub; bash s`,
    `echo '${P}' > /tmp/s.sh; cd /tmp; bash s.sh`, // relative run after the cd
    `cat > /tmp/x.sh <<'X'\nls\nX\ncd /tmp; echo '${P}' >> x.sh; bash /tmp/x.sh`, // the absolute file also written as x.sh
    `(cd d && echo 'ls' > s && echo '${P}' > ../s); bash s`, // a subshell cd: s and ../s
    `cd d; echo 'ls' > s; echo '${P}' > /srv/d/s; bash s`, // two spellings of one basename after a cd
  ]) OUT(c, "unattributable-script");
});

describe("review-1 F1: one basename written under two spellings is never attributed, with or without a cd", () => {
  for (const c of [
    `echo 'true' > s; echo '${P}' > /w/s; sh s`, `echo 'true' > s; cat > /w/s <<'X'\n${P}\nX\nbash s`,
    `cat > s <<'X'\ntrue\nX\necho '${P}' > /w/./s; bash ./s`,
    // coarse by design: the guard compares basenames, not file identity
    `echo 'ls' > a/run.sh; echo '${P}' > b/run.sh; bash a/run.sh`,
  ]) OUT(c, "unattributable-script");
  // interpreter scripts (#88 A): not attributed → the shipped verdict
  IN(`echo 'import os; os.system("${P}")' > x.py; echo 'print(1)' > /w/x.py; python3 x.py`, is("exec"));
  // mirrors: ONE spelling written twice still attributes (`./s` normalizes to `s`)
  IN("echo 'ls' > s; echo 'pwd' >> s; bash s", is("exec"));
  IN(`echo '${P}' > s; echo 'ls' >> s; bash s`, is("external"));
  IN(`cat > s <<'X'\nls\nX\necho '${P}' >> ./s; bash s`, is("external"));
});

describe("review-1 F3: `${NAME:-lit}` / `${NAME-lit}` with NAME unbound in the line uses the literal default", () => {
  for (const c of [`echo '${P}' > y.sh; bash "\${s:-y.sh}"`, `echo '${P}' > y.sh; sh "\${s-y.sh}"`, `echo '${P}' > y.sh; source \${s:-y.sh}`]) IN(c, is("external"));
  IN(`echo 'ls' > y.sh; bash "\${s:-y.sh}"`, is("exec"));
  // mirrors: a sole binding wins over the default; a non-sole binding leaves the path unresolved (opaque)
  for (const c of [`s=z.sh; echo '${P}' > y.sh; bash "\${s:-y.sh}"`, `echo '${P}' > y.sh; for s in a; do bash "\${s:-y.sh}"; done`, `bash "\${s:-y.sh}"`]) IN(c, is("exec"));
});

describe("review-1 F4: declare/local/typeset -n namerefs are not bindings (the path stays unresolved)", () => {
  for (const c of [`declare -n s=t2; echo '${P}' > t2; bash "$s"`, `local -n s=t2; echo '${P}' > t2; bash "$s"`,
    `typeset -n s=t2; echo '${P}' > t2; bash "$s"`, `declare -rn s=t2; echo '${P}' > t2; bash "$s"`]) IN(c, is("exec"));
  IN(`declare s=t2; echo '${P}' > t2; bash "$s"`, is("external")); // mirror: a plain declare still binds
});
