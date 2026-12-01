#!/usr/bin/env bash
# nonce-bind-e2e.sh — agent-resume P2-6 e2e with a REAL Claude Code and the fake Messages API (no model calls, no key).
#
#   usage: nonce-bind-e2e.sh <built-worktree> <harness-dir-with-fake_e.py>
#   prerequisites (install steps, not shipped): `claude` (Claude Code 2.1.332 on the dev VM), node, python3, git.
#
# Run A (H2): the agent calls mcp__ar__session_start({mode:"resume", claim:true}); the dedicated SYNC PostToolUse matcher
#   mcp__.*__session_(start|end) → `ar-hook hook-action` binds the nonce to the HOOK session_id. Checks: lease holder ==
#   hook session_id; claim record via "hook"; the claim record is written BEFORE the next tool's PreToolUse intent (N3 d).
# Run C (H3): the worktree marker written by run A's claim → the next session's SessionStart claims tentatively.
# Run D (review 2): a rival takes the task between the MCP call and its PostToolUse; the hook answers REFUSED and the
#   additionalContext of that PostToolUse must appear in the next API request (lane E only verified PreToolUse).
# Run B (N3 b): marker removed, without the binding matcher → the next side-effect PreToolUse consumes the nonce because the MCP
#   server's pid descends from this session's host pid (real process tree); claim record via "pretool".
# Everything lives under a fresh /tmp dir; CLAUDE_CONFIG_DIR is isolated (no owner settings are read or written).
set -u
WT="${1:?built worktree}"; HARNESS="${2:?harness dir}"
D=$(mktemp -d /tmp/arx-c2e.XXXXXX); ROOT="$D/root"; CFG="$D/cfg"; WD="$D/wd"; PORT=18093
mkdir -p "$ROOT" "$CFG" "$WD" "$D/logs"; git init -q "$WD"
FAST="$WT/packages/cli/dist/hook-fast.js"; MCP="$WT/packages/mcp-server/dist/index.js"; CORE="$WT/packages/core/dist/index.js"
SLUG=resume-e2e
cp "$HARNESS/fake_e.py" "$D/fake_e.py"
python3 "$D/fake_e.py" $PORT "$D" & FAKE=$!
trap 'kill $FAKE 2>/dev/null' EXIT

# seed: one finalized session of $SLUG killed mid `npm run migrate`
node --input-type=module -e '
const core = await import(process.argv[1]); core.setRoot(process.argv[2]);
const sid = "dead-e2e-0000-4000-8000-000000000001", ended = new Date(Date.now() - 3600e3).toISOString();
core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: "h", host_pid: null, host_pid_start: null, transcript_path: null,
  cwd0: process.argv[3], git_root: process.argv[3], worktree: null, project_slug: "resume-e2e", task_id: null, started: new Date(Date.now() - 4000e3).toISOString(),
  last_event: ended, finalized_at: ended, end_reason: "killed_mid_tool", end_signals: [], revision: 1 }));
core.appendActionRecord(sid, { ev: "prompt", in: "migrate the cache table" });
core.appendActionRecord(sid, { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "tu-k", in: "npm run migrate", in_sha: "abababababababab" });
' "$CORE" "$ROOT" "$WD"

cat > "$D/script.json" <<EOF
[{"blocks":[{"tool":"ToolSearch","input":{"query":"select:mcp__ar__session_start"}}]},
 {"blocks":[{"tool":"mcp__ar__session_start","input":{"mode":"resume","claim":true,"project":"$SLUG"}}]},
 {"blocks":[{"tool":"Bash","input":{"command":"echo after-claim > after.txt","description":"side effect after the claim"}}]},
 {"blocks":[{"text":"done"}]}]
EOF
cat > "$D/mcp.json" <<EOF
{"mcpServers":{"ar":{"type":"stdio","command":"node","args":["$MCP"],"env":{"AGENT_RECALL_ROOT":"$ROOT"}}}}
EOF
settings() { # $1 = with binding matcher (1/0)
  node -e '
const [fast, root, bind, dir, core] = process.argv.slice(1);
const h = (args) => ({ type: "command", command: `node ${fast} --root ${root} ${args}` });
// bind=2 (run D, review 2): the binding hook is wrapped — a rival live session takes the task first (the race the MCP
// pre-refusal cannot see), then the real binding hook runs on the same stdin and must answer "claim REFUSED … STOP".
const race = { type: "command", command: `sh -c \x27cat > ${dir}/hookin.json; node ${dir}/steal.mjs ${core} ${root}; node ${fast} --root ${root} hook-action --event PostToolUse < ${dir}/hookin.json\x27` };
// SessionStart → full `ar hook-start` (via ar-hook pass-through): it enriches the meta with the host pid (lane A defers
// the parent-chain walk off the per-tool path), which the PreToolUse fallback needs.
// bind=1: the dedicated SYNC matcher for the session tools (+ Bash results). bind=0: no PostToolUse for MCP tools at all
// (stands in for "tool_response not visible"), so only the PreToolUse fallback can bind.
const post = bind === "1"
  ? [{ matcher: "mcp__.*__session_(start|end)", hooks: [h("hook-action --event PostToolUse")] }, { matcher: "Bash", hooks: [h("hook-action --event PostToolUse")] }]
  : bind === "2"
    ? [{ matcher: "mcp__.*__session_(start|end)", hooks: [race] }, { matcher: "Bash", hooks: [h("hook-action --event PostToolUse")] }]
    : [{ matcher: "Bash", hooks: [h("hook-action --event PostToolUse")] }];
process.stdout.write(JSON.stringify({
  // AGENT_RECALL_MCP_SERVERS=ar: the e2e names the server "ar", outside lane A lifecycle allowlist → declare it, so
  // its session_start is classed lifecycle (no intent) exactly like an agent-recall install.
  env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:18093", ANTHROPIC_AUTH_TOKEN: "fake-not-a-secret", CLAUDE_CODE_MAX_RETRIES: "0", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", AGENT_RECALL_MCP_SERVERS: "ar" },
  permissions: { allow: ["Bash", "mcp__ar"] },
  hooks: { SessionStart: [{ hooks: [h("hook-start")] }], PreToolUse: [{ matcher: "Bash|mcp__.*", hooks: [h("hook-pretool")] }], PostToolUse: post },
}));' "$FAST" "$ROOT" "$1" "$D" "$CORE"
}
run() { # $1 label, $2 bind
  settings "$2" > "$D/s_$1.json"
  rm -f "$D/logs/api.jsonl"
  (cd "$WD" && env -u ANTHROPIC_API_KEY -u CLAUDE_CODE_SESSION_ID CLAUDE_CONFIG_DIR="$CFG" ANTHROPIC_BASE_URL=http://127.0.0.1:$PORT ANTHROPIC_AUTH_TOKEN=fake-not-a-secret \
    timeout 120 claude -p "resume the interrupted task" --settings "$D/s_$1.json" --mcp-config "$D/mcp.json" --output-format stream-json --verbose > "$D/logs/$1.stdout.jsonl" 2> "$D/logs/$1.stderr.txt")
  echo "run $1 exit=$?"
  cp "$D/logs/reqlast.json" "$D/logs/$1.req.json" 2>/dev/null; rm -f "$D/logs/reqlast.json"
  node --input-type=module -e '
import * as fs from "node:fs";
const core = await import(process.argv[1]);
core.setRoot(process.argv[2]);
const label = process.argv[3], wantVia = process.argv[4], wantCtx = process.argv[5] ? new RegExp(process.argv[5]) : null;
const reqFile = process.argv[6];
const sids = core.listActionLogSids().filter((s) => !s.startsWith("dead-e2e") && !s.startsWith("rival-")); // the session under test, not the seeded ones
const sid = sids.map((s) => [s, core.readActionMeta(s)]).sort((a, b) => Date.parse(b[1].started) - Date.parse(a[1].started))[0][0];
const recs = core.readActionLog(sid).records;
const claim = recs.find((r) => r.ev === "claim" && r.x?.via === wantVia);
const bashIntent = recs.find((r) => r.ev === "intent" && r.tool === "Bash");
const task = core.listResumableTasks({ slug: "resume-e2e", includeAll: true }).find((c) => c.sids.includes("dead-e2e-0000-4000-8000-000000000001"));
const lease = task ? core.readLease("resume-e2e", task.task_id) : null;
const meta = core.readActionMeta(sid);
const out = {
  label, hook_sid: sid, host_pid: meta?.host_pid, lease_holder: lease?.holder?.host_session_id ?? null, lease_state: lease?.state ?? null,
  claim_via: claim?.x?.via ?? null, claim_outcome: claim?.x?.outcome ?? null,
  claim_before_next_intent: Boolean(claim && bashIntent && recs.indexOf(claim) < recs.indexOf(bashIntent)),
  session_start_intents: recs.filter((r) => r.ev === "intent" && /__session_start$/.test(r.tool ?? "")).length,
  pending_nonces: fs.existsSync(process.argv[2] + "/claims") ? fs.readdirSync(process.argv[2] + "/claims").length : 0,
  // did the binding hook PostToolUse additionalContext reach the model? (the next API request carries it)
  ctx_in_next_request: wantCtx ? (fs.existsSync(reqFile) ? wantCtx.test(fs.readFileSync(reqFile, "utf-8")) : "no-request-captured") : undefined,
};
const refusedRun = wantVia === "hook-refused";
const pass = refusedRun
  ? out.claim_outcome === null && recs.some((r) => r.ev === "claim" && r.reason === "refused" && r.x?.via === "hook") && out.lease_holder === "rival-live-0000-4000-8000-000000000001" && out.ctx_in_next_request === true
  : out.lease_holder === sid && out.claim_via === wantVia && out.claim_outcome !== "refused" && out.pending_nonces === 0 && (wantVia !== "hook" || out.claim_before_next_intent) && (wantCtx ? out.ctx_in_next_request === true : true);
if (refusedRun) out.refused_record = recs.some((r) => r.ev === "claim" && r.reason === "refused" && r.x?.via === "hook");
console.log(JSON.stringify({ ...out, PASS: pass }));
' "$CORE" "$ROOT" "$1" "$3" "${4:-}" "$D/logs/$1.req.json"
}
reset() { # free the lease (release by its holder); $1=1 also removes the worktree marker
node --input-type=module -e '
const core = await import(process.argv[1]); core.setRoot(process.argv[2]);
for (const c of core.listResumableTasks({ slug: "resume-e2e", includeAll: true })) { const l = core.readLease("resume-e2e", c.task_id); if (l?.holder) core.releaseLease("resume-e2e", c.task_id, l.holder.host_session_id, "e2e-reset"); }
' "$CORE" "$ROOT"
[ "$1" = 1 ] && rm -f "$WD/.git/agent-recall-task"
}
cat > "$D/steal.mjs" <<'EOF2'
// a rival LIVE session takes the e2e task (forced) — stands in for another agent winning the race
const core = await import(process.argv[2]); core.setRoot(process.argv[3]);
const rival = "rival-live-0000-4000-8000-000000000001";
core.updateActionMeta(rival, () => ({ sid: rival, host: "claude-code", host_session_id: rival, hostname: "rival-host", host_pid: null, host_pid_start: null, transcript_path: null,
  cwd0: "/tmp", git_root: null, worktree: null, project_slug: "resume-e2e", task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(),
  finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
core.appendActionRecord(rival, { ev: "prompt", in: "rival work" });
for (const c of core.listResumableTasks({ slug: "resume-e2e", includeAll: true })) {
  core.claimLease("resume-e2e", c.task_id, { host: "claude-code", host_session_id: rival, hostname: "rival-host", host_pid: null, host_pid_start: null }, { force: true, reason: "e2e race" });
}
EOF2
run A 1 hook "claim bound — you hold task"
reset 0
# Run C (H3, decision #1): run A's claim wrote the worktree marker; the next session's SessionStart tentatively claims it.
run C 1 hook-start
reset 1
run B 0 pretool
reset 1
# Run D (review 2): REFUSED at bind time; the PostToolUse additionalContext must reach the model.
run D 2 hook-refused "claim REFUSED — task t_[0-9]{8}_[a-z2-7]{6} is held by live claude-code rival-li"
echo "logs: $D"
