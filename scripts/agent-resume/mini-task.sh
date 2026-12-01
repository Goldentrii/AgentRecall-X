#!/bin/bash
# agent-resume fix round 2: mini real-task check. One scripted `claude -p` task (fake API, 0 real model calls,
# ~50 tool calls: Bash / Write / Read / Edit / Bash), hooks OFF vs ON (the `ar hook-settings` proposal), 3 rounds.
# usage (on the VM): mini-task.sh <repo-dir> <scratch-dir-with-fake_e.py>
set -u
REPO=$1; SRC=$2; ROUNDS=${ROUNDS:-3}; STEP_SLEEP=${STEP_SLEEP:-0}  # STEP_SLEEP: simulated model latency per step (s)
D=/tmp/arx-a; rm -rf "$D"; mkdir -p "$D/logs"
cp "$SRC/fake_e.py" "$D/"
STEP_SLEEP=$STEP_SLEEP python3 - "$D" <<'PY'
import json, sys
D = sys.argv[1]; steps = []; import os; slp = float(os.environ.get("STEP_SLEEP", "0"))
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
if slp:
    for st in steps: st["sleep"] = slp
json.dump(steps, open(f"{D}/script.json", "w"))
PY
ENVJ='{"ANTHROPIC_BASE_URL":"http://127.0.0.1:18083","ANTHROPIC_AUTH_TOKEN":"fake-not-a-secret","CLAUDE_CODE_MAX_RETRIES":"0","DISABLE_AUTOUPDATER":"1","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1"}'
( cd "$REPO" && node packages/cli/dist/index.js hook-settings ) > "$D/hooks.json"
python3 - "$D" "$ENVJ" <<'PY'
import json, sys
D, env = sys.argv[1], json.loads(sys.argv[2])
perm = {"allow": ["Bash", "Write", "Read", "Edit"]}
hooks = json.load(open(f"{D}/hooks.json"))["hooks"]
json.dump({"env": env, "permissions": perm}, open(f"{D}/s_off.json", "w"))
json.dump({"env": env, "permissions": perm, "hooks": hooks}, open(f"{D}/s_on.json", "w"))
PY
python3 "$D/fake_e.py" 18083 "$D" & FP=$!
sleep 1
for r in $(seq 1 $ROUNDS); do
  for mode in off on; do
    rm -rf "$D/wd"; mkdir -p "$D/wd"; rm -f "$D/logs/api.jsonl"
    cd "$D/wd"
    T0=$(date +%s.%N)
    env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR="$D/cfg-$mode-$r" AGENT_RECALL_ROOT="$D/ar-$mode-$r" HOME="$D/home-$mode-$r" \
      ANTHROPIC_BASE_URL=http://127.0.0.1:18083 ANTHROPIC_AUTH_TOKEN=fake-not-a-secret \
      claude -p "do the scripted task" --settings "$D/s_$mode.json" --output-format json > "$D/logs/out-$mode-$r.json" 2> "$D/logs/err-$mode-$r.txt"
    RC=$?; T1=$(date +%s.%N)
    TR=$(ls -t "$D/cfg-$mode-$r"/projects/*/*.jsonl 2>/dev/null | head -1)
    NT=$(grep -o '"type":"tool_use"' "$TR" 2>/dev/null | wc -l)
    NREC=$(cat "$D/ar-$mode-$r"/action-log/*.jsonl 2>/dev/null | wc -l)
    echo "{\"step_sleep_s\":$STEP_SLEEP,\"round\":$r,\"mode\":\"$mode\",\"rc\":$RC,\"wall_s\":$(python3 -c "print(round($T1-$T0,2))"),\"tool_uses\":$NT,\"action_log_lines\":$NREC}"
  done
done
kill $FP
