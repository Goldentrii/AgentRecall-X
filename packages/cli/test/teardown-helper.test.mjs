// scripts/test-helpers/teardown.mjs: tests remove their temp dirs only after the background writers they started
// have finished: a killed child still running its shutdown handler (stopChild), a detached process naming the dir
// in its argv (waitForWriters). removeTree never throws.
import { it, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { stopChild, waitForWriters, removeTree } from "../../../scripts/test-helpers/teardown.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), "ar-td-"));

/** A child that, on SIGTERM, writes into dir 150 ms later and then exits (like the hosted server's shutdown flush). */
function flusher(dir) {
  // The dir comes through the environment, not argv (like AR_SERVER_DATA): only stopChild can know this writer.
  const code = "const fs = require('fs'); const d = process.env.TD_DIR;" +
    "process.on('SIGTERM', () => setTimeout(() => { fs.mkdirSync(d + '/flush', { recursive: true }); fs.writeFileSync(d + '/flush/x', '1'); process.exit(0); }, 150));" +
    "setInterval(() => {}, 1000); process.stdout.write('ready\\n');";
  const c = spawn(process.execPath, ["-e", code], { env: { ...process.env, TD_DIR: dir }, stdio: ["ignore", "pipe", "ignore"] });
  return new Promise((resolve) => c.stdout.once("data", () => resolve(c)));
}

describe("teardown helper", () => {
  it("stopChild awaits the shutdown writes; removeTree then leaves nothing behind", async () => {
    const d = mk();
    const c = await flusher(d);
    await stopChild(c);
    assert.ok(c.exitCode !== null || c.signalCode !== null, "the child has exited");
    await removeTree([d]);
    await sleep(300);
    assert.ok(!fs.existsSync(d));
  });

  // Windows: kill() terminates the child without running its SIGTERM handler, so there is no shutdown write to race.
  it("mirror: kill without awaiting exit, then rmSync, races the shutdown writes (the old teardown)", { skip: process.platform === "win32" && "no SIGTERM handler runs on Windows" }, async () => {
    const d = mk();
    const c = await flusher(d);
    c.kill();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ENOTEMPTY is one face of the race */ }
    await new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", r)));
    assert.ok(fs.existsSync(path.join(d, "flush", "x")), "the shutdown write landed after the removal");
    fs.rmSync(d, { recursive: true, force: true });
  });

  it("stopChild is a no-op for a child that already exited, and returns promptly", async () => {
    const c = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => c.once("exit", r));
    const t0 = Date.now();
    await stopChild(c);
    await stopChild(undefined);
    assert.ok(Date.now() - t0 < 500);
  });

  it("waitForWriters: returns the pids still naming the dir after the timeout, [] once they exit", async () => {
    const d = mk();
    const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)", path.join(d, "sub")], { stdio: "ignore" });
    await sleep(100);
    if (process.platform !== "win32") assert.deepEqual(await waitForWriters([d], { timeoutMs: 200 }), [c.pid]);
    assert.deepEqual(await waitForWriters([d], { timeoutMs: 5000 }), []);
    // The process table drops an exited child (Linux: its zombie has no args) before Node reaps it and sets exitCode,
    // so "no writer left" may come a moment before the 'exit' event (seen on GitHub's ubuntu runner): wait for it.
    const exited = await Promise.race([
      new Promise((r) => (c.exitCode !== null || c.signalCode !== null ? r(true) : c.once("exit", () => r(true)))),
      sleep(5000).then(() => false), // a cap against a hang only (Windows has no process table: no wait above at all)
    ]);
    assert.ok(exited, "the child that named the dir has exited");
    assert.deepEqual(await waitForWriters([d + "x"], { timeoutMs: 50 }), [], "a longer name is not the dir");
    await removeTree(d);
  });

  it("removeTree never throws: a missing dir, an empty list, an unremovable dir (reported on stderr)", async () => {
    await removeTree([]);
    await removeTree([path.join(os.tmpdir(), "ar-td-does-not-exist")]);
    if (process.platform === "win32" || process.getuid?.() === 0) return; // root ignores the permission bits
    const p = mk();
    fs.mkdirSync(path.join(p, "c"));
    fs.writeFileSync(path.join(p, "c", "f"), "1");
    fs.chmodSync(p, 0o555);
    const orig = process.stderr.write.bind(process.stderr);
    const lines = [];
    process.stderr.write = (s) => { lines.push(String(s)); return true; };
    try { await removeTree([path.join(p, "c")], { timeoutMs: 50 }); } finally { process.stderr.write = orig; fs.chmodSync(p, 0o755); }
    assert.ok(lines.some((l) => l.includes("left") && l.includes(path.join(p, "c"))), lines.join(""));
    fs.rmSync(p, { recursive: true, force: true });
  });
});
