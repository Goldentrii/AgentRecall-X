#!/bin/bash
# agent-resume SPEC §6 P1-6b: INCREMENTAL end-to-end overhead of the resume hooks.
#   BASELINE  = the owner's installed AgentRecall hook set (SessionStart hook-start; UserPromptSubmit hook-ambient,
#               hook-correction, hook-save; Stop hook-end — full CLI, no per-tool hooks) on the PRE-RESUME build.
#   TREATMENT = the same set on the resume build + the resume registration printed by `ar hook-settings`
#               (shared hooks deduplicated).
# Both arms call node by absolute path. Scripted `claude -p` on lane E's fake API (0 real model calls),
# 50 tool calls (20 Bash / 10 Write / 10 Read / 10 Edit), STEP_SLEEP s of simulated model time per step,
# ROUNDS rounds per arm, arms interleaved. Prints one JSON line per run.
# usage (VM): p1-6b-incremental.sh <base-repo> <treat-repo> <dir-with-fake_e.py>
set -u
BASE=$1; TREAT=$2; SRC=$3; ROUNDS=${ROUNDS:-3}; STEP_SLEEP=${STEP_SLEEP:-3}
D=/tmp/arx-a6b; rm -rf "$D"; mkdir -p "$D/logs"
cp "$SRC/fake_e.py" "$D/"
NODE=$(command -v node); NODE=$(readlink -f "$NODE")
STEP_SLEEP=$STEP_SLEEP python3 - "$D" <<'PY'
import json, sys, os
D = sys.argv[1]; slp = float(os.environ["STEP_SLEEP"]); steps = []
for i in range(10):
    f = f"{D}/wd/f{i}.txt"
    steps += [
        {"blocks": [{"tool": "Bash", "input": {"command": f"echo step {i} >> {D}/wd/log.txt", "description": "log"}}]},
        {"blocks": [{"tool": "Write", "input": {"file_path": f, "content": f"hello {i}\n" * 20}}]},
        {"blocks": [{"tool": "Read", "input": {"file_path": f}}]},
        {"blocks": [{"tool": "Edit", "input": {"file_path": f, "old_string": f"hello {i}\n", "new_string": f"bye {i}\n", "replace_all": True}}]},
        {"blocks": [{"tool": "Bash", "input": {"command": f"wc -l {f}", "description": "count"}}]},
    ]
steps.append({"blocks": [{"text": "all 50 steps done (fake)"}]})
for st in steps:
    if slp: st["sleep"] = slp
json.dump(steps, open(f"{D}/script.json", "w"))
PY
( cd "$TREAT" && "$NODE" packages/cli/dist/index.js hook-settings ) > "$D/resume-hooks.json"
python3 - "$D" "$NODE" "$BASE" "$TREAT" <<'PY'
import json, sys
D, node, base, treat = sys.argv[1:5]
env = {"ANTHROPIC_BASE_URL": "http://127.0.0.1:18084", "ANTHROPIC_AUTH_TOKEN": "fake-not-a-secret", "CLAUDE_CODE_MAX_RETRIES": "0",
       "DISABLE_AUTOUPDATER": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
perm = {"allow": ["Bash", "Write", "Read", "Edit"]}
def owner_set(repo):
    c = lambda sub: {"type": "command", "command": f"{node} {repo}/packages/cli/dist/index.js {sub}"}
    return {"SessionStart": [{"hooks": [c("hook-start")]}],
            "UserPromptSubmit": [{"hooks": [c("hook-ambient"), c("hook-correction"), c("hook-save")]}],
            "Stop": [{"hooks": [c("hook-end")]}]}
treat_hooks = owner_set(treat)
resume = json.load(open(f"{D}/resume-hooks.json"))["hooks"]
for ev, groups in resume.items():
    have = {h["command"] for g in treat_hooks.get(ev, []) for h in g["hooks"]}
    for g in groups:
        hs = [h for h in g["hooks"] if h["command"] not in have]
        if hs: treat_hooks.setdefault(ev, []).append({**g, "hooks": hs})
json.dump({"env": env, "permissions": perm, "hooks": owner_set(base)}, open(f"{D}/s_base.json", "w"), indent=1)
json.dump({"env": env, "permissions": perm, "hooks": treat_hooks}, open(f"{D}/s_treat.json", "w"), indent=1)
PY
python3 "$D/fake_e.py" 18084 "$D" & FP=$!
sleep 1
for r in $(seq 1 "$ROUNDS"); do
  for arm in base treat; do
    rm -rf "$D/wd"; mkdir -p "$D/wd"; cd "$D/wd"
    T0=$(date +%s.%N)
    env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR="$D/cfg-$arm-$r" AGENT_RECALL_ROOT="$D/ar-$arm-$r" HOME="$D/home-$arm-$r" \
      ANTHROPIC_BASE_URL=http://127.0.0.1:18084 ANTHROPIC_AUTH_TOKEN=fake-not-a-secret \
      claude -p "do the scripted task" --settings "$D/s_$arm.json" --output-format json > "$D/logs/out-$arm-$r.json" 2> "$D/logs/err-$arm-$r.txt"
    RC=$?; T1=$(date +%s.%N)
    TR=$(ls -t "$D/cfg-$arm-$r"/projects/*/*.jsonl 2>/dev/null | head -1)
    NT=$(grep -o '"type":"tool_use"' "$TR" 2>/dev/null | wc -l)
    NREC=$(cat "$D/ar-$arm-$r"/action-log/*.jsonl 2>/dev/null | wc -l)
    echo "{\"step_sleep_s\":$STEP_SLEEP,\"round\":$r,\"arm\":\"$arm\",\"rc\":$RC,\"wall_s\":$(python3 -c "print(round($T1-$T0,2))"),\"tool_uses\":$NT,\"action_log_lines\":$NREC}"
  done
done
kill $FP
cp "$D/s_base.json" "$D/s_treat.json" "$D/logs/" 2>/dev/null
