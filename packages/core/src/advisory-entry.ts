/**
 * advisory-entry.ts — `agent-recall-core/advisory`: the PreToolUse pre-action check for the light `ar-hook`
 * entry. Loaded lazily, only for a command that matches the danger table (fix round 2).
 */
export { setRoot } from "./types.js";
export { pretoolAdvisory } from "./tools-logic/pretool-advisory.js";
