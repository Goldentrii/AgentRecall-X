/**
 * lease-entry.ts — `agent-recall-core/lease`: the claim / lease functions the light `ar-hook` loads ON DEMAND (a sid
 * bound to a task, a pending claim nonce, or a session tool's PostToolUse). Importing it registers the lease renewer
 * with ingestHookEvent (agent-resume P2, SPEC §2.5). Kept out of `agent-recall-core/action` for the 120 ms budget.
 */
export { bindClaimFromHook, consumePendingNonces, readLease, renewLeaseForEvent, leaseBeforeIngest, leaseAfterIngest, hookContextJson } from "./storage/task-lease.js";
