/**
 * site.ts — the routes of the hosted website.
 *
 * Public, no session, GET/HEAD only (served by serve.ts, with or without OAuth):
 *   /  (the blueprint home page, see home.ts)  /film  (the scroll film, see film.ts)  /film/<plate>.jpg
 *   /local  /privacy  /support  /connect.md  /local.md  /llms.txt  /favicon.svg
 *   /connect   (OAuth off: explains that hosted sign-in is not set up)
 *
 * Signed-in (Express, only when OAuth is configured; same session as /review):
 *   GET  /connect            sign-in, or the dashboard
 *   POST /connect/start      → GitHub / Google
 *   POST /connect/disconnect {grant, csrf}  revoke one of THIS account's connections
 *   POST /connect/download   {csrf}         stream this account's memory as a .tar
 *   POST /connect/import     multipart {csrf, mode, confirm, archive}  take a local memory (.tar) in (see import-memory.ts)
 *   POST /connect/logout     {csrf}
 *
 * Every /connect* request that carries an Authorization header is refused: a token
 * holder is an agent, and agents never use the site. Every post needs the session,
 * the CSRF token, and a same-origin browser request (see web-session.ts).
 */
import * as fs from "node:fs";
import type * as http from "node:http";
import express from "express";
import type { OAuthConfig } from "./oauth-config.js";
import type { OAuthStore } from "./oauth-store.js";
import { computeTrial, RuleScanCache, type RuleSignals, type TrialCredential } from "./trial.js";
import { listTokens, TokenStoreUnavailableError } from "./tokens.js";
import type { ActivityStore } from "./activity.js";
import { dirSize } from "./limits.js";
import {
  readIdentityCard, writeIdentityCard, IdentityCardError, computeLearningCurve, diagnosePhantomRules,
  type LearningCurveResult, type RuleHealthSummary,
} from "agent-recall-core";
import { tenantRoot, asOwner } from "./tenant-paths.js";
import { streamTenantTar, TarAbort } from "./export-tar.js";
import { listTenantProposals, sendReview } from "./review.js";
import { str, type WebSession, type WebResult } from "./web-session.js";
import { ipKey } from "./oauth-app.js";
import { receiveImport, ImportAbort, ImportGate, restoreOrphans, sweepTrash, sweepStaging, DEFAULT_IMPORT_LIMITS, HARD_IMPORT_CAP, RAW_SLACK, IMPORTS_PER_HOUR, type ImportHooks, type ImportLimits } from "./import-memory.js";
import { boundaryOf } from "./multipart.js";
import { LEGAL, type Legal } from "./legal.js";
import { FILM, filmPage, plateHeaders, type Film } from "./film.js";
import { HOME, type Home } from "./home.js";
import {
  importResultPage, type SiteCtx, TEXT_HEADERS, FAVICON_SVG, siteHeaders, homePage, localPage, connectUnavailablePage, connectMarkdown,
  localMarkdown, llmsTxt, privacyPage, privacyUnavailablePage, supportPage, dashboardPage, type DashboardView, type AgentRow,
} from "./site-pages.js";

export interface StaticResponse { status: number; headers: Record<string, string>; body: string | Buffer }

export const STATIC_PATHS: ReadonlySet<string> = new Set(["/", "/film", "/local", "/privacy", "/support", "/connect.md", "/local.md", "/llms.txt", "/favicon.svg"]);

/** Is this path one the site serves without a session? (`/connect` is added by the caller when OAuth is off.) */
export function isStaticPath(pathname: string, hosted: boolean): boolean {
  const p = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return STATIC_PATHS.has(p) || (!hosted && p === "/connect") || (FILM !== null && FILM.plates.has(pathname));
}

/** `film`: the loaded film (served at /film; null = no such page). `home`: the loaded blueprint home page, or null to serve the classic one (tests pass null). */
export function renderStatic(pathname: string, ctx: SiteCtx, film: Film | null = FILM, legal: Legal | null = LEGAL, home: Home | null = HOME): StaticResponse | null {
  // Plates are exact paths (no trailing-slash folding) and never reflect the Host header.
  const plate = film?.plates.get(pathname);
  if (plate) return { status: 200, headers: plateHeaders(plate.length), body: plate };
  const p = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  // Pages that reflect the Host header must never be stored by a shared cache.
  const fin = (r: StaticResponse): StaticResponse =>
    ctx.baseFromHost ? { ...r, headers: { ...r.headers, "cache-control": "no-store", vary: "Host" } } : r;
  const page = (html: string): StaticResponse => fin({ status: 200, headers: siteHeaders({ noStore: false }), body: html });
  const text = (body: string): StaticResponse => fin({ status: 200, headers: { ...TEXT_HEADERS }, body });
  switch (p) {
    case "/": return home
      ? fin({ status: 200, headers: siteHeaders({ noStore: false, hashes: { style: home.styleHash } }), body: home.html })
      : page(homePage(ctx));
    case "/film": return film
      ? fin({ status: 200, headers: siteHeaders({ noStore: false, hashes: { style: film.styleHash, script: film.scriptHash } }), body: filmPage(film, ctx) })
      : null;
    case "/local": return page(localPage(ctx));
    case "/privacy": return legal
      ? page(privacyPage(ctx, legal.html))
      : { status: 503, headers: { ...siteHeaders({ noStore: true }), "retry-after": "300" }, body: privacyUnavailablePage(ctx) };
    case "/support": return page(supportPage(ctx, legal?.contact ?? null));
    case "/connect": return ctx.hosted ? null : page(connectUnavailablePage(ctx));
    case "/connect.md": return text(connectMarkdown(ctx.base, ctx.hosted));
    case "/local.md": return text(localMarkdown(ctx.base));
    case "/llms.txt": return text(llmsTxt(ctx.base));
    case "/favicon.svg": return { status: 200, headers: { ...TEXT_HEADERS, "content-type": "image/svg+xml" }, body: FAVICON_SVG };
    default: return null;
  }
}

/** Base URL when OAuth is off (so there is no configured public URL): the Host header if it looks like a host. */
export function fallbackBase(req: http.IncomingMessage): string {
  const host = req.headers.host;
  return typeof host === "string" && /^[A-Za-z0-9.\-]{1,253}(:\d{1,5})?$/.test(host) ? `http://${host}` : "http://localhost";
}

// ---- signed-in routes ---------------------------------------------------------

const NOTICES: Record<string, { kind: "ok" | "err"; text: string }> = {
  "c:disconnected": { kind: "ok", text: "Disconnected. That agent can no longer read or write your memory; it has to sign in again to reconnect." },
  "c:gone": { kind: "err", text: "That connection was already gone, or is not yours. Nothing was changed." },
  "c:busy": { kind: "err", text: "A download is already running for your account. Wait for it to finish, then try again." },
  "c:id_saved": { kind: "ok", text: "Owner card saved. Every connected agent loads it at the start of its next session." },
  "c:id_empty": { kind: "err", text: "Owner card cannot be empty. Write at least one line and try again." },
  "c:id_long": { kind: "err", text: "Owner card is over 1,600 characters. Shorten it and try again." },
  "c:id_secret": { kind: "err", text: "Refused: that text looks like an API key, token or secret. Never put credentials in your owner card." },
  "c:id_invalid": { kind: "err", text: "Owner card contained invalid binary characters and was not saved." },
};

const MSG_TOKEN = "This page does not accept API tokens. Open it in your browser and sign in with GitHub or Google; agents cannot use the website.";
const MSG_CROSS_SITE = "This request did not come from the connect page itself, so it was refused. Reload the page and try again.";
const MSG_CSRF = "This form has expired or did not come from your connect page. Reload the page and try again.";
const MSG_SIGNED_OUT = "You are not signed in, or your session has ended. Sign in again.";
const MSG_TOO_MANY = "Too many requests. Please wait a few minutes and try again.";
const MSG_READ_FAILED = "Your account could not be read just now. Nothing was changed; please reload in a moment.";
const MSG_BAD_INPUT = "That request was not valid. Reload the connect page and try again.";
const MSG_IMPORT_FAILED = "The import failed. Your existing memory was not overwritten. Please try again; if it keeps failing, ask the server operator.";
const GRANT_ID_RE = /^[a-f0-9]{12}$/;
const USAGE_TTL_MS = 30_000;
/** A client that stops reading for this long loses its download (and the per-account lock). */
const DOWNLOAD_IDLE_MS = 60_000;

/** Test seams for the import: smaller limits and hooks that run between a check and the next call. */
export interface ImportTesting { limits?: Partial<ImportLimits>; hooks?: ImportHooks; perHour?: number; maxConcurrent?: number; ipOf?: (req: express.Request) => string }

export interface SiteRouteDeps {
  flow: WebSession;
  store: OAuthStore;
  config: OAuthConfig;
  dataDir: string;
  /** Per-agent activity log; absent = rows show "no activity yet". */
  activity?: ActivityStore;
  /** Storage quota per user in bytes; 0 = none. */
  quotaBytes: number;
  ctx: SiteCtx;
  log: (line: string) => void;
  now: () => number;
  formOrigins: string[];
  /** Called after the website changed a user's tenant directory (an import). */
  onTenantChanged?: (uid: string) => void;
  importTesting?: ImportTesting;
  /** Rate limit for POST /connect/start: seconds to wait, or 0. */
  limitStart: (req: express.Request) => number;
}

export function mountSite(app: express.Express, d: SiteRouteDeps): void {
  const { flow, ctx } = d;
  const ownOrigin = d.config.publicUrl.origin;
  const send = (res: express.Response, r: WebResult) => sendReview(res, r, d.formOrigins);
  const message = (res: express.Response, status: number, title: string, msg: string, cookies: string[] = []) =>
    send(res, flow.message("connect", status, title, msg, cookies));
  const body = express.urlencoded({ extended: false, limit: "8kb" });
  const field = (req: express.Request, k: string): unknown => ((req.body ?? {}) as Record<string, unknown>)[k];
  const usage = new Map<string, { bytes: number; at: number }>();
  const downloading = new Set<string>();
  const ruleScans = new RuleScanCache(d.now);

  // Owner only: an agent's bearer token never gets in, whatever else the request carries.
  app.use("/connect", (req, res, next) => {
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

  async function storageUsed(uid: string): Promise<number> {
    const hit = usage.get(uid);
    if (hit && d.now() - hit.at < USAGE_TTL_MS) return hit.bytes;
    const root = tenantRoot(d.dataDir, uid);
    const bytes = fs.existsSync(root) ? await dirSize(root) : 0; // never create a tenant by looking
    if (usage.size > 5000) usage.clear();
    usage.set(uid, { bytes, at: d.now() });
    return bytes;
  }

  app.get("/connect", async (req, res, next) => {
    try {
      const found = flow.session(req.headers.cookie);
      if (!found) {
        return void send(res, flow.signInPage("connect", 200, undefined, flow.hasSessionCookie(req.headers.cookie) ? flow.sessionCookies(null) : []));
      }
      const { s } = found;
      let view: DashboardView;
      try {
        const seen = d.activity?.entriesOf(s.uid) ?? {};
        // Only credentials that are live right now: a disconnected grant or revoked token never shows.
        const rows: AgentRow[] = [
          ...d.store.liveGrantsOf(s.uid).map((g): AgentRow => {
            const a = seen[`grant:${g.id}`];
            return { grantId: g.id, name: a && a.client !== "Unknown client" ? a.client : g.clientName, signIn: "OAuth sign-in", connectedAt: g.createdAt, lastSeen: a?.last_seen, lastTool: a?.last_tool, calls: a?.calls ?? 0 };
          }),
          ...listTokens(d.dataDir).filter((t) => t.uid === s.uid && !t.revoked_at).map((t): AgentRow => {
            const a = seen[`token:${t.id}`];
            return { name: a?.client ?? "Unknown client", signIn: `token ${t.label || "(unlabelled)"}`, connectedAt: t.created_at, lastSeen: a?.last_seen, lastTool: a?.last_tool, calls: a?.calls ?? 0 };
          }),
        ].sort((x, y) => (Date.parse(y.lastSeen ?? "") || 0) - (Date.parse(x.lastSeen ?? "") || 0) || (Date.parse(y.connectedAt) || 0) - (Date.parse(x.connectedAt) || 0));
        const [usedBytes, proposals] = await Promise.all([storageUsed(s.uid), listTenantProposals(d.dataDir, s.uid)]);
        const ready = proposals.items.length + proposals.hidden;
        let rules: RuleSignals | null = null;
        try {
          rules = { ready, ...ruleScans.get(d.dataDir, s.uid) };
        } catch (err) {
          d.log(`[connect] trial rules unreadable uid=${s.uid} kind=${(err as Error)?.name ?? "unknown"}`); // the card degrades; the page renders
        }
        const creds: TrialCredential[] = [
          ...d.store.liveGrantsOf(s.uid).map((g) => `grant:${g.id}`),
          ...listTokens(d.dataDir).filter((t) => t.uid === s.uid && !t.revoked_at).map((t) => `token:${t.id}`),
        ].flatMap((key) => (seen[key] ? [{ key, lastSeen: seen[key].last_seen, lastCall: seen[key].last_call }] : []));
        const trial = computeTrial(creds, rules);
        let ownerCard: { version: number; body: string } | null = null;
        let learningCurve: LearningCurveResult = { sufficient: false, total_surfaced_sessions: 0, sessions_needed: 5, bucket_size: 5, buckets: [], converging: null };
        let ruleHealth: RuleHealthSummary = { total_active: 0, holding: 0, failing: 0, undelivered: 0 };
        const tRoot = tenantRoot(d.dataDir, s.uid);
        if (fs.existsSync(tRoot)) {
          try {
            await asOwner(d.dataDir, s.uid, async () => {
              const card = readIdentityCard();
              if (card) ownerCard = { version: card.version, body: card.body };
              learningCurve = computeLearningCurve();
              ruleHealth = diagnosePhantomRules(d.now()).health;
            });
          } catch (err) {
            d.log(`[connect] v36 panels degraded uid=${s.uid} kind=${(err as Error)?.name ?? "unknown"}`);
          }
        }
        const flash = s.flash !== undefined ? NOTICES[s.flash] : undefined;
        view = {
          account: flow.accountLabel(s), uid: s.uid, csrf: s.csrf, notice: flash,
          agents: rows, now: d.now(), usedBytes, quotaBytes: d.quotaBytes,
          pending: proposals.items.length + proposals.hidden + proposals.incomplete, trial,
          ownerCard, learningCurve, ruleHealth,
        };
      } catch (err) {
        if (err instanceof TokenStoreUnavailableError) d.log("[connect] token store unavailable");
        else d.log(`[connect] dashboard failed uid=${s.uid} kind=${(err as Error)?.name ?? "unknown"}`);
        return void message(res, 503, "Try again", MSG_READ_FAILED);
      }
      if (s.flash !== undefined && NOTICES[s.flash]) s.flash = undefined; // shown once
      send(res, { kind: "page", status: 200, html: dashboardPage(ctx, view), cookies: [], signIn: false, surface: "connect" });
    } catch (err) {
      next(err);
    }
  });

  app.post("/connect/start", (req, res, next) => {
    const wait = d.limitStart(req);
    if (wait > 0) {
      res.set("retry-after", String(wait));
      return void message(res, 429, "Slow down", MSG_TOO_MANY);
    }
    next();
  }, sameOrigin, body, (req, res) => {
    send(res, flow.start(field(req, "provider"), "connect"));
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
  const back = (res: express.Response, cookies: string[] = []) => send(res, { kind: "redirect", status: 303, location: "/connect", cookies });

  app.post("/connect/disconnect", ...signedPost(async (req, res, { s }) => {
    const id = str(field(req, "grant"), 64);
    if (id === null || !GRANT_ID_RE.test(id)) return void message(res, 400, "Not valid", MSG_BAD_INPUT);
    // The store only revokes a grant that belongs to THIS uid; a foreign or invented id changes nothing.
    const ok = d.store.revokeGrantOf(s.uid, id);
    d.log(`[connect] disconnect uid=${s.uid} grant=${id} result=${ok ? "revoked" : "gone"}`);
    s.flash = ok ? "c:disconnected" : "c:gone";
    back(res);
  }));

  app.post("/connect/identity", ...signedPost(async (req, res, { s }) => {
    const raw = field(req, "body");
    if (typeof raw !== "string") return void message(res, 400, "Not valid", MSG_BAD_INPUT);
    try {
      const saved = await asOwner(d.dataDir, s.uid, async () => writeIdentityCard(raw, new Date(d.now())));
      usage.delete(s.uid);
      d.onTenantChanged?.(s.uid);
      d.log(`[connect] identity uid=${s.uid} version=${saved.version} chars=${saved.body.length}`);
      s.flash = "c:id_saved";
      back(res);
    } catch (err) {
      if (err instanceof IdentityCardError) {
        s.flash = err.code === "empty" ? "c:id_empty"
          : err.code === "too_long" ? "c:id_long"
            : err.code === "secret" ? "c:id_secret"
              : "c:id_invalid";
        return void back(res);
      }
      throw err;
    }
  }));

  app.post("/connect/logout", ...signedPost(async (_req, res, { key }) => {
    flow.end(key);
    back(res, flow.sessionCookies(null));
  }));

  app.post("/connect/download", ...signedPost(async (_req, res, { s }) => {
    if (downloading.has(s.uid)) {
      s.flash = "c:busy";
      return void back(res);
    }
    downloading.add(s.uid);
    const root = tenantRoot(d.dataDir, s.uid);
    const date = new Date(d.now()).toISOString().slice(0, 10);
    const top = `agentrecall-${s.uid}`;
    try {
      res.status(200).set({
        "content-type": "application/x-tar",
        "content-disposition": `attachment; filename="${top}-${date}.tar"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      });
      const stats = await streamTenantTar(root, top, res, { idleMs: DOWNLOAD_IDLE_MS });
      res.end();
      d.log(`[connect] download uid=${s.uid} files=${stats.files} bytes=${stats.bytes} skipped=${stats.skipped}`);
    } catch (err) {
      // Client gone or stalled (TarAbort) or an unexpected failure: either way the response ends here, and the finally below frees the lock.
      d.log(`[connect] download aborted uid=${s.uid} kind=${err instanceof TarAbort ? "client" : ((err as Error)?.name ?? "unknown")}`);
      res.destroy();
    } finally {
      downloading.delete(s.uid);
    }
  }));

  // ---- import ------------------------------------------------------------------------
  const importLimits: ImportLimits = { ...DEFAULT_IMPORT_LIMITS, ...d.importTesting?.limits };
  const gate = new ImportGate(d.now, d.importTesting?.perHour ?? IMPORTS_PER_HOUR, d.importTesting?.maxConcurrent);
  const ipOf = d.importTesting?.ipOf ?? ((req: express.Request): string => ipKey(req.ip));
  const maintain = (): void => {
    void sweepTrash(d.dataDir, d.now()).catch(() => undefined);
    void sweepStaging(d.dataDir, d.now()).catch(() => undefined);
  };
  maintain(); // at start: a crashed run's leftovers, and replaced memories older than 7 days
  void restoreOrphans(d.dataDir, d.now(), d.log).catch(() => undefined); // and a replace that was cut short

  /** A refusal sent before (or while) the upload is read: close the connection, and swallow a bounded amount of what the client still sends so it sees the answer. */
  const refuseUpload = (req: express.Request, res: express.Response, status: number, title: string, msg: string): void => {
    res.set("connection", "close");
    message(res, status, title, msg);
    let seen = 0;
    const stop = setTimeout(() => req.destroy(), 10_000);
    req.on("data", (c: Buffer) => { seen += c.length; if (seen > 64 * 1024 * 1024) req.destroy(); });
    req.on("close", () => clearTimeout(stop));
    req.on("error", () => undefined);
    req.resume();
  };

  app.post("/connect/import", sameOrigin, async (req, res, next) => {
    try {
      // Session first, then the budget, then the declared size: all before a byte of the body is read.
      const found = flow.session(req.headers.cookie);
      if (!found) return void refuseUpload(req, res, 401, "Signed out", MSG_SIGNED_OUT);
      const { s } = found;
      if (!flow.spendAction(s)) {
        res.set("retry-after", "60");
        return void refuseUpload(req, res, 429, "Slow down", MSG_TOO_MANY);
      }
      const boundary = boundaryOf(req.headers["content-type"]);
      if (boundary === null) return void refuseUpload(req, res, 400, "Not valid", MSG_BAD_INPUT);
      const cap = Math.min(d.quotaBytes > 0 ? d.quotaBytes : HARD_IMPORT_CAP, HARD_IMPORT_CAP) + RAW_SLACK;
      if (Number(req.headers["content-length"] ?? 0) > cap) {
        return void refuseUpload(req, res, 413, "Archive too large", "This archive is larger than your memory can take. Pack only the memory files with the command on the connect page.");
      }
      const started = d.now();
      let report;
      try {
        report = await receiveImport(req, {
          dataDir: d.dataDir, uid: s.uid, boundary, quotaBytes: d.quotaBytes, now: d.now, limits: importLimits, hooks: d.importTesting?.hooks, gate, ip: ipOf(req), log: d.log,
          check: (f) => {
            if (!flow.csrfOk(s, f.csrf)) throw new ImportAbort(403, "Refused", MSG_CSRF);
            // Every control of the form must have arrived before the file: nothing is defaulted silently.
            const mode = f.mode === "add" ? "add" : f.mode === "replace" ? "replace" : null;
            if (mode === null || f.confirm === undefined || f.rules_seen !== "1" || (f.rules !== undefined && f.rules !== "1")) {
              throw new ImportAbort(400, "Not valid", MSG_BAD_INPUT);
            }
            if (mode === "replace" && (f.confirm ?? "").trim() !== "REPLACE") {
              throw new ImportAbort(400, "Confirm replace", "To replace your memory, type the word REPLACE in the confirmation box. Nothing was changed.");
            }
            return { ok: true, mode, rules: f.rules === "1" };
          },
        });
      } catch (err) {
        if (!req.socket || req.socket.destroyed || res.destroyed) {
          d.log(`[connect] import aborted uid=${s.uid} kind=${err instanceof ImportAbort ? err.status : "client"}`);
          return;
        }
        if (err instanceof ImportAbort) {
          d.log(`[connect] import refused uid=${s.uid} status=${err.status}`);
          if (err.retryAfter !== undefined) res.set("retry-after", String(err.retryAfter));
          return void refuseUpload(req, res, err.status, err.title, err.message);
        }
        d.log(`[connect] import failed uid=${s.uid} kind=${(err as Error)?.name ?? "unknown"} code=${(err as NodeJS.ErrnoException)?.code ?? "-"}`);
        return void refuseUpload(req, res, 500, "Import failed", MSG_IMPORT_FAILED);
      }
      usage.delete(s.uid);
      d.onTenantChanged?.(s.uid);
      maintain();
      const r = report.refused;
      d.log(`[connect] import uid=${s.uid} mode=${report.mode} imported=${report.imported} existing=${report.skippedExisting} refused=${r.path + r.type + r.size + r.special + r.duplicate} bytes=${report.bytes} ms=${d.now() - started}`);
      send(res, { kind: "page", status: 200, html: importResultPage(ctx, report), cookies: [], signIn: false, surface: "connect" });
    } catch (err) {
      next(err);
    }
  });
}
