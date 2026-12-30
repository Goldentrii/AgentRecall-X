/**
 * linear-scaling.mjs — asserts that a text filter costs linear time: the guard
 * against super-linear regex backtracking.
 *
 * Eight runs on a 1x input and one run on an 8x input process the same number
 * of bytes, so a linear filter spends the same time on both (ratio ≈ 1) and a
 * quadratic one ≈ 8 times more on the 8x input.
 *
 * The time is CPU time, not wall-clock: a test file shares the machine with the
 * rest of the suite, and wall-clock also counts the waiting. The former check
 * (the best of several wall-clock times, 8x against 1x, limit 40) failed at
 * random in CI on Windows and Linux: linear code measured 42 to 58. The two
 * sides alternate, so a CPU that slows down for a while slows both.
 */
import assert from "node:assert/strict";

const RATIO_MAX = 4;
// Windows counts CPU time in steps of 15.6 ms: measure well above one step.
const MIN_CPU_MS = 300;
// Checked on the first 8x run: a filter that is hopelessly slow fails here
// instead of keeping the suite busy for minutes.
const CEILING_8X_CPU_MS = 2_000;

function cpuMs(fn) {
  const start = process.cpuUsage();
  fn();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
}

/**
 * @param ctx  the node:test context; the measured numbers go to its log, so a
 *             creeping ratio is visible before it fails
 * @param fn   the filter, called with one string
 * @param make builds the adversarial input at a size factor: make(1), make(8)
 */
export function assertLinearScaling(ctx, fn, make) {
  const in1 = make(1);
  const in8 = make(8);
  fn(in1); // warm-up: first-run JIT and regex-compile cost
  const first8x = cpuMs(() => fn(in8));
  assert.ok(
    first8x < CEILING_8X_CPU_MS,
    `8x input (${Math.round(in8.length / 1024)} KB) took ${first8x.toFixed(0)} ms of CPU — catastrophic-backtracking ceiling`,
  );
  let small = 0;
  let large = 0;
  // The second condition only cuts a sure failure short: ratio > RATIO_MAX by then.
  while (small < MIN_CPU_MS && large < RATIO_MAX * MIN_CPU_MS) {
    small += cpuMs(() => {
      for (let i = 0; i < 8; i++) fn(in1);
    });
    large += cpuMs(() => fn(in8));
  }
  const ratio = large / small;
  const measured = `scaling ratio ${ratio.toFixed(2)} (CPU, same bytes: 1x runs ${small.toFixed(0)} ms, 8x runs ${large.toFixed(0)} ms)`;
  ctx.diagnostic(measured);
  assert.ok(ratio < RATIO_MAX, `${measured} — super-linear growth, limit ${RATIO_MAX}`);
}
