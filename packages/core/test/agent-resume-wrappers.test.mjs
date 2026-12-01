// agent-resume: prefix wrappers (env, sudo, nice, timeout, nohup, stdbuf, ionice, time, doas, exec, npx, chronic)
// are parsed from ONE option table each. A wrapper's own options are recognized only in its option region, before
// the command word; everything after the command word belongs to the command. Property: for every wrapper W and every
// payload P with flags (chosen to collide with the wrappers' own options), commandsDeep(`W P`) === commandsDeep(P).
// Lane G (a5a16dd) found the instance: `env X=1 curl -s -S -f …` read curl's -S as `env -S`.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { commandsDeep, classifyBash, isDangerousCommand, segments, naiveSegments } from "agent-recall-core";

const PAYLOADS = [
  "curl -s -S -f -X POST --data v=1 https://x.test/a",
  "curl -u u:p -C - -o out.bin -T up.bin https://x.test/f",
  "git -C repo push origin main",
  "grep -i -n -e pat -- file.txt",
  "sort -k 2 -t , -S 1M -o out.csv data.csv",
  "rsync -a -v -e ssh -p src/ host.test:dst/",
  "make -f Makefile -C dir -j 4 -o skip",
  "docker run -i -t -u 1000 -e K=V img",
  "npm publish --tag next --access public",
  "tar -c -f out.tar -p -h -0 dir",
  "ls -c -n -p -t -a",
  "npm -c x run build --split-string y",
];

const WRAPPERS = [
  // env: -i -0 -v, -u NAME, -C DIR, -P/-L/-U/-a ARG, `--`, lone `-`, NAME=value
  "env X=1", "env -i X=1", "env -i", "env -0 X=1", "env -v", "env -u HOME", "env -uHOME", "env --unset HOME", "env --unset=HOME",
  "env -C /tmp", "env --chdir /tmp", "env -i -u HOME -C /tmp X=1 Y=2", "env --", "env - X=1", "env -i -- X=1", "env -iu HOME X=1",
  // sudo: -u/-g/-C/-D/-p/-R/-r/-t/-T/-U ARG, flags, --user ARG, NAME=value; -h takes no separate argument
  "sudo", "sudo -u bob", "sudo -ubob", "sudo --user bob", "sudo --user=bob", "sudo -E -H -n", "sudo -u bob -g staff -C 5", "sudo -u bob X=1",
  "sudo --", "sudo -h", "sudo -D /tmp -p pw -T 30", "sudo --chdir /tmp --preserve-env",
  // nice / timeout / nohup / stdbuf / ionice / time
  "nice", "nice -n 5", "nice -5", "nice --adjustment 5", "nice --adjustment=5", "nice -n5",
  "timeout 5", "timeout -s KILL 5", "timeout --signal KILL 5s", "timeout -k 2 5", "timeout --preserve-status --foreground 1m", "timeout -s9 5", "timeout -v 5",
  "nohup", "nohup --",
  "stdbuf -oL", "stdbuf -o L", "stdbuf -i0 -e L", "stdbuf --output=L", "stdbuf --output L -e 0",
  "ionice -c 3", "ionice -c 2 -n 7", "ionice -t -c 3", "ionice --class 3", "ionice --classdata 4 -c2",
  "time", "time -p", "/usr/bin/time -f %e", "/usr/bin/time -o t.log -a", "/usr/bin/time --format=%e -v", "command time -f %e", "X=1 time -f %e",
  // the rest of the table
  "doas -u bob", "exec -a name", "npx -p pkg", "chronic -e", "command", "builtin",
  // nested
  "sudo -u bob nice -n 5 timeout -s KILL 10 env -u HOME X=1", "env -i nohup stdbuf -oL ionice -c 3",
];

describe("wrappers: commandsDeep(W P) equals commandsDeep(P)", () => {
  for (const p of PAYLOADS) {
    it(p, () => {
      const want = commandsDeep(p);
      const bad = [];
      for (const w of WRAPPERS) {
        const got = commandsDeep(`${w} ${p}`);
        if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${w} → ${JSON.stringify(got)}`);
      }
      assert.deepEqual(bad, [], `want ${JSON.stringify(want)}`);
    });
  }

  it("the reported instance: env X=1 curl … -S … keeps the curl command whole", () => {
    const p = "curl -s -S -f -X POST --data v=1 U";
    assert.deepEqual(commandsDeep(`env X=1 ${p}`), commandsDeep(p));
    assert.equal(classifyBash(`env X=1 ${p}`), classifyBash(p));
  });
});

describe("wrapper split-string options stay executors (only inside the option region)", () => {
  for (const c of ["env -S 'git push origin main'", "env -i -S 'git push origin main'", "env -S'git push origin main'",
    "env --split-string='git push origin main'", "env --split-string 'git push origin main'", "env -iS 'git push origin main'",
    "env -u HOME -S 'git push origin main'", "sudo env -S 'git push origin main'", "env X=1 -S 'git push origin main'",
    "npx -c 'git push origin main'", "npx --call 'git push origin main'", "npx --call='git push origin main'"]) {
    it(c, () => {
      assert.ok(commandsDeep(c).includes("git push origin main"), JSON.stringify(commandsDeep(c)));
      assert.equal(isDangerousCommand(c), true);
    });
  }
  it("a payload's own -S / -c is not the wrapper's: env curl -S …, npx foo -c x", () => {
    assert.ok(!commandsDeep("env curl -S 'git push origin main' U").includes("git push origin main"));
    assert.ok(!commandsDeep("npx eslint -c 'git push origin main' .").includes("git push origin main"));
  });
});

describe("executors with an option region (same class): runuser, watch", () => {
  const P = "curl -c jar -s -S -X POST https://x.test/a";
  it("runuser -u bob -- P: the payload's -c is not runuser's", () => {
    assert.deepEqual(commandsDeep(`runuser -u bob -- ${P}`).slice(1), commandsDeep(P));
    assert.equal(classifyBash(`runuser -u bob -- ${P}`), classifyBash(P));
  });
  it("runuser -c before `--` still executes its string", () => {
    assert.ok(commandsDeep("runuser -u bob -c 'git push origin main'").includes("git push origin main"));
  });
  it("watch -d P: -d takes no separate argument (optional, attached only)", () => {
    const got = commandsDeep(`watch -d ${P}`);
    for (const c of commandsDeep(P)) assert.ok(got.includes(c), JSON.stringify(got));
    assert.equal(classifyBash(`watch -d ${P}`), "external");
  });
});

// One definition of wrapper stripping (coordinator, 2026-12-01): segments() (lane G's effect key) and the naive
// second opinion take their text from the first word that remains after the same WRAPPERS table — no regex copy.
describe("segments / naiveSegments strip wrappers with the same table as commandsDeep", () => {
  it("segments(env -u HOME curl -X POST U) → curl -X POST U", () => assert.deepEqual(segments("env -u HOME curl -X POST U"), ["curl -X POST U"]));
  it("segments(nice -n 5 timeout 10 git push) → git push", () => assert.deepEqual(segments("nice -n 5 timeout 10 git push"), ["git push"]));
  it("as written from the command word on: redirections kept, assignments and comments dropped", () => {
    assert.deepEqual(segments("sudo -u bob X=1 make build 2>&1 | tee log  # note"), ["make build 2>&1", "tee log"]);
    assert.deepEqual(segments("Y=2 env -i curl -s U && nohup git push"), ["curl -s U", "git push"]);
  });
  it("a bare wrapper (nothing left to run) and a split-string wrapper are kept as written", () => {
    assert.deepEqual(segments("sudo -s"), ["sudo -s"]);
    assert.deepEqual(segments("env -S 'git push origin main'"), ["env -S 'git push origin main'"]);
  });
  for (const p of PAYLOADS) {
    it(`property: segments(W P) = segments(P), naiveSegments(W P) = naiveSegments(P), inside bash -c too: ${p}`, () => {
      const bad = [];
      for (const w of WRAPPERS) {
        if (JSON.stringify(segments(`${w} ${p}`)) !== JSON.stringify(segments(p))) bad.push(`segments: ${w} → ${JSON.stringify(segments(`${w} ${p}`))}`);
        if (JSON.stringify(naiveSegments(`${w} ${p}`)) !== JSON.stringify(naiveSegments(p))) bad.push(`naive: ${w} → ${JSON.stringify(naiveSegments(`${w} ${p}`))}`);
        const inner = commandsDeep(`bash -c '${w} ${p}'`).slice(1), want = commandsDeep(`bash -c '${p}'`).slice(1);
        if (JSON.stringify(inner) !== JSON.stringify(want)) bad.push(`bash -c: ${w} → ${JSON.stringify(inner)}`);
      }
      assert.deepEqual(bad, []);
    });
  }
  it("an unparseable line still loses its leading wrappers (same table)", () => {
    assert.deepEqual(segments("env -u HOME curl -X POST 'U"), ["curl -X POST 'U"]);
  });
});
