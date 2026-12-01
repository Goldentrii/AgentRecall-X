#!/usr/bin/env node
// agent-resume round 3d — pendulum guard: how often does the accepted-grammar (G0) classifier refuse REAL commands?
// Reads the Bash commands of the local Claude Code transcripts (<CLAUDE_CONFIG_DIR|~/.claude>/projects/**/*.jsonl)
// and prints AGGREGATE NUMBERS ONLY: total, % unsure, histograms of reason codes (first reason per line, ALL reasons per
// line, and lines whose ONLY reason is X — round 3h: the first-reason histogram alone is a lower bound for a fix),
// % external, % dangerous, class distribution.
// Transcripts are private and this repo is public: no command text is ever printed. `--examples <file>` writes the
// refused commands to a 0600 file OUTSIDE the repo for local inspection only (never commit or report it).
// usage (VM, repo root, after `npm run build`): node scripts/agent-resume/unsure-rate.mjs [--examples /tmp/x.jsonl]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const core = await import(pathToFileURL(path.resolve("packages/core/dist/index.js")).href);
const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
const exIdx = process.argv.indexOf("--examples");
const examplesFile = exIdx > 0 ? process.argv[exIdx + 1] : null;
if (examplesFile && path.resolve(examplesFile).startsWith(path.resolve("."))) throw new Error("--examples must be outside the repository");

function* files(dir) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (e.name.endsWith(".jsonl")) yield p;
  }
}

const reasons = {}, reasonsAll = {}, reasonsOnly = {};
let multi = 0;
let total = 0, unsure = 0, external = 0, dangerous = 0, transcripts = 0;
const classes = {};
const examples = [];
for (const f of files(root)) {
  transcripts++;
  let text = "";
  try { text = fs.readFileSync(f, "utf-8"); } catch { continue; }
  for (const line of text.split("\n")) {
    if (!line.includes('"tool_use"') || !line.includes('"Bash"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const content = rec?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type !== "tool_use" || b.name !== "Bash" || typeof b.input?.command !== "string") continue;
      total++;
      const v = core.analyzeBash(b.input.command);
      classes[v.cls] = (classes[v.cls] ?? 0) + 1;
      if (v.cls === "external") external++;
      if (v.danger) dangerous++;
      if (v.unsure) {
        unsure++;
        reasons[v.unsure] = (reasons[v.unsure] ?? 0) + 1;
        const all = core.analyzeCommand(b.input.command).reasons ?? [v.unsure];
        for (const r of all) reasonsAll[r] = (reasonsAll[r] ?? 0) + 1;
        if (all.length === 1) reasonsOnly[all[0]] = (reasonsOnly[all[0]] ?? 0) + 1; else multi++;
        if (examplesFile) examples.push({ reason: v.unsure, reasons: all, command: b.input.command });
      }
    }
  }
}
const pct = (n) => (total ? +((100 * n) / total).toFixed(2) : 0);
if (examplesFile) fs.writeFileSync(examplesFile, examples.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 });
console.log(JSON.stringify({
  transcripts, bash_commands: total,
  unsure_pct: pct(unsure), unsure: unsure, unsure_reasons_first: reasons, unsure_reasons_all_lines: reasonsAll,
  unsure_reasons_only: reasonsOnly, unsure_lines_with_several_reasons: multi,
  external_pct: pct(external), dangerous_pct: pct(dangerous), classes,
  target_unsure_pct_max: 2, verdict: total < 100 ? `NOT MEANINGFUL (n=${total} < 100)` : pct(unsure) <= 2 ? "PASS" : "FAIL",
}, null, 1));
