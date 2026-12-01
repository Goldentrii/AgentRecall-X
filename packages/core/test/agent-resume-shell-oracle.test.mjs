// agent-resume fix round 3c — differential test: our shell-lite parser vs a REAL shell parser (mvdan/sh through the
// `sh-syntax` WASM build; devDependency, tests only — never on the hook path).
// For every command in the corpus (reviewer probes + both seeded generators) the two must agree on:
//   - the call expressions (each = the list of raw argument words; assignments and redirections excluded),
//     including the ones inside $( ), backticks, <( ), subshells, blocks and if/while/for bodies;
//   - the heredoc bodies;
//   - "cannot parse" (the oracle throws ⇔ we report unbalanced).
// Declarations (export/local/declare/typeset/readonly/let) are not call expressions in mvdan/sh and are left out.
import { it } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { parse } from "sh-syntax";
import { parseShell } from "agent-recall-core";
import { PROBES, dataCorpus, executorCorpus } from "./helpers/shell-corpus.mjs";

const DECL = new Set(["export", "local", "declare", "typeset", "readonly", "let"]);
const normBody = (s) => s.replace(/\n$/, "").split("\n").map((l) => l.replace(/^\t+/, "")).join("\n");
const sortJ = (a) => a.map((x) => JSON.stringify(x)).sort();

async function oracle(src) {
  let file;
  try { file = await parse(src); } catch { return { error: true }; }
  const calls = [], bodies = [];
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.type === "CallExpr" && Array.isArray(n.args) && n.args.length > 0) calls.push(n.args.map((w) => src.slice(w.start, w.end)));
    if (n.type === "Redirect" && n.hdoc) {
      // mvdan's hdoc word ends AFTER the closing delimiter line: drop that line when it is the delimiter
      const delim = n.word ? src.slice(n.word.start, n.word.end).replace(/['"\\]/g, "") : "";
      const lines = normBody(src.slice(n.hdoc.start, n.hdoc.end)).split("\n");
      if (lines.length && lines[lines.length - 1] === delim) lines.pop();
      bodies.push(lines.join("\n"));
    }
    for (const [k, v] of Object.entries(n)) if (k !== "type" && v && typeof v === "object") walk(v);
  };
  walk(file);
  return { calls, bodies };
}

function ours(src) {
  const p = parseShell(src);
  if (p.unbalanced) return { error: true };
  return {
    calls: p.cmds.filter((c) => !DECL.has(c.words[0]?.value)).map((c) => c.words.map((w) => w.raw)),
    bodies: p.cmds.flatMap((c) => c.heredocs.map((h) => normBody(h.body))),
  };
}

const CORPUS = [...new Set([...PROBES, ...dataCorpus(70), ...executorCorpus(70).map((e) => e.cmd)])];
const mismatches = [];
let agree = 0;
for (const src of CORPUS) {
  const o = await oracle(src);
  const u = ours(src);
  const same = o.error
    ? u.error === true
    : !u.error && JSON.stringify(sortJ(o.calls)) === JSON.stringify(sortJ(u.calls)) && JSON.stringify(sortJ(o.bodies)) === JSON.stringify(sortJ(u.bodies));
  if (same) agree++; else mismatches.push({ src, oracle: o, ours: u });
}

it(`shell-lite agrees with mvdan/sh on ${agree}/${CORPUS.length} commands (must be all)`, () => {
  assert.ok(CORPUS.length >= 150, `corpus ${CORPUS.length}`);
  assert.deepEqual(mismatches.map((m) => m.src), [], `${mismatches.length} mismatches: ${JSON.stringify(mismatches.slice(0, 8))}`);
});
