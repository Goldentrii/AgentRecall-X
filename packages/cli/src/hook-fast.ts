#!/usr/bin/env node
/**
 * hook-fast.ts — `ar-hook`: the light entry for the per-tool-call hooks (agent-resume SPEC §1.3, P1-6).
 *
 * `ar hook-pretool` loads the whole CLI + core (~1.2 s per tool call). This entry imports only
 * `agent-recall-core/action` (action log + scrub + liveness). The rules/corrections pre-action check runs here
 * too (fix round 2), lazily loading `agent-recall-core/advisory` ONLY for a command in the danger table — no
 * hand-off to the full CLI any more.
 *
 *   ar-hook [--root <dir>] [--project <slug>] hook-pretool | hook-action [--event <Name>] | hook-session-end
 * hook-session-end: SessionEnd hooks share a 1.5 s budget, so the record is written here and the finalizer is
 * started DETACHED (`ar finalize <sid>`).
 * Register it with the ABSOLUTE node path (`ar hook-settings` prints the block): a version-manager shim behind
 * `#!/usr/bin/env node` adds 50–300 ms per call.
 * hook-pretool also runs the redo guard (SPEC §2.6) right after the intent write and prints its decision JSON.
 * AR_HOOK_TIMING=1 → one stderr line {"ar_hook_timing":{start,import,stdin,ingest,guard,advise?,exit,advisory}} (ms).
 * Always exits 0. Any other command is passed through to the full CLI.
 */
import module from "node:module";
import { spawnSync, spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// V8 code cache for this entry and everything it imports (Node ≥ 22.1; no-op where unavailable).
try { (module as unknown as { enableCompileCache?: () => unknown }).enableCompileCache?.(); } catch { /* optional */ }

const TIMING = process.env["AR_HOOK_TIMING"] === "1";
const T: Record<string, number | string> = { start: Math.round(performance.now() * 10) / 10 };
let mark = performance.now();
const phase = (name: string): void => {
  if (!TIMING) return;
  const now = performance.now();
  T[name] = Math.round((now - mark) * 10) / 10;
  mark = now;
};

const args = process.argv.slice(2);
const passthrough: string[] = [];
let root: string | undefined;
let project: string | undefined;
for (const flag of ["--root", "--project"]) {
  const i = args.indexOf(flag);
  if (i >= 0 && args[i + 1]) {
    const v = args.splice(i, 2)[1];
    passthrough.push(flag, v);
    if (flag === "--root") root = v; else project = v;
  }
}
const cmd = args[0];
const FULL_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

function bashCommandOf(payload: Record<string, unknown>): string {
  const ti = payload["tool_input"];
  return ti && typeof ti === "object" && typeof (ti as Record<string, unknown>)["command"] === "string" ? ((ti as Record<string, unknown>)["command"] as string) : "";
}

async function main(): Promise<void> {
  if (cmd !== "hook-pretool" && cmd !== "hook-action" && cmd !== "hook-session-end") {
    const r = spawnSync(process.execPath, [FULL_CLI, ...passthrough, ...args], { stdio: "inherit" });
    process.exit(r.status ?? 0);
  }
  const a = await import("agent-recall-core/action");
  if (root) a.setRoot(root);
  phase("import");
  const payload = await a.readHookStdin();
  phase("stdin");
  T["advisory"] = "none";
  if (Object.keys(payload).length === 0) return;
  if (!a.resumeSupported()) {
    // decision #80: resume is POSIX-only — on Windows no action log, redo guard, lease or finalizer; PreToolUse keeps
    // only the pre-action advisory (the 3.6.1 trigger, as the legacy `ar hook-pretool` there)
    const command = cmd === "hook-pretool" ? bashCommandOf(payload) : "";
    if (command && a.pretoolTriggers(command)) {
      const adv = await import("agent-recall-core/advisory");
      const out = a.renderPreToolUseStdout({ decision: null, hits: [], output: null }, (await adv.pretoolAdvisory(command, project ?? "auto")) ?? "");
      if (out) process.stdout.write(out);
    }
    return;
  }
  // agent-resume P2: the lease module is loaded only when this event can touch a lease — the sid is bound to a task, a
  // claim nonce is pending (pretool), or this is a session tool's PostToolUse. Loading it registers lease renewal.
  const sidGuess = typeof payload["session_id"] === "string" ? (payload["session_id"] as string) : process.env["CLAUDE_CODE_SESSION_ID"] ?? "";
  const ei = args.indexOf("--event");
  const ev = cmd === "hook-action" ? (ei >= 0 ? args[ei + 1] : undefined) : cmd === "hook-session-end" ? "SessionEnd" : "PreToolUse";
  const evName = ev ?? (typeof payload["hook_event_name"] === "string" ? (payload["hook_event_name"] as string) : "");
  const sessionToolPost = evName === "PostToolUse" && typeof payload["tool_name"] === "string" && a.SESSION_TOOL_RE.test(payload["tool_name"] as string);
  // Bound sid with a recorded task dir (or a refused claim) → only the light renewal half; a claim to bind (session
  // tool PostToolUse, or a pending nonce at PreToolUse) or an old meta without task_dir → the full lease module.
  const bound = sidGuess ? a.readActionMeta(sidGuess) : null;
  const needFull = sessionToolPost || (cmd === "hook-pretool" && a.hasPendingClaims()) || Boolean(bound?.task_id && !bound.task_dir);
  const R = bound?.task_id || bound?.claim_refused || needFull ? await import("agent-recall-core/lease-renew") : null;
  const L = needFull ? await import("agent-recall-core/lease") : null;
  T["lease"] = L ? "full" : R ? "renew" : "none";
  if (cmd === "hook-session-end") {
    const r = a.ingestHookEvent(payload, { event: "SessionEnd", entry: "ar-hook" });
    phase("ingest");
    // The finalizer gets the root this process resolved (--root, AGENT_RECALL_ROOT or the default) explicitly, as the
    // full CLI's hook-session-end does: it never re-resolves the root from its own environment.
    if (r.sid) spawn(process.execPath, [FULL_CLI, "--root", a.getRoot(), ...(project ? ["--project", project] : []), "finalize", r.sid], { detached: true, stdio: "ignore" }).unref();
    phase("guard");
    return;
  }
  if (cmd === "hook-action") {
    const res = a.ingestHookEvent(payload, { ...(ev ? { event: ev } : {}), entry: "ar-hook" });
    phase("ingest");
    // §2.5 H2/N3 + MED-1/MED-4 (one core step for every entry): the session tool's own PostToolUse binds the claim and
    // tells the agent "bound" / "REFUSED … STOP". Register mcp__.*__session_(start|end) WITHOUT async (ar hook-settings).
    if (L) {
      const o = L.leaseAfterIngest(evName, payload, res);
      if (o.context) process.stdout.write(L.hookContextJson(evName, o.context) + "\n");
    }
    return;
  }
  // LOW (review): a pending claim of this host binds BEFORE the intent is written.
  if (L) L.leaseBeforeIngest("PreToolUse", payload);
  const ing = a.ingestHookEvent({ hook_event_name: "PreToolUse", ...payload }, { event: "PreToolUse", entry: "ar-hook" });
  phase("ingest");
  // §2.5 lease-lost (also after a refused claim): record + warn; the deny decision is the redo guard's G5 (lane G).
  if (ing.sid && R && ing.lease === "lost") process.stderr.write(R.recordLeaseLost(ing.sid, ing.meta) + "\n");
  // SPEC §2.6 redo guard: decision JSON (deny / ask / additionalContext) on stdout. Never throws (fails open).
  const guard = a.runRedoGuard(payload, ing);
  phase("guard");
  const command = bashCommandOf(payload);
  let advisory = "";
  // A blocked call skips the advisory (it would not run anyway); otherwise its text is folded into the decision
  // JSON when there is one, so stdout stays ONE document.
  if (!guard.decision && command && a.isDangerousCommand(command)) {
    const adv = await import("agent-recall-core/advisory");
    advisory = (await adv.pretoolAdvisory(command, project ?? "auto")) ?? "";
    T["advisory"] = "light";
    phase("advise");
  }
  const out = a.renderPreToolUseStdout(guard, advisory);
  if (out) process.stdout.write(out);
}

main().catch(async (e) => {
  try { const a = await import("agent-recall-core/action"); if (root) a.setRoot(root); a.recordHookFailure("ar-hook", e); } catch { /* never throw */ }
}).finally(() => {
  if (TIMING) {
    phase("exit");
    T["total"] = Math.round(performance.now() * 10) / 10;
    process.stderr.write(JSON.stringify({ ar_hook_timing: T }) + "\n");
  }
  // exit only after stdout drained (the decision JSON must reach the host even when stdout is a slow pipe)
  if (process.stdout.writableLength === 0) process.exit(0);
  process.stdout.once("drain", () => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
});
