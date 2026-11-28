/**
 * The shared shape of every tool's `project` argument.
 *
 * The value reaches path.join() in core (projectsRootDir + slug), so it is
 * bounded here, at the schema, before any core code runs: at most 100
 * characters, no path separator, no "..", no control character. Core still
 * applies its own checks after this (isValidProjectSlug locally; on the hosted
 * server canonicalTenantSlug folds case and requires the lowercase hosted slug
 * shape), so this is the outer gate, not the only one.
 *
 * The character check is a refine, not .regex(): .regex() is published in the
 * tool's JSON Schema as `pattern`, and strict clients reject patterns they
 * cannot compile (lookahead, \u escapes), which would hide every tool from
 * them. A refine is enforced by the server only; `maxLength` is still
 * published.
 *
 * Empty stays allowed: core resolves "" like "auto".
 */
import * as z from "zod/v4";

export const PROJECT_ARG_MAX = 100;
const FORBIDDEN_RE = /[/\\\u0000-\u001f\u007f]/u;

/** True when `v` may be passed on to core as a project argument. */
export function isProjectArg(v: string): boolean {
  return v.length <= PROJECT_ARG_MAX && !v.includes("..") && !FORBIDDEN_RE.test(v);
}

export function projectArg() {
  return z
    .string()
    .max(PROJECT_ARG_MAX)
    .refine(isProjectArg, {
      message: 'project must be a project slug such as "my-app" (no "/", "\\", ".." or control characters), or "auto"',
    });
}
