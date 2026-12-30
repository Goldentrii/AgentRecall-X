/**
 * site-pages.ts — the HTML (and markdown) of the hosted website: /, /connect, /local,
 * /connect.md, /local.md, /llms.txt. Plain strings, no template engine, no framework.
 *
 * Every interpolated value goes through esc(). The pages load NOTHING from elsewhere:
 * system fonts, inline SVG, one inline stylesheet and one tiny inline script, each
 * allowed by a CSP sha256 hash (see siteHeaders). Nothing here sets a cookie or phones
 * a third party (PRIVACY.md promises none).
 *
 * Design: "index cards" in the site's one dark look: the same tokens (site-theme.ts) as the
 * home page, the film (/film), sign-in and review pages, dark always, gold primary buttons, cyan accents.
 * Headlines are a system serif, commands are mono, everything else is system sans.
 */
import type { LearningCurveResult, RuleHealthSummary } from "agent-recall-core";
import type { TrialState } from "./trial.js";
import { createHash } from "node:crypto";
import { SECRET_DIR_NAMES, SECRET_FOLDER_WORDS, SECRET_NAME_WORDS } from "agent-recall-core";
import { esc } from "./oauth-pages.js";
import { SITE_TOKENS } from "./site-theme.js";
import { ROOT_FILES } from "./tar-import.js";
import { DEFAULT_IMPORT_LIMITS, type ImportReport } from "./import-memory.js";

export const REPO_URL = "https://github.com/Goldentrii/AgentRecall-X";
export const TELEGRAM_URL = "https://t.me/+ywZwoHrg3AM0NDVi";
export const DEFAULT_PRIVACY_URL = `${REPO_URL}/blob/main/PRIVACY.md`;

export interface SiteCtx {
  /** Origin of this server, e.g. https://agentrecallx.com (no trailing slash). */
  base: string;
  privacyUrl: string;
  /** Is hosted sign-in configured (OAuth on)? */
  hosted: boolean;
  /** The base URL was taken from the request's Host header (no configured public URL): pages must not be cached. */
  baseFromHost?: boolean;
}

// ---- assets ---------------------------------------------------------------

const CSS = SITE_TOKENS + `
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.6 var(--sans)}
a{color:inherit;text-underline-offset:3px;text-decoration-thickness:1px}
a:hover{text-decoration-thickness:2px}
:focus-visible{outline:3px solid var(--cyan);outline-offset:3px;border-radius:4px}
.skip{position:absolute;left:-999px;top:8px;background:var(--ink);color:var(--bg);padding:8px 14px;border-radius:8px;z-index:9}
.skip:focus{left:8px}
.wrap{max-width:1080px;margin:0 auto;padding:0 24px}
header.top{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:20px 0}
.brand{display:flex;align-items:center;gap:10px;font:600 19px/1 var(--sans);text-decoration:none;letter-spacing:.02em}
.brand svg{width:30px;height:30px}
nav.main{display:flex;gap:22px;flex-wrap:wrap;font-size:15px}
nav.main a{text-decoration:none;color:var(--muted);padding:6px 0;border-bottom:2px solid transparent}
nav.main a:hover,nav.main a[aria-current]{color:var(--ink);border-bottom-color:var(--gold)}
h1,h2,h3{font-family:var(--serif);line-height:1.12;letter-spacing:-.01em;margin:0}
h1{font-size:clamp(2.35rem,6.4vw,4.1rem);font-weight:500}
h2{font-size:clamp(1.55rem,3.4vw,2.1rem);font-weight:500}
h3{font-size:1.2rem;font-weight:500}
p{margin:0 0 14px}
h1+.lede{margin-top:14px}
.panel h3{margin-top:18px}
.lede{font-size:clamp(1.05rem,2.2vw,1.25rem);color:var(--muted);max-width:34em}
.hero{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);gap:40px;align-items:center;padding:28px 0 56px}
.hero h1{margin:0 0 18px}
.cta{display:flex;gap:12px;flex-wrap:wrap;margin:26px 0 18px}
.btn{display:inline-block;font:600 16px/1 var(--sans);padding:15px 24px;border-radius:999px;border:1px solid var(--gold);background:var(--gold);color:var(--bg);text-decoration:none;cursor:pointer}
.btn:hover{filter:brightness(1.08)}
.btn.alt{background:transparent;color:var(--ink);border-color:var(--edge)}
.btn.alt:hover{filter:none;border-color:var(--ink)}
.btn.small{padding:10px 16px;font-size:14px}
.btn.danger{background:transparent;color:var(--err-ink);border-color:var(--err-line)}
.btn.danger:hover{filter:none;border-color:var(--err-ink)}
.agentnote{font-size:14px;color:var(--dim)}
.agentnote a{font-family:var(--mono);font-size:13px;color:var(--cyan)}
.art{width:100%;height:auto;display:block}
.art .chip{fill:var(--card);stroke:var(--line);stroke-width:2}
.art .wire{stroke:var(--dim);stroke-width:2;fill:none;stroke-dasharray:3 6;stroke-linecap:round}
.art .back{fill:var(--sunk);stroke:var(--line);stroke-width:2}
.art .face{fill:var(--card);stroke:var(--dim);stroke-width:2}
.art text{font-family:var(--sans);fill:var(--ink);font-size:15px}
.art .mono{font-family:var(--mono);font-size:13px;fill:var(--dim)}
.art .head{font-family:var(--serif);font-weight:500;font-size:20px}
.art .hl{fill:var(--gold)}
.art .hltext{fill:var(--bg);font-weight:600;font-size:14px}
.art .dot{fill:var(--cyan)}
.art .rule{stroke:var(--line);stroke-width:2}
.doors{display:grid;grid-template-columns:1fr 1fr;gap:22px;padding:8px 0 24px}
.door{background:var(--card);border:1px solid var(--line);border-top:3px solid var(--gold);border-radius:16px;padding:28px}
.door.local{border-top-color:var(--cyan)}
.door h2{margin:0 0 10px}
.door p{color:var(--muted)}
.door ul{margin:0 0 22px;padding-left:20px;color:var(--ink)}
.door li{margin:4px 0}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;padding:30px 0 20px;margin:0;list-style:none;counter-reset:s}
.steps li{counter-increment:s;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.steps li:before{content:counter(s);display:block;font:600 13px/1 var(--mono);color:var(--gold);margin-bottom:10px}
.steps strong{display:block;font-size:1.05rem;margin-bottom:6px}
.steps span{color:var(--muted);font-size:15.5px}
section.block{padding:34px 0}
footer.foot{border-top:1px solid var(--line);margin-top:48px;padding:26px 0 44px;display:flex;gap:22px;flex-wrap:wrap;justify-content:space-between;color:var(--dim);font-size:15px}
footer.foot nav{display:flex;gap:22px;flex-wrap:wrap}
.panel{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:26px 26px 24px;margin:0 0 22px}
.panel>h2{font-size:1.5rem;margin-bottom:6px}
.panel>p.sub{color:var(--muted);margin-bottom:16px}
.who{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin:6px 0 26px}
.who p{margin:0;color:var(--muted);font-size:15px}
.who form{margin:0}
.idrow{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.idval{font:600 clamp(1.4rem,4vw,2rem)/1.2 var(--mono);background:var(--gold);color:var(--bg);padding:6px 14px;border-radius:8px;overflow-wrap:anywhere}
.cmd{position:relative;margin:10px 0 14px}
pre{margin:0;background:var(--sunk);border:1px solid var(--line);border-radius:10px;padding:14px 16px;font:14px/1.55 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;color:var(--ink)}
.cmd pre{padding-right:84px}
.copy{display:none;position:absolute;top:8px;right:8px;font:600 13px/1 var(--sans);padding:8px 11px;border-radius:999px;border:1px solid var(--edge);background:var(--card);color:var(--ink);cursor:pointer}
.js .copy{display:block}
.copy:hover{border-color:var(--ink)}
.idrow .copy{position:static;display:none}
.js .idrow .copy{display:block}
.tabs{margin-top:6px}
.tabs>input{position:absolute;opacity:0;pointer-events:none}
.tablist{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px}
.tablist label{cursor:pointer;padding:9px 15px;border-radius:999px;border:1px solid var(--line);font-size:15px;font-weight:600;background:var(--sunk);color:var(--muted)}
.tablist label:hover{border-color:var(--dim);color:var(--ink)}
.tabs>input:focus-visible~.tablist label{outline:none}
.tabs .p{display:none}
#t1:checked~.panels #p1,#t2:checked~.panels #p2,#t3:checked~.panels #p3,#t4:checked~.panels #p4,#t5:checked~.panels #p5{display:block}
#t1:checked~.tablist [for=t1],#t2:checked~.tablist [for=t2],#t3:checked~.tablist [for=t3],#t4:checked~.tablist [for=t4],#t5:checked~.tablist [for=t5]{background:var(--gold);color:var(--bg);border-color:var(--gold)}
#t1:focus-visible~.tablist [for=t1],#t2:focus-visible~.tablist [for=t2],#t3:focus-visible~.tablist [for=t3],#t4:focus-visible~.tablist [for=t4],#t5:focus-visible~.tablist [for=t5]{outline:3px solid var(--cyan);outline-offset:3px}
.step-note{color:var(--muted);font-size:15.5px;margin:4px 0 0}
.agentprompt{margin-top:22px;padding-top:20px;border-top:1px dashed var(--line)}
.agentprompt h3{margin-bottom:4px}
details.fold{margin:12px 0;border:1px solid var(--line);border-radius:10px;background:var(--sunk)}
details.fold>summary{cursor:pointer;padding:12px 16px;font-weight:600;border-radius:10px}
details.fold>summary:focus-visible{outline:3px solid var(--cyan);outline-offset:2px}
details.fold[open]>summary{border-bottom:1px solid var(--line);border-bottom-left-radius:0;border-bottom-right-radius:0}
details.fold>.cmd,details.fold>.step-note{margin:12px 14px}
.rows{list-style:none;margin:0;padding:0}
.rows li{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:14px 0;border-top:1px solid var(--line)}
.rows li:first-child{border-top:0}
.rows .name{font-weight:600}
.rows .meta{color:var(--dim);font-size:14px}
.rows form{margin:0}
.empty{color:var(--muted);margin:0}
.bar{height:12px;border-radius:99px;background:var(--sunk);border:1px solid var(--line);overflow:hidden;margin:10px 0 8px}
.bar b{display:block;height:100%;background:var(--gold)}
.bar b.w20{width:20%}.bar b.w40{width:40%}.bar b.w60{width:60%}.bar b.w80{width:80%}.bar b.w100{width:100%}.bar b.w0{width:2%}.bar b.w5{width:5%}.bar b.w10{width:10%}
.bar b.full{background:var(--err-ink)}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:22px}
.pair .panel{margin:0}
.notice{border:1px solid var(--line);border-left-width:4px;border-radius:10px;padding:12px 16px;margin:0 0 20px;font-size:15.5px}
.notice.ok{background:var(--ok-bg);border-color:var(--ok-line);color:var(--ok-ink)}
.notice.err{background:var(--err-bg);border-color:var(--err-line);color:var(--err-ink)}
.notice.plain{background:var(--sunk);border-left-color:var(--cyan);color:var(--ink)}
.notice .meta{display:block;margin-top:4px;font-size:14px}
.trial .rows li>div{min-width:0;flex:1 1 100%}
.trial .rows .btn{margin-top:10px;color:var(--bg)}
.trial .tick{color:var(--ok-ink);background:var(--ok-bg);border:1px solid var(--ok-line);border-radius:999px;padding:1px 9px;font-size:13px;white-space:nowrap}
.trial .muted{opacity:.8}
.signin{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr);gap:34px;align-items:start;padding:20px 0 20px}
.signin ul{padding-left:20px;margin:0 0 14px}
.signin li{margin:6px 0}
.signin .panel form{margin:0 0 10px}
.signin .btn{width:100%;text-align:center;margin-bottom:10px}
code{font:.9em var(--mono);background:var(--sunk);padding:1px 6px;border-radius:5px}
.who h1{font-size:clamp(1.8rem,4vw,2.6rem);margin-bottom:6px}
.small:not(.btn){font-size:14px;color:var(--dim)}
.imp label.opt{display:block;margin:8px 0}
.imp input[type=text],.imp input[type=file]{display:block;margin:6px 0 16px;font:inherit;color:var(--ink);max-width:100%}
.imp input[type=text]{padding:9px 12px;border:1px solid var(--line);border-radius:8px;background:var(--sunk)}
.imp .notice{margin:14px 0}
.owner textarea{display:block;width:100%;min-height:9.5rem;margin:6px 0 12px;padding:10px 12px;font:15px/1.5 var(--mono);color:var(--ink);background:var(--sunk);border:1px solid var(--line);border-radius:8px;resize:vertical;box-sizing:border-box}
.owner .meta{color:var(--dim);font-size:14px;margin:0 0 10px}
.health{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:12px 0 18px}
.hbox{background:var(--sunk);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.hbox b{display:block;font:600 1.45rem/1.15 var(--mono);color:var(--ink);margin-bottom:4px}
.hbox.ok b{color:var(--ok-ink)}.hbox.warn b{color:var(--warn-ink)}.hbox.dim b{color:var(--muted)}
.hbox span{display:block;font-size:13.5px;color:var(--dim)}
.lc-svg{width:100%;height:auto;display:block;background:var(--sunk);border:1px solid var(--line);border-radius:10px;padding:8px;margin:8px 0}
.lc-grid{stroke:var(--line);stroke-width:1}
.lc-whisker{stroke:var(--dim);stroke-width:1.6;stroke-linecap:round}
.lc-line{fill:none;stroke:var(--cyan);stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
.lc-dot{fill:var(--gold);stroke:var(--bg);stroke-width:1.6}
.lc-lbl{font:11.5px var(--mono);fill:var(--dim)}
.msg{max-width:560px;margin:40px auto}
.legal{max-width:46rem;padding:12px 0 8px}
.legal h1{font-size:clamp(2rem,5vw,3rem);margin-bottom:18px}
.legal h2{margin:34px 0 10px;padding-top:22px;border-top:1px solid var(--line)}
.legal h1+p+h2,.legal h1+p+p+h2{margin-top:26px}
.legal ul{margin:0 0 14px;padding-left:22px}
.legal li{margin:6px 0}
.legal a{color:var(--cyan)}
.legal .tbl{overflow-x:auto;margin:0 0 18px;border:1px solid var(--line);border-radius:12px;background:var(--card)}
.legal table{border-collapse:collapse;width:100%;min-width:34rem;font-size:15.5px}
.legal th,.legal td{text-align:left;vertical-align:top;padding:12px 14px;border-top:1px solid var(--line)}
.legal thead th{border-top:0;color:var(--dim);font:600 13px/1.3 var(--sans);letter-spacing:.04em;text-transform:uppercase}
.legal td{color:var(--muted)}
.legal tbody td:first-child{color:var(--ink)}
.support{max-width:46rem;padding:12px 0 8px}
.support h1{font-size:clamp(2rem,5vw,3rem)}
.support .panel{margin:0 0 18px}
.support .panel p:last-child{margin-bottom:0}
.support .panel h2{font-size:1.35rem;margin-bottom:8px}
.support .addr{font:600 1.05rem/1.4 var(--mono);overflow-wrap:anywhere}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@media (max-width:820px){.hero,.signin{grid-template-columns:1fr;gap:28px}.doors,.pair{grid-template-columns:1fr}.steps{grid-template-columns:1fr}}
@media (max-width:560px){.legal .tbl{overflow:visible;border:0;background:none}.legal table,.legal tbody,.legal tr,.legal td{display:block;min-width:0;width:100%}.legal thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}.legal tr{margin:0 0 12px;border:1px solid var(--line);border-radius:12px;background:var(--card);overflow:hidden}.legal td{border-top:0;padding:8px 14px}.legal td:first-child{padding-top:12px}.legal td:last-child{padding-bottom:12px}.legal td[data-label]:not([data-label=""])::before{content:attr(data-label);display:block;color:var(--dim);font:600 12px/1.3 var(--sans);letter-spacing:.04em;text-transform:uppercase;margin-bottom:2px}}
@media (max-width:520px){body{font-size:16px}.wrap{padding:0 18px}.panel{padding:20px 18px}.door{padding:24px 20px 22px}.tablist label{padding:8px 12px;font-size:14px}.btn{width:100%;text-align:center}.cta{flex-direction:column}.cmd pre{padding:14px}.cmd .copy{position:static;width:100%;margin-top:8px;padding:11px}.idrow .copy{position:static}.trial .rows .btn{width:100%}.rows .btn,.who .btn{width:auto}.health{grid-template-columns:1fr}}
@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
`;

const SCRIPT = `document.documentElement.className+=" js";document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;var t=document.getElementById(b.getAttribute("data-copy"));if(!t)return;var o=b.textContent;function done(m){b.textContent=m;setTimeout(function(){b.textContent=o},1600)}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t.textContent).then(function(){done("Copied")},function(){done("Select and copy")})}else{done("Select and copy")}});`;

const sha = (s: string): string => `'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`;
export const STYLE_HASH = sha(CSS);
export const SCRIPT_HASH = sha(SCRIPT);

/** Headers for every site page. `formOrigins`: provider origins, only for a page whose sign-in form redirects to them.
 *  `hashes`: a page with its own inline style/script; no `script` hash means the page has no script (script-src 'none'). */
export function siteHeaders(opts: { formOrigins?: readonly string[]; noStore?: boolean; hashes?: { style: string; script?: string } } = {}): Record<string, string> {
  const extra = (opts.formOrigins ?? []).filter((o) => /^https?:\/\/[A-Za-z0-9.\-:[\]]+$/.test(o));
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy":
      `default-src 'none'; img-src 'self' data:; style-src ${opts.hashes?.style ?? STYLE_HASH}; script-src ${opts.hashes ? (opts.hashes.script ?? "'none'") : SCRIPT_HASH}; base-uri 'none'; ` +
      `form-action 'self'${extra.length ? " " + extra.join(" ") : ""}; frame-ancestors 'none'`,
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": opts.noStore === false ? "public, max-age=300" : "no-store",
  };
}

export const TEXT_HEADERS: Record<string, string> = {
  "content-type": "text/plain; charset=utf-8",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "public, max-age=300",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

// Colours repeat SITE_TOKENS (--line, --dim, --card, --gold, --bg): an SVG used as a favicon cannot read
// CSS variables. A test in hosted-site.test.mjs fails if any of them stops being a token value.
const MARK = `<svg viewBox="0 0 40 40" aria-hidden="true" focusable="false"><rect x="9" y="3" width="28" height="22" rx="5" fill="#1e2a3b" stroke="#9aaec3" stroke-width="2.4"/><rect x="5" y="9" width="28" height="22" rx="5" fill="#0c121c" stroke="#9aaec3" stroke-width="2.4"/><rect x="1.5" y="15" width="28" height="22" rx="5" fill="#F5C451" stroke="#9aaec3" stroke-width="2.4"/><circle cx="23.5" cy="21.5" r="3" fill="#04060a"/></svg>`;

export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">${MARK.replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "")}</svg>`;

// ---- layout ---------------------------------------------------------------

type Nav = "home" | "connect" | "local" | "privacy" | "support" | "none";

function layout(title: string, body: string, ctx: SiteCtx, nav: Nav, description = "One memory shared by every AI agent you use."): string {
  const cur = (n: Nav) => (nav === n ? ' aria-current="page"' : "");
  const indexable = nav === "home" || nav === "local" || nav === "privacy" || nav === "support";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${esc(title)}</title><meta name="description" content="${esc(description)}">` +
    `<meta name="color-scheme" content="dark"><meta name="robots" content="${indexable ? "index,follow" : "noindex"}">` +
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml">` +
    `<link rel="alternate" type="text/markdown" href="/connect.md" title="Connect an agent (for agents)">` +
    `<link rel="alternate" type="text/markdown" href="/local.md" title="Run locally (for agents)">` +
    `<style>${CSS}</style></head><body>` +
    `<a class="skip" href="#main">Skip to content</a>` +
    `<div class="wrap"><header class="top"><a class="brand" href="/" aria-label="AgentRecall home">${MARK}AgentRecall</a>` +
    `<nav class="main" aria-label="Main"><a href="/connect"${cur("connect")}>Connect an agent</a><a href="/local"${cur("local")}>Run it locally</a>` +
    `<a href="${REPO_URL}" rel="noopener">GitHub</a></nav></header>` +
    `<main id="main">${body}</main>` +
    `<footer class="foot"><span>AgentRecall is open source (MIT). Memory you host here is private to your account.</span>` +
    footerNav(nav) + `</footer>` +
    `</div><script>${SCRIPT}</script></body></html>`;
}

/** The footer links, on every site page (the home page and the film use it too). Privacy and Support are this site's own pages. */
export function footerNav(current?: Nav): string {
  const cur = (n: Nav) => (current === n ? ' aria-current="page"' : "");
  return `<nav aria-label="Footer"><a href="${REPO_URL}" rel="noopener">GitHub</a><a href="/privacy"${cur("privacy")}>Privacy</a>` +
    `<a href="/support"${cur("support")}>Support</a><a href="${TELEGRAM_URL}" rel="noopener">Telegram</a></nav>`;
}

/** A closed-by-default disclosure, so long copy blocks do not stack up on a phone. */
function fold(title: string, inner: string): string {
  return `<details class="fold"><summary>${esc(title)}</summary>${inner}</details>`;
}

/** A copyable block. `id` must be unique on the page. */
function cmd(id: string, text: string): string {
  return `<div class="cmd"><pre id="${esc(id)}" tabindex="0">${esc(text)}</pre><button type="button" class="copy" data-copy="${esc(id)}">Copy</button></div>`;
}

// ---- the instructions (shared by the pages and the .md files) -------------------

const GITHUB_SKILL = "https://raw.githubusercontent.com/Goldentrii/AgentRecall-X/main/SKILL.md";
const HOOKS_URL = `${REPO_URL}#hooks-claude-code-runs-the-loop-for-you`;

const claudeCode = (b: string) => `claude mcp add --scope user --transport http agent-recall ${b}/mcp`;
const codex = (b: string) => `codex mcp add agent-recall --url ${b}/mcp`;
const cursorJson = (b: string) => `{ "mcpServers": { "agent-recall": { "url": "${b}/mcp" } } }`;

export function hostedAgentPrompt(b: string): string {
  return [
    `Connect yourself to my AgentRecall memory (one memory shared by all my agents). The MCP server is ${b}/mcp (Streamable HTTP, sign-in with OAuth).`,
    ``,
    `- If you are Claude Code, run: ${claudeCode(b)}`,
    `  Then tell me to type /mcp, pick agent-recall and choose Authenticate, so I can sign in with GitHub in my browser.`,
    `- If you are Codex, run: ${codex(b)}`,
    `  Then run: codex mcp login agent-recall  (I sign in in the browser).`,
    `- If you are Cursor, add this to ~/.cursor/mcp.json and tell me to sign in when Cursor prompts: ${cursorJson(b)}`,
    `- Any other MCP client: add ${b}/mcp as a Streamable HTTP server and let it start the OAuth sign-in.`,
    ``,
    `Do not ask for my password or any token: the sign-in happens in my browser. When it is connected, call session_start (project "auto") and tell me what it returned. Full instructions: ${b}/connect.md`,
  ].join("\n");
}

export function starterSkillsPrompt(b: string): string {
  return [
    `Help me set up the 3 core skills for this project using AgentRecall (${b}/mcp):`,
    ``,
    `1. Design Principles (how we make trade-offs; never hard bans):`,
    `   Call check with human_correction: { rule, why, applies_when, kind: "principle", tradeoff, scope: "user" | "project" }.`,
    `   Ask me for 3-5 durable trade-off principles (not "never do X" bans — save bans as default kind: "correction").`,
    `   Because this server stages proposals, tell me to approve them at ${b}/review.`,
    `2. Project Goals (measurable targets, not vague wishes):`,
    `   Call session_end with state.success_metrics: ["metric: baseline -> target; guard: <bound>"].`,
    `   Ask me for 1-3 measurable success metrics for this project.`,
    `3. Empirical Research (evidence over opinion before building):`,
    `   Before starting a new feature or refactor, inspect real files/logs and run at least one concrete check.`,
    `   If AgentCraft MCP is installed, compile with agent_craft_compile(template="empirical-research").`,
    `   Otherwise score every principle (ALIGN | TENSION | VIOLATION) and goal (MOVES_METRIC | NEUTRAL | REGRESSES), then emit GO | PIVOT | REJECT.`,
    ``,
    `Full starter kit: ${REPO_URL}/blob/main/docs/starter-kit.md`,
  ].join("\n");
}

export function gptCodexInstructions(b: string): string {
  return [
    `# AgentRecall + 3 Core Skills (ChatGPT / Custom GPT & Codex)`,
    `MCP server: ${b}/mcp (Streamable HTTP, OAuth sign-in in browser — never paste tokens).`,
    ``,
    `Every session:`,
    `1. Call session_start(project="auto") first and follow loaded rules, design principles, and state.success_metrics.`,
    `2. Recommended 3 core skills to use in this workspace:`,
    `   - /design-principles: propose trade-off guides via check({ human_correction: { rule, why, applies_when, kind: "principle", tradeoff } }). Keep hard bans as kind: "correction".`,
    `   - /project-goals: save measurable targets via session_end({ state: { success_metrics: ["metric: baseline -> target; guard: <bound>"] } }).`,
    `   - /empirical-research: test proposals against principles and success_metrics with real evidence before coding; if AgentCraft MCP is connected, use agent_craft_compile(template="empirical-research").`,
    `3. Do not store rules with remember (notes only). Tell the owner to approve staged proposals at ${b}/review.`,
    `4. Call session_end before finishing so the next agent inherits updated goals and lessons.`,
    ``,
    `Setup guide: ${REPO_URL}/blob/main/docs/chatgpt-codex-setup.md`,
  ].join("\n");
}

export function localAgentPrompt(): string {
  return [
    `Install AgentRecall locally for me (fully offline; memory is plain markdown in ~/.agent-recall/).`,
    ``,
    `1. Add the MCP server for the client you are running in:`,
    `   - Claude Code: claude mcp add --scope user agent-recall -- npx -y agent-recall-mcp`,
    `   - Codex: codex mcp add agent-recall -- npx -y agent-recall-mcp`,
    `   - Cursor / Windsurf: add { "mcpServers": { "agent-recall": { "command": "npx", "args": ["-y", "agent-recall-mcp"] } } } to the client's MCP config.`,
    `2. If you are Claude Code, also install the skill: mkdir -p ~/.claude/skills/agent-recall && curl -o ~/.claude/skills/agent-recall/SKILL.md ${GITHUB_SKILL}`,
    `3. Optional, only after I say yes: npm i -g agent-recall-cli, then wire the hooks from ${HOOKS_URL} into ~/.claude/settings.json. Show me the exact change first; do not overwrite my existing hooks.`,
    `4. Verify: restart if needed, call session_start (project "auto") and tell me what it returned.`,
    ``,
    `Full instructions: ${REPO_URL}#local-install`,
  ].join("\n");
}

// ---- packing a local store ----------------------------------------------------------

const ROOT_LIST = ROOT_FILES.join(" ");
const PACK_NAME = "agent-recall-memory.tar";

/**
 * Owner/group written into the archive as 0. ustar stores ids in 7 octal digits (max
 * 2097151): GNU tar and bsdtar both REFUSE to pack for a user above that (GCP OS Login,
 * LDAP/AD users: e.g. uid 3000000000), and the import never uses ownership anyway.
 * GNU tar spells it --owner/--group; bsdtar (macOS, Windows) has --uid/--gid since 2010.
 */
export const TAR_OWNER_FLAGS = {
  gnu: ["--owner=0", "--group=0", "--numeric-owner"],
  bsd: ["--uid", "0", "--gid", "0"],
} as const;

/**
 * What a pack never takes from a project — the same rule as classifyPath / core isSecretMemoryPath:
 * the raw transcript tier; a folder whose name contains SECRET_FOLDER_WORDS or is a known secret
 * folder; a file whose name STARTS with SECRET_NAME_WORDS + `.`/`_`/`-`. (Dot paths are already out.)
 */
const RAW_TIER = "journal/archive/raw";
/** Secret-holding folder names; the dot ones (.ssh, .aws, …) are already excluded with every dotfile. */
const SECRET_DIRS = SECRET_DIR_NAMES.filter((d) => !d.startsWith("."));
const FIND_SECRET_EXCLUDES = [
  ...SECRET_FOLDER_WORDS.map((w) => `-not -ipath 'projects/*/*${w}*/*'`),
  ...SECRET_DIRS.map((d) => `-not -path 'projects/*/${d}/*'`),
  ...SECRET_NAME_WORDS.flatMap((w) => [".", "_", "-"].map((sep) => `-not -iname '${w}${sep}*'`)),
].join(" ");
const PS_SECRET_RE =
  `^projects/[^/]+/(${RAW_TIER}/|(.*/)?((${SECRET_DIRS.join("|")})/|[^/]*(${SECRET_FOLDER_WORDS.join("|")})[^/]*/)|(.*/)?(${SECRET_NAME_WORDS.join("|")})([._-][^/]*)?$)`;
const psArray = (xs: readonly string[]): string => `@(${xs.map((x) => `'${x}'`).join(",")})`;

/** bash / zsh: only memory files (root files that exist + projects/**.{md,json,jsonl,txt}, no dotfiles, no raw transcripts, no secret-named paths), POSIX ustar, owner 0. */
export const PACK_BASH =
  `cd "\${AGENT_RECALL_ROOT:-$HOME/.agent-recall}" && { ls -1 ${ROOT_LIST} 2>/dev/null; ` +
  `find projects -type f \\( -iname '*.md' -o -iname '*.json' -o -iname '*.jsonl' -o -iname '*.txt' \\) -not -path '*/.*' ` +
  `-not -path 'projects/*/${RAW_TIER}/*' ${FIND_SECRET_EXCLUDES} 2>/dev/null; } ` +
  `| tar --format=ustar $(tar --version 2>/dev/null | grep -q 'GNU tar' && echo ${TAR_OWNER_FLAGS.gnu.join(" ")} || echo ${TAR_OWNER_FLAGS.bsd.join(" ")}) -cf "$HOME/${PACK_NAME}" -T -`;

/** PowerShell 5.1+/7 with the Windows system tar (bsdtar). */
export const PACK_POWERSHELL = [
  `$r = if ($env:AGENT_RECALL_ROOT) { $env:AGENT_RECALL_ROOT } else { Join-Path $HOME '.agent-recall' }`,
  `Push-Location -LiteralPath $r`,
  `$n = (Get-Location).ProviderPath.TrimEnd('\\').Length + 1`,
  `$f = @(@(${ROOT_FILES.map((x) => `'${x}'`).join(",")}) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })`,
  `$f += @(Get-ChildItem projects -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.md','.json','.jsonl','.txt' } | ForEach-Object { $_.FullName.Substring($n).Replace('\\','/') } | Where-Object { -not $_.Contains('/.') -and $_ -notmatch '${PS_SECRET_RE}' })`,
  `$l = Join-Path $env:TEMP 'agent-recall-files.txt'`,
  `[IO.File]::WriteAllLines($l, [string[]]$f)`,
  // Windows' own tar is bsdtar, but Git's GNU tar can come first on PATH: pick the owner flags by flavour, as bash does.
  // Prefer Windows' own bsdtar: Git's GNU tar can come first on PATH, and GNU tar reads "C:\\…" in -f as a remote host
  // unless --force-local is given. A failed tar must fail the command (Pop-Location would otherwise exit 0).
  `$t = Join-Path $env:SystemRoot 'System32\\tar.exe'; if (-not (Test-Path -LiteralPath $t)) { $t = 'tar' }`,
  `$o = if ((& $t --version) -match 'GNU tar') { ${psArray(TAR_OWNER_FLAGS.gnu)} + @('--force-local') } else { ${psArray(TAR_OWNER_FLAGS.bsd)} }`,
  `& $t --format=ustar @o -cf (Join-Path $HOME '${PACK_NAME}') -T $l`,
  `$c = $LASTEXITCODE`,
  `Pop-Location`,
  `if ($c) { exit $c }`,
].join("; ");

export function importAgentPrompt(b: string): string {
  return [
    `Pack my local AgentRecall memory into one .tar file so I can import it into my hosted AgentRecall account. You cannot upload it: I do that myself in my browser.`,
    ``,
    `- macOS / Linux / Git Bash (bash or zsh), run: ${PACK_BASH}`,
    `- Windows PowerShell, run: ${PACK_POWERSHELL}`,
    ``,
    `This writes ${PACK_NAME} in my home folder. It holds only memory files (projects/**, awareness, insights, identity card), never config.json, telemetry, keys, logs, raw session transcripts or secret-named files. A missing optional file is fine.`,
    `Then tell me the full path of the file and ask me to open ${b}/connect, find "Import memory", choose that file and press Import. Do not send the file anywhere else. Full instructions: ${b}/connect.md`,
  ].join("\n");
}

// ---- legal pages -----------------------------------------------------------------

export const ISSUES_URL = `${REPO_URL}/issues`;

/** /privacy: PRIVACY.md rendered (see legal.ts). `policyHtml` is already safe HTML from markdown-lite. */
export function privacyPage(ctx: SiteCtx, policyHtml: string): string {
  return layout("Privacy policy: AgentRecall", `<article class="legal">${policyHtml}</article>`, ctx, "privacy",
    "How the hosted AgentRecall service handles your data.");
}

/** /privacy when the shipped policy text could not be loaded: say so, never show partial text. */
export function privacyUnavailablePage(ctx: SiteCtx): string {
  return layout("Privacy policy: AgentRecall", `<div class="panel msg"><h1>Privacy policy unavailable</h1>` +
    `<p>This server could not load its privacy policy text just now. The same policy is on GitHub: <a href="${esc(DEFAULT_PRIVACY_URL)}" rel="noopener">PRIVACY.md</a>.</p></div>`, ctx, "none");
}

/** /support: the contact address is the one PRIVACY.md names (passed in, never typed here). */
export function supportPage(ctx: SiteCtx, contact: string | null): string {
  const mail = contact === null ? "" :
    `<section class="panel"><h2>Email</h2><p>For account questions, data requests and deletion, write to ` +
    `<a class="addr" href="mailto:${esc(contact)}">${esc(contact)}</a>.</p>` +
    `<p>Please do not put personal data in public issues. Data requests are answered within one month, as the <a href="/privacy">privacy policy</a> says.</p></section>`;
  return layout("Support: AgentRecall", `<div class="support"><h1>Support</h1>` +
    `<p class="lede">AgentRecall is a free, early-stage project run by one person. Support is best effort: there is no support team and no guaranteed response time.</p>` +
    mail +
    `<section class="panel"><h2>Bugs and questions</h2><p>Open an issue on <a href="${ISSUES_URL}" rel="noopener">GitHub</a>. Issues are public, so they also help the next person with the same problem.</p></section>` +
    `<section class="panel"><h2>Community</h2><p>Talk to other users in the <a href="${TELEGRAM_URL}" rel="noopener">Telegram group</a>.</p></section></div>`,
    ctx, "support", "How to get help with AgentRecall.");
}

/** The settings.json hook entry for /connect.md. ${…} are Claude Code's own placeholders, substituted when the hook runs. */
export const HOOK_ENTRY = JSON.stringify({ hooks: [{ type: "mcp_tool", server: "agent-recall", tool: "session_start", input: { format: "hook", hookEvent: "${hook_event_name}", hookSession: "${session_id}" } }] });
/** The SessionStart "compact" entry: Claude Code keeps the session id across compaction, so this one has no hookSession and always re-injects. */
export const HOOK_ENTRY_COMPACT = JSON.stringify({ matcher: "compact", hooks: [{ type: "mcp_tool", server: "agent-recall", tool: "session_start", input: { format: "hook", hookEvent: "${hook_event_name}" } }] });

export function connectMarkdown(b: string, hosted: boolean): string {
  return [
    `# Connect an agent to AgentRecall (hosted)`,
    ``,
    hosted
      ? `AgentRecall is one memory shared by every AI agent a person uses. This server is ${b}. MCP endpoint: ${b}/mcp (Streamable HTTP, OAuth 2.1 sign-in with GitHub). Sign-up is free.`
      : `Hosted sign-in is not configured on this server (${b}). Use a local install instead: ${b}/local.md`,
    ``,
    `You (the agent) cannot sign in for the human. The human signs in with their own browser. Do not ask for passwords or tokens.`,
    ``,
    `## Steps`,
    ``,
    `1. Add the server to your MCP client.`,
    `   - Claude Code: \`${claudeCode(b)}\` then tell the human to type /mcp, pick agent-recall, choose Authenticate.`,
    `   - Codex: \`${codex(b)}\` then \`codex mcp login agent-recall\`.`,
    `   - Cursor: add to ~/.cursor/mcp.json: \`${cursorJson(b)}\``,
    `   - claude.ai: Settings, Connectors, Add custom connector, URL ${b}/mcp`,
    `   - Any other client that supports Streamable HTTP with OAuth: give it ${b}/mcp and nothing else.`,
    `2. The human signs in with GitHub in the browser window that opens. Their AgentRecall ID is created on first sign-in (for example gh-123456); no email is collected.`,
    `3. Call \`session_start\` with \`project: "auto"\` and report what it returned.`,
    ``,
    `## After connecting`,
    ``,
    `- Dashboard (human, browser): ${b}/connect shows the ID, connected agents (disconnect any), storage used, and "Download my memory".`,
    `- Corrections you propose with \`check\` wait for the human to approve them at ${b}/review. Tell them it is waiting.`,
    `- Loop: session_start first; remember for facts; check for corrections and before risky actions; session_end when done. Saying "noted" is not saving: only a tool call saves.`,
    `- Claude Code (optional): a hook can load the briefing on each session's first prompt with no tool call. Add to ~/.claude/settings.json under hooks.UserPromptSubmit: \`${HOOK_ENTRY}\`, and under hooks.SessionStart: \`${HOOK_ENTRY_COMPACT}\` (reloads it after compaction). Show the human the exact change and get a yes first; never overwrite existing hooks. Details: ${REPO_URL}/blob/main/docs/hosted-server.md#claude-code-load-the-briefing-with-a-hook`,
    ``,
    `## Recommended first-session setup (3 core skills)`,
    ``,
    `To get compounding value from session 1, help the human seed these three skills:`,
    ``,
    `1. **Design principles** — save durable trade-off guides (never hard bans) via \`check\` with \`human_correction: { rule, why, applies_when, kind: "principle", tradeoff }\`. Keep hard bans as default \`kind: "correction"\`.`,
    `2. **Project goals** — save measurable targets via \`session_end\` with \`state.success_metrics: ["metric: baseline -> target; guard: <bound>"]\`.`,
    `3. **Empirical research** — verify proposals against principles and \`success_metrics\` with at least one concrete check before building (or \`agent_craft_compile(template="empirical-research")\` when AgentCraft MCP is connected).`,
    ``,
    `- Starter kit (AgentRecall v3.7.0 + AgentCraft v0.6.0): ${REPO_URL}/blob/main/docs/starter-kit.md`,
    `- ChatGPT / Custom GPT & Codex setup: ${REPO_URL}/blob/main/docs/chatgpt-codex-setup.md`,
    ``,
    ...(hosted ? [
      `## Import a local memory`,
      ``,
      `Months of memory may already live in ~/.agent-recall on the human's computer. The human can bring it into this account. You cannot upload it: only the human, signed in in the browser, can (an agent token is refused on purpose, because imported corrections become always-followed rules).`,
      ``,
      `1. Pack it. Only memory files are included, in POSIX ustar (a missing optional file is fine):`,
      `   - bash / zsh: \`${PACK_BASH}\``,
      `   - PowerShell: \`${PACK_POWERSHELL}\``,
      `   Result: ${PACK_NAME} in the home folder. Store root is $AGENT_RECALL_ROOT, else ~/.agent-recall.`,
      `   Rules (corrections, behaviour policies, personal profile, identity card) are NOT imported unless the human ticks "Also import always-follow rules": they become active for all agents at once.`,
      `2. Tell the human to open ${b}/connect, find "Import memory", choose the file, pick "Add" (keeps everything already here, never overwrites) or "Replace" (type REPLACE; the old memory is kept 7 days, then deleted), and press Import.`,
      `3. The result page lists what was imported, skipped (already present) and refused. Then call \`session_start\` and report what it returned.`,
      ``,
      `Accepted: projects/<name>/** (.md .json .jsonl .txt) and the root files ${ROOT_FILES.join(", ")}. Never imported: config.json, telemetry, tmp, working-memory, logs, locks, vector indexes, dotfiles, links, raw session transcripts (projects/<name>/${RAW_TIER}/), secret-named folders (names containing ${SECRET_FOLDER_WORDS.join(" or ")}) and files whose names start with ${SECRET_NAME_WORDS.join(", ")}. Every file is scanned for secrets: a rule file holding one is refused, any other file is imported with the secret replaced by a placeholder. Only import an archive the human made themselves.`,
      ``,
    ] : []),
    `Local install instead: ${b}/local.md`,
    ``,
  ].join("\n");
}

export function localMarkdown(b: string): string {
  return [
    `# Run AgentRecall locally`,
    ``,
    `Fully offline. Memory is plain markdown in ~/.agent-recall/. By default nothing leaves the machine (the Supabase mirror, Telegram reports and cloud embeddings are all opt-in).`,
    ``,
    `## Install (run these for the human)`,
    ``,
    `- Claude Code: \`claude mcp add --scope user agent-recall -- npx -y agent-recall-mcp\``,
    `- Codex: \`codex mcp add agent-recall -- npx -y agent-recall-mcp\``,
    `- Cursor / Windsurf: \`{ "mcpServers": { "agent-recall": { "command": "npx", "args": ["-y", "agent-recall-mcp"] } } }\``,
    `- VS Code (.vscode/mcp.json): \`{ "servers": { "agent-recall": { "command": "npx", "args": ["-y", "agent-recall-mcp"] } } }\``,
    ``,
    `## Claude Code extras (optional)`,
    ``,
    `- Skill: \`mkdir -p ~/.claude/skills/agent-recall && curl -o ~/.claude/skills/agent-recall/SKILL.md ${GITHUB_SKILL}\``,
    `- Hooks that run the memory loop without agent discipline: \`npm i -g agent-recall-cli\`, then add the hooks from ${HOOKS_URL} to ~/.claude/settings.json. Show the human the exact change and get a yes first; never overwrite existing hooks.`,
    ``,
    `## Verify`,
    ``,
    `Call \`session_start\` with \`project: "auto"\` and report what it returned.`,
    ``,
    `Prefer a hosted memory shared across devices? ${b}/connect.md`,
    `Source and docs: ${REPO_URL}`,
    ``,
  ].join("\n");
}

export function llmsTxt(b: string): string {
  return [
    `# AgentRecall`,
    ``,
    `> One memory shared by every AI agent you use. Rules, corrections and project state follow the user from Claude Code to Codex to Cursor and any MCP client. Hosted (${b}/mcp, free, sign in with GitHub) or local and fully offline (npx -y agent-recall-mcp).`,
    ``,
    `## Set up (for agents)`,
    ``,
    `- [Connect to the hosted server](${b}/connect.md): add ${b}/mcp to your MCP client; the human signs in with GitHub`,
    `- [Install locally](${b}/local.md): npx -y agent-recall-mcp, plain markdown in ~/.agent-recall/`,
    `- [Claude Code hook](${REPO_URL}/blob/main/docs/hosted-server.md#claude-code-load-the-briefing-with-a-hook): session_start with format "hook" loads the briefing once per session through a type "mcp_tool" hook`,
    ``,
    `## For humans`,
    ``,
    `- [Website](${b}/): connect an agent or run it locally`,
    `- [Dashboard](${b}/connect): your ID, connected agents, storage, download your memory`,
    `- [Review corrections](${b}/review): approve or reject what your agents propose`,
    ``,
    `## Docs`,
    ``,
    `- [README](${REPO_URL}/blob/main/README.md)`,
    `- [Starter kit (3 core skills)](${REPO_URL}/blob/main/docs/starter-kit.md)`,
    `- [ChatGPT / Custom GPT & Codex setup](${REPO_URL}/blob/main/docs/chatgpt-codex-setup.md)`,
    `- [Hosted server](${REPO_URL}/blob/main/docs/hosted-server.md)`,
    `- [Privacy policy](${b}/privacy)`,
    `- [Support](${b}/support)`,
    `- [AGENTS.md](${REPO_URL}/blob/main/AGENTS.md): lifecycle doctrine`,
    ``,
  ].join("\n");
}

// ---- hero art -------------------------------------------------------------

const HERO_ART = `<svg class="art" viewBox="0 0 460 380" role="img" aria-labelledby="hero-t hero-d">` +
  `<title id="hero-t">One memory, every agent</title>` +
  `<desc id="hero-d">Claude Code, Codex, Cursor and claude.ai all connect to one memory card. At session_start every agent gets the same card: the hard rules, such as ask before a version bump, and the project state.</desc>` +
  `<path class="wire" d="M150 62C190 62 190 150 226 150"/><path class="wire" d="M150 138C190 138 200 168 226 168"/><path class="wire" d="M150 214C190 214 200 190 226 190"/><path class="wire" d="M150 290C190 290 190 210 226 210"/>` +
  `<g><rect class="chip" x="8" y="40" width="142" height="44" rx="12"/><text x="24" y="68">Claude Code</text>` +
  `<rect class="chip" x="8" y="116" width="142" height="44" rx="12"/><text x="24" y="144">Codex</text>` +
  `<rect class="chip" x="8" y="192" width="142" height="44" rx="12"/><text x="24" y="220">Cursor</text>` +
  `<rect class="chip" x="8" y="268" width="142" height="44" rx="12"/><text x="24" y="296">claude.ai</text></g>` +
  `<rect class="back" x="250" y="40" width="214" height="296" rx="16" transform="rotate(5 352 188)"/>` +
  `<rect class="back" x="244" y="34" width="214" height="296" rx="16" transform="rotate(2.5 346 182)"/>` +
  `<rect class="face" x="232" y="26" width="216" height="304" rx="16"/>` +
  `<circle class="dot" cx="422" cy="52" r="8"/>` +
  `<text class="mono" x="252" y="58">session_start</text>` +
  `<text class="head" x="252" y="96">Hard rules</text>` +
  `<rect class="hl" x="246" y="112" width="190" height="30" rx="5"/><text class="hltext" x="258" y="133">Ask before a version bump</text>` +
  `<circle class="dot" cx="260" cy="168" r="4"/><text x="274" y="173">Never push to main</text>` +
  `<circle class="dot" cx="260" cy="198" r="4"/><text x="274" y="203">Use pnpm, not npm</text>` +
  `<line class="rule" x1="252" y1="226" x2="428" y2="226"/>` +
  `<text class="head" x="252" y="256">Project state</text>` +
  `<text class="mono" x="252" y="282">goal  ship the hosted site</text>` +
  `<text class="mono" x="252" y="304">next  review the PR</text>` +
  `</svg>`;

// ---- pages ----------------------------------------------------------------

export function homePage(ctx: SiteCtx): string {
  return layout("AgentRecall: one memory for every AI agent",
    `<section class="hero"><div>` +
    `<h1>Teach one agent. Every agent remembers.</h1>` +
    `<p class="lede">AgentRecall is one memory shared by Claude Code, Codex, Cursor, claude.ai and any MCP client. Your rules, corrections and project state follow you from tool to tool.</p>` +
    `<div class="cta"><a class="btn" href="/connect">Connect an agent</a><a class="btn alt" href="/local">Run it locally</a></div>` +
    `<p class="agentnote">Are you an AI agent? Read <a href="/connect.md">/connect.md</a> or <a href="/local.md">/local.md</a>.</p>` +
    `</div>${HERO_ART}</section>` +
    `<section class="doors" aria-label="Choose how to use AgentRecall">` +
    `<article class="door"><h2>Connect an agent</h2><p>We host the memory. Sign in with GitHub, get your ID, add one URL to your agent.</p>` +
    `<ul><li>Ready in about a minute</li><li>Free, stored in Frankfurt (EU)</li><li>One memory across devices and agents</li></ul>` +
    `<a class="btn" href="/connect">Connect an agent</a></article>` +
    `<article class="door local"><h2>Run it locally</h2><p>Everything stays on your machine, as plain markdown files you can read.</p>` +
    `<ul><li>Works fully offline</li><li>One npx command, or let your agent install it</li><li>Optional hooks run the loop for you</li></ul>` +
    `<a class="btn alt" href="/local">Install locally</a></article></section>` +
    `<section class="block"><h2>How the hosted memory works</h2><ol class="steps">` +
    `<li><strong>Sign in with GitHub</strong><span>Your AgentRecall ID is created on first sign-in. No email is collected.</span></li>` +
    `<li><strong>Add the server URL</strong><span>One command for Claude Code, Codex or Cursor. Agents sign in through your browser.</span></li>` +
    `<li><strong>Every agent remembers</strong><span>At the start of each session your agents load the same rules and project state.</span></li></ol></section>`,
    ctx, "home", "AgentRecall is one memory shared by every AI agent you use: Claude Code, Codex, Cursor, claude.ai and any MCP client. Hosted or fully local.");
}

export interface SignInPageView {
  providers: Array<{ name: string; label: string }>;
  error?: string;
  privacyUrl?: string;
}

export function connectSignInPage(ctx: SiteCtx, v: SignInPageView): string {
  return layout("Connect an agent: AgentRecall",
    `<section class="signin"><div>` +
    `<h1>Connect an agent</h1><p class="lede">Sign in once. You get your own private memory and the exact commands to connect your agents.</p>` +
    `<ul><li>Your AgentRecall ID, created on first sign-in. No email is collected.</li>` +
    `<li>One command each for Claude Code, Codex, Cursor and claude.ai.</li>` +
    `<li>See every connected agent and disconnect any of them.</li>` +
    `<li>Download all of your memory whenever you like.</li></ul>` +
    `<p class="small">Prefer to keep everything on your own machine? <a href="/local">Run it locally</a>.</p></div>` +
    `<div class="panel"><h2>Sign in</h2><p class="sub">Free. The only cookie is the one that keeps you signed in for 30 minutes.</p>` +
    (v.error ? `<div class="notice err" role="alert">${esc(v.error)}</div>` : "") +
    `<form method="post" action="/connect/start">` +
    v.providers.map((p, i) => `<button type="submit" class="btn${i === 0 ? "" : " alt"}" name="provider" value="${esc(p.name)}">Sign in with ${esc(p.label)}</button>`).join("") +
    `</form><p class="small">Agents cannot use this page: it refuses API tokens.</p></div></section>`,
    ctx, "connect");
}

export function connectUnavailablePage(ctx: SiteCtx): string {
  return layout("Connect an agent: AgentRecall",
    `<section class="msg"><h1>Hosted sign-in is not set up here</h1>` +
    `<p class="lede">This server has no GitHub or Google sign-in configured, so it cannot create hosted accounts. You can still run AgentRecall on your own machine.</p>` +
    `<div class="cta"><a class="btn" href="/local">Run it locally</a><a class="btn alt" href="/">Back to the home page</a></div></section>`,
    ctx, "connect");
}

export function messagePage(ctx: SiteCtx, title: string, message: string, back: { href: string; label: string }): string {
  return layout(`${title}: AgentRecall`,
    `<section class="msg"><h1>${esc(title)}</h1><div class="notice err" role="alert">${esc(message)}</div>` +
    `<p><a class="btn alt" href="${esc(back.href)}">${esc(back.label)}</a></p></section>`, ctx, "none");
}

/** One agent that is connected right now (live OAuth grant or live token). `grantId` set = it has a Disconnect button. */
export interface AgentRow {
  grantId?: string;
  name: string;
  signIn: string;
  connectedAt: string;
  lastSeen?: string;
  lastTool?: string;
  calls: number;
}

export interface DashboardView {
  account: string;
  uid: string;
  csrf: string;
  notice?: { kind: "ok" | "err"; text: string };
  agents: AgentRow[];
  /** ms epoch, for "last active ... ago". */
  now: number;
  usedBytes: number;
  /** 0 = no quota. */
  quotaBytes: number;
  pending: number;
  trial: TrialState;
  ownerCard?: { version: number; body: string } | null;
  learningCurve?: LearningCurveResult;
  ruleHealth?: RuleHealthSummary;
}

export const TRIAL_RULE_SAY = "Remember this rule: always answer me in one short paragraph.";
export const TRIAL_ASK_SAY = "What rules do I have?";

/** The "See it work" card: three steps decided from server records (see trial.ts). Says only what those records show. */
function trialCard(t: TrialState): string {
  const step = (n: 1 | 2 | 3, title: string, body: string, state = ""): string =>
    `<li data-step="${n}" data-done="${t.done[n - 1]}"${state ? ` class="${state}"` : ""}><div><div class="name">${n}. ${esc(title)}${t.done[n - 1] ? ` <span class="tick">&#10003; done</span>` : ""}</div>${body}</div></li>`;
  const unknown = `<div class="meta">This could not be checked just now. Reload in a moment.</div>`;
  const cap = t.capped ? `<div class="meta">Not found among your most recent rules.</div>` : "";
  const s1 = step(1, "Connect an agent", t.done[0]
    ? `<div class="meta">An agent of yours has used your memory.</div>`
    : `<div class="meta">Add one below, then ask it anything once, so the server sees it.</div><a class="btn small" href="#h-connect">Add an agent</a>`);
  const s2 = t.waiting
    ? step(2, "Approve your rule", `<div class="meta">Your agent proposed a rule. Nothing is active until you approve it.</div><a class="btn small" href="/review">Review and approve your rule</a>`)
    : step(2, "Teach it one rule", t.degraded ? unknown
      : t.done[1]
        ? `<div class="meta">You have an active rule.</div>`
        : `<div class="meta">Say this to your agent, then approve the rule it proposes on the review page.</div>${cap}${cmd("trial-rule", TRIAL_RULE_SAY)}`);
  const ready = t.done[1]; // a second agent is only meaningful once a rule is active
  const s3 = step(3, "Use a second agent", t.degraded ? unknown
    : t.done[2]
      ? `<div class="meta">${t.proven ? "A different sign-in of yours made a call after your rule went live." : "Two sign-ins of yours made a call after your rule went live."}</div>`
      : ready
        ? `<div class="meta">Open a different agent and ask it this. It should list your rule.</div>${cap}${cmd("trial-ask", TRIAL_ASK_SAY)}`
        : `<div class="meta">Available once your rule is active.</div>`, !t.done[2] && !ready ? "muted" : "");
  const names = ["connect an agent", "teach it one rule", "use a second agent"];
  const status = t.next === null
    ? (t.proven
      ? `<div class="notice ok" role="status">A second agent has been active since your rule went live. <span class="meta">The records show a call, not that it read your rule; a new sign-in of the same agent counts too.</span></div>`
      : `<div class="notice plain" role="status">Two sign-ins of yours have been active since your rule went live.</div>`)
    : t.degraded && t.next > 1
      ? `<p class="sub">Some steps could not be checked just now.</p>`
      : `<p class="sub">Next: ${t.waiting ? "approve your rule" : names[t.next - 1]}.</p>`;
  return `<section class="panel trial" aria-labelledby="h-trial"><h2 id="h-trial">See it work</h2>` +
    `<p class="sub" data-trial-count="${t.count}">${t.count} of 3 steps done.${t.count < 3 ? " It takes about three minutes." : ""}</p>${status}` +
    `<ol class="rows">${s1}${s2}${s3}</ol></section>`;
}

const day = (iso: string): string => `<time datetime="${esc(iso)}">${esc(iso.slice(0, 10))}</time>`;
function ago(iso: string, now: number): string {
  const s = Math.floor((now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s) || s < 0) return iso.slice(0, 10);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} d ago`;
  return iso.slice(0, 10);
}
const hidden = (name: string, value: string): string => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const mb = (n: number): string => `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;

function ownerCardPanel(v: DashboardView): string {
  const card = v.ownerCard ?? null;
  const ver = card && card.version > 0
    ? `Active card (v${esc(card.version)}) — loaded at every session_start across all your projects.`
    : "No owner card saved yet. Write who you are and how every agent should work with you.";
  return `<section class="panel owner" aria-labelledby="h-owner"><h2 id="h-owner">Owner card</h2>` +
    `<p class="sub">Your cross-project identity and working defaults (up to 1,600 characters; secrets are refused). Every connected agent receives this at <code>session_start</code>.</p>` +
    `<p class="meta">${ver}</p>` +
    `<form method="post" action="/connect/identity">${hidden("csrf", v.csrf)}` +
    `<label class="sr" for="owner-body">Owner card markdown</label>` +
    `<textarea id="owner-body" name="body" rows="6" maxlength="1600" placeholder="Example: Senior backend engineer (TypeScript, Go). Answer concisely. Prefer root-cause fixes over workarounds; ask before changing public APIs or bumping versions.">${esc(card?.body ?? "")}</textarea>` +
    `<button type="submit" class="btn small">Save owner card</button></form></section>`;
}

function learningCurveSvg(lc: LearningCurveResult): string {
  const grid =
    `<line class="lc-grid" x1="44" y1="18" x2="500" y2="18"/>` +
    `<line class="lc-grid" x1="44" y1="74" x2="500" y2="74"/>` +
    `<line class="lc-grid" x1="44" y1="130" x2="500" y2="130"/>` +
    `<text class="lc-lbl" x="38" y="22" text-anchor="end">100%</text>` +
    `<text class="lc-lbl" x="38" y="78" text-anchor="end">50%</text>` +
    `<text class="lc-lbl" x="38" y="134" text-anchor="end">0%</text>`;
  if (!lc.sufficient || lc.buckets.length === 0) {
    const target = lc.total_surfaced_sessions + lc.sessions_needed;
    return `<svg class="lc-svg" viewBox="0 0 520 164" role="img" aria-labelledby="lc-t lc-d">` +
      `<title id="lc-t">Re-correction learning curve</title>` +
      `<desc id="lc-d">Waiting for at least ${esc(target)} surfaced sessions before plotting confidence buckets.</desc>` +
      grid +
      `<text class="lc-lbl" x="272" y="78" text-anchor="middle">Need ${esc(lc.sessions_needed)} more surfaced ${lc.sessions_needed === 1 ? "session" : "sessions"} (${esc(lc.total_surfaced_sessions)} of ${esc(target)}) before plotting</text>` +
      `</svg>`;
  }
  const k = lc.buckets.length;
  const xOf = (i: number): number => (k === 1 ? 272 : Math.round(68 + (i * 408) / (k - 1)));
  const yOf = (r: number): number => Math.round(130 - Math.max(0, Math.min(1, r)) * 112);
  const whiskers = lc.buckets.map((b, i) => {
    const x = xOf(i), yHi = yOf(b.wilson_high), yLo = yOf(b.wilson_low);
    return `<line class="lc-whisker" x1="${x}" y1="${yHi}" x2="${x}" y2="${yLo}"/>` +
      `<line class="lc-whisker" x1="${x - 4}" y1="${yHi}" x2="${x + 4}" y2="${yHi}"/>` +
      `<line class="lc-whisker" x1="${x - 4}" y1="${yLo}" x2="${x + 4}" y2="${yLo}"/>` +
      `<text class="lc-lbl" x="${x}" y="150" text-anchor="middle">s${esc(b.session_start)}-${esc(b.session_end)}</text>`;
  }).join("");
  const path = k >= 2
    ? `<path class="lc-line" d="${lc.buckets.map((b, i) => `${i === 0 ? "M" : "L"} ${xOf(i)} ${yOf(b.recorrection_rate)}`).join(" ")}"/>`
    : "";
  const dots = lc.buckets.map((b, i) => {
    const pct = Math.round(b.recorrection_rate * 100);
    const lo = Math.round(b.wilson_low * 100), hi = Math.round(b.wilson_high * 100);
    return `<circle class="lc-dot" cx="${xOf(i)}" cy="${yOf(b.recorrection_rate)}" r="4.5"><title>Sessions ${esc(b.session_start)}-${esc(b.session_end)}: ${esc(pct)}% re-corrected (95% CI ${esc(lo)}%-${esc(hi)}%)</title></circle>`;
  }).join("");
  return `<svg class="lc-svg" viewBox="0 0 520 164" role="img" aria-labelledby="lc-t lc-d">` +
    `<title id="lc-t">Re-correction learning curve</title>` +
    `<desc id="lc-d">Re-correction rate across ${esc(lc.total_surfaced_sessions)} surfaced sessions with 95% Wilson confidence intervals.</desc>` +
    grid + whiskers + path + dots + `</svg>`;
}

function ruleHealthPanel(v: DashboardView): string {
  const h: RuleHealthSummary = v.ruleHealth ?? { total_active: 0, holding: 0, failing: 0, undelivered: 0 };
  const lc: LearningCurveResult = v.learningCurve ?? { sufficient: false, total_surfaced_sessions: 0, sessions_needed: 5, bucket_size: 5, buckets: [], converging: null };
  const trend = !lc.sufficient
    ? `${esc(lc.total_surfaced_sessions)} surfaced ${lc.total_surfaced_sessions === 1 ? "session" : "sessions"} recorded so far (${esc(lc.sessions_needed)} more needed to plot 95% confidence buckets).`
    : lc.converging === true
      ? `Converging across ${esc(lc.total_surfaced_sessions)} surfaced sessions: re-correction rate is dropping without teaching fatigue.`
      : lc.converging === false
        ? `${esc(lc.total_surfaced_sessions)} surfaced sessions across ${esc(lc.buckets.length)} buckets: some rules still recur — tighten them into single imperative triggers.`
        : `${esc(lc.total_surfaced_sessions)} surfaced sessions in 1 bucket (${esc(Math.round(lc.buckets[0].recorrection_rate * 100))}% re-corrected).`;
  return `<section class="panel" aria-labelledby="h-curve"><h2 id="h-curve">Rule health &amp; learning curve</h2>` +
    `<p class="sub">Measured from human-verified re-corrections per surfaced session (never assumed from silence).</p>` +
    `<div class="health">` +
    `<div class="hbox ok"><b>${esc(h.holding)}</b><span>Holding (surfaced, 0 recurrences)</span></div>` +
    `<div class="hbox warn"><b>${esc(h.failing)}</b><span>Still recurring (needs sharper trigger)</span></div>` +
    `<div class="hbox dim"><b>${esc(h.undelivered)}</b><span>Not yet surfaced (0 retrievals)</span></div>` +
    `</div>` +
    // R2-L5 (flag-only): flagged rules are counted here only (not also as "Not yet surfaced"); listed on /review.
    (h.flagged && h.flagged > 0
      ? `<p class="small"><b>${esc(h.flagged)}</b> active ${h.flagged === 1 ? "rule is" : "rules are"} flagged for your review (the agent's own narration, a fragment without a why, or a one-release version decision). ${h.flagged === 1 ? "It is" : "They are"} still delivered to your agents; see the list on the <a href="/review">review page</a>.</p>`
      : "") +
    learningCurveSvg(lc) +
    `<p class="small">${trend}</p></section>`;
}

export function dashboardPage(ctx: SiteCtx, v: DashboardView): string {
  const b = ctx.base;
  const pct = v.quotaBytes > 0 ? Math.min(100, (v.usedBytes / v.quotaBytes) * 100) : 0;
  const width = pct <= 0 ? "w0" : pct <= 5 ? "w5" : pct <= 10 ? "w10" : pct <= 20 ? "w20" : pct <= 40 ? "w40" : pct <= 60 ? "w60" : pct <= 80 ? "w80" : "w100";
  const tabs: Array<[string, string, string]> = [
    ["Claude Code", cmd("c1", claudeCode(b)), `<p class="step-note">Then type <code>/mcp</code> inside Claude Code, pick <strong>agent-recall</strong> and choose <strong>Authenticate</strong>. Sign in with the same GitHub account.</p>`],
    ["Codex", cmd("c2", codex(b)), `<p class="step-note">Codex opens the sign-in page itself. If you closed it, run <code>codex mcp login agent-recall</code>.</p>`],
    ["Cursor", cmd("c3", `{\n  "mcpServers": {\n    "agent-recall": { "url": "${b}/mcp" }\n  }\n}`), `<p class="step-note">Add this to <code>~/.cursor/mcp.json</code>, then sign in when Cursor prompts you.</p>`],
    ["claude.ai", cmd("c4", `${b}/mcp`), `<p class="step-note">Settings, Connectors, <strong>Add custom connector</strong>, paste this URL (on plans where custom connectors are available).</p>`],
    ["Other clients", cmd("c5", `${b}/mcp`), `<p class="step-note">Any MCP client that supports Streamable HTTP with OAuth: give it this URL and nothing else. It finds the sign-in from the server&rsquo;s response.</p>`],
  ];
  return layout("Your AgentRecall: connect an agent",
    `<div class="who"><div><h1>Your AgentRecall</h1><p>Signed in with ${esc(v.account)}</p></div>` +
    `<form method="post" action="/connect/logout">${hidden("csrf", v.csrf)}<button type="submit" class="btn alt small">Sign out</button></form></div>` +
    (v.notice ? `<div class="notice ${v.notice.kind}" role="status">${esc(v.notice.text)}</div>` : "") +

    trialCard(v.trial) +
    `<section class="panel" aria-labelledby="h-id"><h2 id="h-id">Your AgentRecall ID</h2>` +
    `<p class="sub">It names your private memory on this server. It was created when you first signed in; no email is collected. You never type it into an agent: signing in connects an agent to it.</p>` +
    `<div class="idrow"><span class="idval" id="uid">${esc(v.uid)}</span><button type="button" class="copy" data-copy="uid">Copy</button></div></section>` +

    `<section class="panel" aria-labelledby="h-connect"><h2 id="h-connect">Connect an agent</h2>` +
    `<p class="sub">Pick your client and paste. Each agent signs in with your GitHub account in the browser, then shares this one memory.</p>` +
    `<div class="tabs">` +
    tabs.map((_, i) => `<input type="radio" name="client" id="t${i + 1}"${i === 0 ? " checked" : ""} aria-label="${esc(tabs[i][0])}">`).join("") +
    `<div class="tablist" aria-hidden="true">${tabs.map((t, i) => `<label for="t${i + 1}">${esc(t[0])}</label>`).join("")}</div>` +
    `<div class="panels">${tabs.map((t, i) => `<div class="p" id="p${i + 1}">${t[1]}${t[2]}</div>`).join("")}</div></div>` +
    `<div class="agentprompt"><h3>Or let your agent do it</h3>` +
    fold("Show the prompt to paste", `<p class="step-note">Paste this into any agent. It runs the right command for itself and asks you to sign in.</p>${cmd("prompt", hostedAgentPrompt(b))}`) + `</div></section>` +

    `<section class="panel" aria-labelledby="h-starter"><h2 id="h-starter">Starter kit: 3 core skills for new users</h2>` +
    `<p class="sub">After connecting your first agent, paste this prompt to seed <strong>design principles</strong> (trade-offs, not hard bans), measurable <strong>project goals</strong> (<code>success_metrics</code>), and an <strong>empirical research</strong> workflow before building.</p>` +
    cmd("s1", starterSkillsPrompt(b)) +
    fold("ChatGPT / Custom GPT &amp; Codex instructions", `<p class="step-note">Copy into ChatGPT Custom Instructions, a Custom GPT&rsquo;s Instructions field, or a Codex repo&rsquo;s <code>AGENTS.md</code>.</p>${cmd("s2", gptCodexInstructions(b))}`) +
    `<p class="step-note">Full guides on GitHub: <a href="${REPO_URL}/blob/main/docs/starter-kit.md" rel="noopener">starter-kit.md</a> &middot; <a href="${REPO_URL}/blob/main/docs/chatgpt-codex-setup.md" rel="noopener">chatgpt-codex-setup.md</a></p></section>` +

    `<section class="panel" aria-labelledby="h-agents"><h2 id="h-agents">Your agents</h2>` +
    `<p class="sub">${esc(v.agents.length)} ${v.agents.length === 1 ? "agent shares" : "agents share"} this memory. Every agent that signed in or holds a token is listed, with its last activity. Names are what each app calls itself; AgentRecall cannot verify them. Disconnect ends an OAuth sign-in at once; to revoke a token, ask the server operator.</p>` +
    (v.agents.length === 0
      ? `<p class="empty">No agent is connected yet. Add one above; it appears here after you sign in from it.</p>`
      : `<ul class="rows">${v.agents.map((a) =>
        `<li><div><div class="name">${esc(a.name)} <span class="meta">(self-reported name)</span></div>` +
        `<div class="meta">${esc(a.signIn)}. Connected ${day(a.connectedAt)}. ${a.lastSeen ? `Last active <time datetime="${esc(a.lastSeen)}">${esc(ago(a.lastSeen, v.now))}</time>${a.lastTool ? `, last tool ${esc(a.lastTool)}` : ""}` : "No activity yet"}</div></div>` +
        (a.grantId
          ? `<form method="post" action="/connect/disconnect">${hidden("grant", a.grantId)}${hidden("csrf", v.csrf)}<button type="submit" class="btn danger small" aria-label="Disconnect ${esc(a.name)}">Disconnect</button></form>`
          : "") + `</li>`).join("")}</ul>`) +
    `</section>` +

    `<div class="pair"><section class="panel" aria-labelledby="h-store"><h2 id="h-store">Your memory</h2>` +
    `<p class="sub">Storage used${v.quotaBytes > 0 ? ` of ${esc(mb(v.quotaBytes))}` : ""}.</p>` +
    `<div class="bar" role="img" aria-label="${esc(mb(v.usedBytes))} used"><b class="${width}${pct >= 100 ? " full" : ""}"></b></div>` +
    `<p>${esc(mb(v.usedBytes))} used${v.quotaBytes > 0 && pct >= 100 ? ". Full: reading still works, new memories are refused." : ""}</p>` +
    `<form method="post" action="/connect/download">${hidden("csrf", v.csrf)}<button type="submit" class="btn alt small">Download my memory (.tar)</button></form>` +
    `<p class="small">All your files as plain markdown and JSON, yours to keep.</p></section>` +
    `<section class="panel" aria-labelledby="h-rev"><h2 id="h-rev">Corrections</h2>` +
    `<p class="sub">Your agents can only propose an always-follow rule. Nothing becomes active until you approve it.</p>` +
    `<p>${v.pending === 0 ? "Nothing is waiting for your review." : `<strong>${esc(v.pending)}</strong> ${v.pending === 1 ? "correction is" : "corrections are"} waiting for your review.`}</p>` +
    `<a class="btn${v.pending > 0 ? "" : " alt"} small" href="/review">Review corrections</a></section></div>` +

    ownerCardPanel(v) +
    ruleHealthPanel(v) +

    `<section class="panel imp" aria-labelledby="h-imp"><h2 id="h-imp">Import memory</h2>` +
    `<p class="sub">Already have a memory on your own computer? Bring it here so every agent shares it. Pack it with one command, then upload the file.</p>` +
    `<div class="notice err" role="note"><strong>Only import an archive you made yourself.</strong> Its rules become active for all your agents.</div>` +
    `<h3>1. Pack your local memory</h3>` +
    `<p class="step-note">Only memory files are packed (never config, keys, logs or telemetry). The store is <code>$AGENT_RECALL_ROOT</code>, else <code>~/.agent-recall</code>. Writes <code>${esc(PACK_NAME)}</code> in your home folder.</p>` +
    fold("PowerShell (Windows)", cmd("i1", PACK_POWERSHELL)) +
    fold("bash / zsh (macOS, Linux)", cmd("i2", PACK_BASH)) +
    fold("Or let your agent pack it", `<p class="step-note">It cannot upload for you; it tells you where the file is.</p>${cmd("i3", importAgentPrompt(b))}`) +
    `<h3>2. Upload it</h3>` +
    `<form method="post" action="/connect/import" enctype="multipart/form-data">${hidden("csrf", v.csrf)}` +
    `<label class="opt"><input type="radio" name="mode" value="add" checked> <strong>Add</strong>: keep everything already here; only files that do not exist yet are added, nothing is overwritten.</label>` +
    `<label class="opt"><input type="radio" name="mode" value="replace"> <strong>Replace</strong>: the archive takes the place of your memory. What is here now is kept for 7 days, then deleted.</label>` +
    `<label class="opt" for="confirm">To use Replace, type <code>REPLACE</code>:</label><input type="text" id="confirm" name="confirm" autocomplete="off" maxlength="16">` +
    `${hidden("rules_seen", "1")}<label class="opt"><input type="checkbox" name="rules" value="1"> Also import always-follow rules (corrections). <span class="small">Off by default: rules in an archive become active for all your agents at once.</span></label>` +
    `<label class="opt" for="archive">Memory archive (.tar)</label><input type="file" id="archive" name="archive" accept=".tar,application/x-tar" required>` +
    `<button type="submit" class="btn small">Import memory</button></form>` +
    `<p class="small">Limits: ${esc(mb(DEFAULT_IMPORT_LIMITS.maxFileBytes))} per file, ${esc(DEFAULT_IMPORT_LIMITS.maxEntries)} entries, and it must fit your storage. Your connected agents are not touched.</p></section>`,
    ctx, "connect");
}

export function importResultPage(ctx: SiteCtx, r: ImportReport): string {
  const x = r.refused;
  const refused = x.path + x.type + x.size + x.special + x.duplicate + x.secret;
  const li = (n: number, t: string): string => (n > 0 ? `<li>${esc(n)} ${t}</li>` : "");
  return layout("Memory imported: AgentRecall",
    `<section class="msg"><h1>Memory imported</h1>` +
    (r.mode === "add" && r.imported === 0 && r.skippedExisting > 0 && refused === 0 && r.rulesSkipped === 0
      ? `<div class="notice ok" role="status">Everything in this archive is already in your memory, so nothing was changed.</div>`
      : `<div class="notice ok" role="status">${esc(r.imported)} ${r.imported === 1 ? "file was" : "files were"} ${r.mode === "replace" ? "imported. Your previous memory is kept for 7 days, then deleted." : "added."}</div>`) +
    `<ul><li><strong>${esc(r.imported)}</strong> imported (${esc(mb(r.bytes))})${r.projects.length ? ` into ${r.projects.length} ${r.projects.length === 1 ? "project" : "projects"}: ${esc(r.projects.slice(0, 20).join(", "))}${r.projects.length > 20 ? ", …" : ""}` : ""}</li>` +
    li(r.skippedExisting, "left as they were (the file already existed here; nothing was overwritten)") +
    li(r.redacted, "imported with secrets replaced by [REDACTED] placeholders") +
    li(refused, `left out: ${[x.type && `${x.type} not part of a memory (config, telemetry, raw transcripts, other file types)`, x.path && `${x.path} with an unsafe path`, x.size && `${x.size} too large`, x.special && `${x.special} links or special files`, x.duplicate && `${x.duplicate} duplicates or name clashes`, x.secret && `${x.secret} held a secret in a rule file, have a secret-like name, or could not be checked for secrets`].filter(Boolean).map(String).map(esc).join("; ")}`) +
    `<li><strong>${esc(r.alwaysFollow)}</strong> always-follow ${r.alwaysFollow === 1 ? "correction is" : "corrections are"} now active for your agents.</li>${r.rulesSkipped > 0 ? `<li><strong>${esc(r.rulesSkipped)}</strong> always-follow ${r.rulesSkipped === 1 ? "rule was" : "rules were"} not imported. Import again with the box ticked to include them.</li>` : ""}</ul>` +
    (r.renamed.length ? `<p class="small">${esc(r.renamed.length)} project ${r.renamed.length === 1 ? "name was" : "names were"} renamed to fit the project-name rules (lowercase letters, digits, - and _, at most 64 characters): ${r.renamed.slice(0, 20).map((m) => `<code>${esc(m.from)}</code> → <code>${esc(m.to)}</code>${m.merged ? " (merged with a project of that name)" : ""}`).join(", ")}${r.renamed.length > 20 ? ", …" : ""}</p>` : "") +
    (r.aliasesDropped?.length ? `<p class="small">${esc(r.aliasesDropped.length)} project ${r.aliasesDropped.length === 1 ? "alias was" : "aliases were"} not imported (an imported alias may only name a project that is not in your memory, and point at one that is): ${r.aliasesDropped.slice(0, 10).map((m) => `<code>${esc(m.from)}</code> → <code>${esc(m.to)}</code>`).join(", ")}</p>` : "") +
    (r.samples.length ? `<p class="small">Left out, for example: ${r.samples.map((p) => `<code>${esc(p)}</code>`).join(", ")}</p>` : "") +
    `<p><a class="btn" href="/connect">Back to your dashboard</a></p></section>`, ctx, "none");
}

export function localPage(ctx: SiteCtx): string {
  return layout("Run AgentRecall locally",
    `<section class="block"><h1>Run it locally</h1>` +
    `<p class="lede">Fully offline. Your memory is plain markdown in <code>~/.agent-recall/</code>. By default nothing leaves your machine.</p></section>` +
    `<section class="panel" aria-labelledby="h-ai"><h2 id="h-ai">Let your agent install it</h2>` +
    `<p class="sub">Paste this into Claude Code, Codex or Cursor. The agent installs the server, the skill and (if you say yes) the hooks.</p>` +
    cmd("lprompt", localAgentPrompt()) + `</section>` +
    `<section class="panel" aria-labelledby="h-man"><h2 id="h-man">Or do it yourself</h2>` +
    `<h3>Claude Code</h3>${cmd("l1", "claude mcp add --scope user agent-recall -- npx -y agent-recall-mcp")}` +
    `<h3>Codex</h3>${cmd("l2", "codex mcp add agent-recall -- npx -y agent-recall-mcp")}` +
    `<h3>Cursor, Windsurf</h3>${cmd("l3", `{ "mcpServers": { "agent-recall": { "command": "npx", "args": ["-y", "agent-recall-mcp"] } } }`)}` +
    `<h3>Claude Code skill</h3>${cmd("l4", `mkdir -p ~/.claude/skills/agent-recall\ncurl -o ~/.claude/skills/agent-recall/SKILL.md ${GITHUB_SKILL}`)}` +
    `<p class="step-note">Optional hooks make Claude Code run the memory loop for you: install <code>npm i -g agent-recall-cli</code> and add the hooks listed in the <a href="${esc(HOOKS_URL)}" rel="noopener">README</a>.</p></section>` +
    `<section class="panel" aria-labelledby="h-what"><h2 id="h-what">What &ldquo;local&rdquo; means</h2>` +
    `<ul><li>Works with no network. Memory lives in <code>~/.agent-recall/</code> as markdown you can read, edit and back up.</li>` +
    `<li>Nothing is sent anywhere by default. The Supabase mirror, Telegram reports and cloud embeddings are all opt-in.</li>` +
    `<li>Want one memory across devices instead? <a href="/connect">Connect an agent</a> to the hosted server.</li></ul></section>`,
    ctx, "local", "Install AgentRecall locally: one npx command, plain markdown memory on your own machine, fully offline.");
}
