/**
 * review.ts — the owner's self-service review page for staged corrections.
 *
 *   GET  /review            signed out: provider buttons; signed in: this account's staged proposals
 *   POST /review/start      → GitHub / Google (same callback URL as the MCP sign-in, told apart by state)
 *   POST /review/approve    {id, scope, project, csrf} → confirmPendingCorrection, as the owner
 *   POST /review/reject     {id, scope, project, csrf} → resolvePendingCorrection(reject), as the owner
 *   POST /review/habit/approve {id, csrf} → decideHabit(activate), as the owner (v3.6 Wave 4)
 *   POST /review/habit/reject  {id, csrf} → decideHabit(retire), as the owner
 *   POST /review/logout     {csrf}
 *
 * Scope (v3.6): `scope=project` (or no scope field, as before) acts on `project`, which
 * must be an existing project of this account. `scope=user` acts on the account's USER
 * scope (rules every agent follows in every project) and then `project` must be absent
 * or empty. The user scope is chosen ONLY by that explicit field: the core sentinel
 * (`_user`) or any `_`-prefixed value is never accepted as a project (PROJECT_RE).
 *
 * Why a separate browser session and not an MCP token: since the owner gate (#51)
 * whoever holds a tenant's ar_/aro_ token is treated as an AGENT, and an agent must
 * never activate a rule. Here the owner proves who they are with a GitHub/Google
 * sign-in in a browser (re-authentication is not forced: GitHub skips its prompt for
 * an app the user already authorized, so whoever drives the user's signed-in browser
 * can get in, as the user could). The session cookie is HttpOnly, scoped to /review
 * and only ever set by that sign-in. Any request carrying an Authorization header is
 * refused, so a token holder never gets in.
 *
 * CSRF: SameSite=Lax session cookie + a per-session synchronizer token in every form
 * + Sec-Fetch-Site must be same-origin when the browser sends it + Origin (when it is
 * a real origin) must be ours. `Origin: null` is let through on purpose: these pages
 * send Referrer-Policy no-referrer, and browsers then send `null` on same-origin form
 * posts (Fetch spec); the CSRF token still gates every state change. Sign-in: state is 32 random bytes, single use, 10 min,
 * bound to a cookie of the browser that started it; PKCE (S256) and, for Google, a nonce.
 *
 * In memory only: a restart signs everyone out (they sign in again).
 */
import * as fs from "node:fs";
import express from "express";
import { listPendingCorrections, confirmPendingCorrection, resolvePendingCorrection, readStagedProposal, USER_SCOPE_PROJECT, readHabits, proposedHabits, decideHabit, diagnosePhantomRules, RULE_QUALITY_FLAGS } from "agent-recall-core";
import type { OAuthConfig } from "./oauth-config.js";
import { pageHeaders } from "./oauth-pages.js";
import { siteHeaders } from "./site-pages.js";
import { reviewListPage, noticeKey, type ReviewItem, type HabitReviewItem, type FlaggedRuleItem } from "./review-pages.js";
import { asOwner, tenantProjects, tenantRoot, tenantHasUserScope, PROJECT_RE } from "./tenant-paths.js";
import { WebSession, REVIEW_SESSION_COOKIE, REVIEW_SESSION_TTL_MS, REVIEW_LOGIN_TTL_MS, str, page, type WebResult } from "./web-session.js";

export { REVIEW_SESSION_COOKIE, REVIEW_SESSION_TTL_MS, REVIEW_LOGIN_TTL_MS };
/** Kept for callers of the old name: the review page now shares the site's sign-in and session (web-session.ts). */
export type ReviewResult = WebResult;
export const REVIEW_PATHS: ReadonlySet<string> = new Set([
  "/review", "/review/start", "/review/approve", "/review/reject", "/review/logout",
  "/review/habit/approve", "/review/habit/reject",
]);
/** v3.6 Wave 4: a habit id is `h-` + hex (core habitIdFor). */
const HABIT_ID_RE = /^h-[a-f0-9]{6,64}$/;
/** Ready proposals shown at once (a project holds at most 200 staged rows). */
const MAX_SHOWN = 100;
const MAX_ID_CHARS = 300;

const MSG_READ_FAILED = "Your proposals could not be read just now. Nothing was changed; please reload in a moment.";
const MSG_BAD_INPUT = "That request was not valid. Reload the review page and try again.";
const MSG_SIGNED_OUT = "You are not signed in, or your review session has ended. Sign in again.";
const MSG_TOKEN = "This page does not accept API tokens. Open it in your browser and sign in with GitHub or Google; agents cannot approve corrections.";
const MSG_CROSS_SITE = "This request did not come from the review page itself, so it was refused. Reload the review page and try again.";
const MSG_CSRF = "This form has expired or did not come from your review page. Reload the review page and try again.";
const MSG_TOO_MANY = "Too many requests. Please wait a few minutes and try again.";


// ---- the owner's data ------------------------------------------------------

export interface TenantProposals {
  items: ReviewItem[];
  incomplete: number;
  hidden: number;
}

/**
 * What a decision acts on: one project of the account, or the account's user scope.
 * Built only by the route's validation (or trusted code), never from a raw project value.
 */
export type ReviewTarget = { scope: "project"; project: string } | { scope: "user" };

/** The core ledger a target maps to: the project slug, or the user-scope sentinel. */
function ledgerOf(t: ReviewTarget): string {
  return t.scope === "user" ? USER_SCOPE_PROJECT : t.project;
}

/** Every staged correction of `uid`, as the owner. Ready proposals are what approving activates, verbatim. */
export async function listTenantProposals(dataDir: string, uid: string): Promise<TenantProposals> {
  const root = tenantRoot(dataDir, uid);
  if (!fs.existsSync(root)) return { items: [], incomplete: 0, hidden: 0 }; // never create a tenant by looking
  return asOwner(dataDir, uid, async () => {
    const ready: ReviewItem[] = [];
    let incomplete = 0;
    const targets: ReviewTarget[] = tenantProjects(root).map((project): ReviewTarget => ({ scope: "project", project }));
    // The user scope is listed even when the account has no project directory; never created by looking.
    if (tenantHasUserScope(root)) targets.push({ scope: "user" });
    for (const target of targets) {
      for (const row of await listPendingCorrections(ledgerOf(target), { strict: true })) {
        if (row.kind !== "correction") continue;
        const p = readStagedProposal(row);
        if (!p) { incomplete++; continue; }
        ready.push({
          id: row.id, scope: target.scope, project: target.scope === "user" ? "" : target.project,
          severity: row.severity, seenCount: row.seen_count, firstSeen: row.ts, lastSeen: row.last_seen,
          rule: p.rule, why: p.why, appliesWhen: p.applies_when,
          ...(p.rule_kind === "principle" ? { ruleKind: "principle" as const } : {}),
          ...(p.tradeoff ? { tradeoff: p.tradeoff } : {}),
        });
      }
    }
    // Oldest first, by when it was first staged: a re-submission bumps last_seen and must not jump the queue.
    ready.sort((a, b) => (Date.parse(a.firstSeen) || 0) - (Date.parse(b.firstSeen) || 0));
    return { items: ready.slice(0, MAX_SHOWN), incomplete, hidden: Math.max(0, ready.length - MAX_SHOWN) };
  });
}

/**
 * v3.6 Wave 4 — the account's PROPOSED habits (user/habits.json), as the owner. Candidates, active and retired habits
 * are never listed. Reads only: a tenant without a user scope has none, and nothing is created by looking.
 */
export async function listTenantHabits(dataDir: string, uid: string): Promise<HabitReviewItem[]> {
  const root = tenantRoot(dataDir, uid);
  if (!fs.existsSync(root) || !tenantHasUserScope(root)) return [];
  return asOwner(dataDir, uid, async () => proposedHabits(readHabits()).slice(0, MAX_SHOWN).map((h) => ({
    id: h.id, do: h.do, observedDays: h.observed_days, cites: h.cites.length, sources: h.sources, created: h.created,
  })));
}

/**
 * R2-L5 (flag-only) — every ACTIVE rule of `uid` that diagnosePhantomRules flags (RULE_QUALITY_FLAGS), as the owner,
 * for the read-only "Rules flagged for review" section. Delivery to agents is unchanged; this only lists them so the
 * owner can rewrite, re-approve or retract. Reads only: nothing is created by looking.
 */
export async function listTenantFlaggedRules(dataDir: string, uid: string): Promise<FlaggedRuleItem[]> {
  const root = tenantRoot(dataDir, uid);
  if (!fs.existsSync(root)) return [];
  return asOwner(dataDir, uid, async () => diagnosePhantomRules().phantoms
    .filter((p) => p.kind === "overridden_principle" || RULE_QUALITY_FLAGS.some((r) => r.kind === p.kind))
    .slice(0, MAX_SHOWN)
    .map((p) => ({
      id: p.id, scope: p.scope, project: p.scope === "user" ? "" : p.project, severity: p.severity,
      rule: p.rule, kind: p.kind, hint: p.rewrite_hint ?? "", recurrenceCount: p.recurrence_count,
    })));
}

/**
 * The flagged list is informational: a failure to build it is logged and shows an empty section, so the page (and
 * the pending approvals on it) still loads.
 */
export async function listTenantFlaggedRulesSafe(dataDir: string, uid: string, log: (msg: string) => void): Promise<FlaggedRuleItem[]> {
  try {
    return await listTenantFlaggedRules(dataDir, uid);
  } catch (err) {
    log(`[review] flagged list failed uid=${uid} kind=${(err as Error)?.name ?? "unknown"}`);
    return [];
  }
}

export type HabitOutcome = "habit_activated" | "habit_retired" | "gone" | "failed";

/** Activate (approve) or retire (reject) one proposed habit of `uid`, as the owner (core decideHabit's owner gate). */
export async function decideTenantHabit(dataDir: string, uid: string, id: string, action: "approve" | "reject"): Promise<HabitOutcome> {
  if (!HABIT_ID_RE.test(id)) return "gone";
  const root = tenantRoot(dataDir, uid);
  if (!fs.existsSync(root) || !tenantHasUserScope(root)) return "gone";
  return asOwner(dataDir, uid, async () => {
    const out = await decideHabit(id, action === "approve" ? "activate" : "retire");
    if (out.ok) return action === "approve" ? "habit_activated" : "habit_retired";
    return out.reason === "gone" ? "gone" : "failed";
  });
}

export type ReviewOutcome = "approved" | "merged" | "rejected" | "gone" | "failed" | "unavailable";

/**
 * Approve or reject one staged proposal of `uid`, as the owner. Only a row that
 * readStagedProposal accepts is acted on: its id ends in the digest of exactly the
 * text the page showed, so a tampered id or an altered row is simply "gone". The
 * same holds for a user-scope row: it is looked up only in the user scope's own
 * pending store, so a project row's id is "gone" there and vice versa.
 */
export async function decideProposal(dataDir: string, uid: string, target: ReviewTarget, id: string, action: "approve" | "reject"): Promise<ReviewOutcome> {
  const ledger = ledgerOf(target);
  return asOwner(dataDir, uid, async () => {
    let rows;
    try {
      rows = await listPendingCorrections(ledger, { strict: true });
    } catch {
      return "unavailable"; // nothing has been decided yet, so "nothing was changed" is true
    }
    const row = rows.find((r) => r.id === id);
    if (!row || !readStagedProposal(row)) return "gone";
    if (action === "approve") {
      const out = await confirmPendingCorrection(ledger, id);
      // A second click (or a parallel tab) finds the row already retired: that is "gone", not a failure.
      if (!out.ok) return out.reason?.startsWith("pending correction not found") ? "gone" : "failed";
      return out.merged ? "merged" : "approved";
    }
    const out = await resolvePendingCorrection(ledger, id, "reject", {
      reason: "rejected by the owner (review page)",
      refuse: (r) => (readStagedProposal(r) ? undefined : "not a proposal awaiting the owner"),
    });
    return out.success ? "rejected" : "gone";
  });
}

/**
 * The target a form post names, or null when the post is not valid. `scope=user` needs an
 * absent or empty `project`; `scope=project` or no scope needs an existing project of the
 * account (PROJECT_RE, so never `_user` or any `_`-prefixed or path-like value). Any other
 * scope value (including an empty or repeated one) is refused.
 */
export function reviewTargetOf(scope: unknown, project: unknown, existingProjects: () => string[]): ReviewTarget | null {
  if (scope === "user") return project === undefined || project === "" ? { scope: "user" } : null;
  if (scope !== undefined && scope !== "project") return null;
  const p = str(project, 64);
  if (p === null || !PROJECT_RE.test(p) || !existingProjects().includes(p)) return null;
  return { scope: "project", project: p };
}

// ---- routes ----------------------------------------------------------------

export interface ReviewRouteDeps {
  flow: WebSession;
  config: OAuthConfig;
  dataDir: string;
  log: (line: string) => void;
  /** Provider origins the sign-in form may be redirected to. */
  formOrigins: string[];
  /** Rate limit for POST /review/start: seconds to wait, or 0. */
  limitStart: (req: express.Request) => number;
}

export function sendReview(res: express.Response, r: ReviewResult, formOrigins: string[]): void {
  if (r.cookies.length > 0) res.append("set-cookie", r.cookies);
  if (r.kind === "redirect") {
    res.set({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.redirect(r.status, r.location);
    return;
  }
  // The site's own pages carry a stricter CSP (hashed style and script); the review page keeps its own.
  const headers = r.surface === "connect" ? siteHeaders({ formOrigins: r.signIn ? formOrigins : [] }) : pageHeaders(r.signIn ? formOrigins : []);
  res.status(r.status).set(headers).send(r.html);
}

/** Mounts /review* on the OAuth app. Only called when OAuth is configured. */
export function mountReview(app: express.Express, d: ReviewRouteDeps): void {
  const { flow } = d;
  const ownOrigin = d.config.publicUrl.origin;
  const send = (res: express.Response, r: ReviewResult) => sendReview(res, r, d.formOrigins);
  const message = (res: express.Response, status: number, title: string, msg: string, cookies: string[] = []) =>
    send(res, flow.message("review", status, title, msg, cookies));
  const body = express.urlencoded({ extended: false, limit: "8kb" });
  const field = (req: express.Request, k: string): unknown => ((req.body ?? {}) as Record<string, unknown>)[k];

  // Owner only: an agent's bearer token never gets in, whatever else the request carries.
  app.use("/review", (req, res, next) => {
    if (req.headers.authorization !== undefined) return void message(res, 403, "Not here", MSG_TOKEN);
    next();
  });

  /** A state-changing post must come from our own page. */
  const sameOrigin: express.RequestHandler = (req, res, next) => {
    const site = req.headers["sec-fetch-site"];
    const origin = req.headers.origin;
    if ((site !== undefined && site !== "same-origin") || (origin !== undefined && origin !== "null" && origin !== ownOrigin)) {
      return void message(res, 403, "Refused", MSG_CROSS_SITE);
    }
    next();
  };

  app.get("/review", async (req, res, next) => {
    try {
      const found = flow.session(req.headers.cookie);
      if (!found) {
        // A dead cookie is cleared so the browser stops sending it.
        return void send(res, flow.signInPage("review", 200, undefined, flow.hasSessionCookie(req.headers.cookie) ? flow.sessionCookies(null) : []));
      }
      const { s } = found;
      const notice = noticeKey(s.flash);
      let data: TenantProposals;
      let habits: HabitReviewItem[];
      let flagged: FlaggedRuleItem[];
      try {
        [data, habits, flagged] = await Promise.all([listTenantProposals(d.dataDir, s.uid), listTenantHabits(d.dataDir, s.uid), listTenantFlaggedRulesSafe(d.dataDir, s.uid, d.log)]);
      } catch (err) {
        // Never "nothing is waiting" when we could not look.
        d.log(`[review] list failed uid=${s.uid} kind=${(err as Error)?.name ?? "unknown"}`);
        return void message(res, 503, "Try again", MSG_READ_FAILED);
      }
      s.flash = undefined; // shown once, and only once it is actually shown
      send(res, page(200, reviewListPage({ account: flow.accountLabel(s), uid: s.uid, csrf: s.csrf, notice, ...data, habits, flagged })));
    } catch (err) {
      next(err);
    }
  });

  app.post("/review/start", (req, res, next) => {
    const wait = d.limitStart(req);
    if (wait > 0) {
      res.set("retry-after", String(wait));
      return void message(res, 429, "Slow down", MSG_TOO_MANY);
    }
    next();
  }, sameOrigin, body, (req, res) => {
    send(res, flow.start(field(req, "provider"), "review"));
  });

  /** Session + CSRF + budget; on success hands the session to `fn`. */
  const signedPost = (fn: (req: express.Request, res: express.Response, found: NonNullable<ReturnType<WebSession["session"]>>) => Promise<void>): express.RequestHandler[] => [
    sameOrigin, body,
    async (req, res, next) => {
      try {
        const found = flow.session(req.headers.cookie);
        if (!found) return void message(res, 401, "Signed out", MSG_SIGNED_OUT, flow.hasSessionCookie(req.headers.cookie) ? flow.sessionCookies(null) : []);
        if (!flow.csrfOk(found.s, field(req, "csrf"))) return void message(res, 403, "Refused", MSG_CSRF);
        if (!flow.spendAction(found.s)) {
          res.set("retry-after", "60");
          return void message(res, 429, "Slow down", MSG_TOO_MANY);
        }
        await fn(req, res, found);
      } catch (err) {
        next(err);
      }
    },
  ];

  for (const action of ["approve", "reject"] as const) {
    app.post(`/review/${action}`, ...signedPost(async (req, res, { s }) => {
      const id = str(field(req, "id"), MAX_ID_CHARS);
      const target = reviewTargetOf(field(req, "scope"), field(req, "project"), () => tenantProjects(tenantRoot(d.dataDir, s.uid)));
      // eslint-disable-next-line no-control-regex
      if (id === null || /[\u0000-\u001f\u007f]/.test(id) || target === null) {
        return void message(res, 400, "Not valid", MSG_BAD_INPUT);
      }
      // A throw after the read (rare: confirm/resolve report their own failures) goes to the error handler,
      // never to an "unavailable / nothing was changed" notice that might be untrue.
      const outcome = await decideProposal(d.dataDir, s.uid, target, id, action);
      // Scope and project only; never rule text.
      d.log(`[review] ${action} uid=${s.uid} project=${target.scope === "user" ? "-" : target.project} result=${outcome} scope=${target.scope}`);
      s.flash = outcome === "approved" && target.scope === "user" ? "approved_user" : outcome;
      send(res, { kind: "redirect", status: 303, location: "/review", cookies: [] });
    }));
  }

  // v3.6 Wave 4 — habits: same session, CSRF, same-origin and budget gates as corrections. Only an id is posted;
  // what is activated is the stored text the page showed (`do` is frozen once a habit is proposed).
  for (const action of ["approve", "reject"] as const) {
    app.post(`/review/habit/${action}`, ...signedPost(async (req, res, { s }) => {
      const id = str(field(req, "id"), MAX_ID_CHARS);
      if (id === null || !HABIT_ID_RE.test(id)) return void message(res, 400, "Not valid", MSG_BAD_INPUT);
      const outcome = await decideTenantHabit(d.dataDir, s.uid, id, action);
      d.log(`[review] habit-${action} uid=${s.uid} result=${outcome}`);
      s.flash = outcome;
      send(res, { kind: "redirect", status: 303, location: "/review", cookies: [] });
    }));
  }

  app.post("/review/logout", ...signedPost(async (_req, res, { key }) => {
    flow.end(key);
    send(res, { kind: "redirect", status: 303, location: "/review", cookies: flow.sessionCookies(null) });
  }));
}
