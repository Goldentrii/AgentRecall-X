/**
 * lease-renew-entry.ts — `agent-recall-core/lease-renew`: the light lease half (renewal + lease read by dir) that `ar-hook`
 * loads for a session bound to a task. Importing it registers renewal with ingestHookEvent (agent-resume P2, §2.5 M4).
 */
export { renewLeaseForEvent, readLeaseAt, leaseDirOf, recordLeaseLost, confirmTentativeClaim } from "./storage/lease-core.js";
