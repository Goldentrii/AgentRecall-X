// Decision #80 (owner-delegated): the agent-resume features are POSIX-only (macOS, Linux) in this release; Windows keeps
// the exact 3.6.1 behaviour. Resume-only tests import `describe` / `it` from here: on Windows they are SKIPPED with
// that reason — never silently dropped. AGENT_RECALL_TEST_PLATFORM=win32 makes the product run its Windows code paths
// on POSIX (core resumeSupported()), and then these tests skip too, so the default-path suites can be checked there.
// Default-path tests must NOT use this helper.
import { describe as nodeDescribe, it as nodeIt } from "node:test";

export const ON_WINDOWS = process.platform === "win32" || process.env.AGENT_RECALL_TEST_PLATFORM === "win32";
export const POSIX_ONLY = ON_WINDOWS ? "resume is POSIX-only (decision #80)" : false;

const wrap = (fn) => (name, opts, body) => {
  if (typeof opts === "function") return fn(name, { skip: POSIX_ONLY }, opts);
  if (opts === undefined) return fn(name, { skip: POSIX_ONLY });
  return fn(name, { ...opts, skip: opts.skip || POSIX_ONLY }, body);
};
export const describe = wrap(nodeDescribe);
export const it = wrap(nodeIt);
