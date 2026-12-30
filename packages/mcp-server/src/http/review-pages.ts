/**
 * review-pages.ts — HTML for the owner's review page (/review). Plain strings, no
 * template engine, no scripts. EVERY interpolated value goes through esc(): proposal
 * text is agent-written, so it is untrusted however it was cleaned on the way in.
 * Headers come from oauth-pages.pageHeaders (strict CSP, no framing, no-store).
 */
import { esc, shell } from "./oauth-pages.js";

/**
 * Where approving a proposal activates it. "project": that project only. "user": the
 * user scope, a rule every agent of this memory follows in every project.
 */
export type ReviewScope = "user" | "project";

export interface ReviewItem {
  id: string;
  /** Absent is read as "project" (the only kind before v3.6). */
  scope?: ReviewScope;
  /** The project slug; empty for a user-scope item (it belongs to no single project). */
  project: string;
  severity: string;
  seenCount: number;
  firstSeen: string;
  lastSeen: string;
  rule: string;
  why: string;
  appliesWhen: string[];
  /** Optional rule subtype: "principle" renders a Design Principle badge. */
  ruleKind?: "correction" | "principle";
  /** Optional decision trade-off rendered verbatim so the owner approves exactly what activates. */
  tradeoff?: string;
}

/** v3.6 Wave 4 — a PROPOSED habit awaiting the owner (user/habits.json). */
export interface HabitReviewItem {
  id: string;
  /** The one imperative sentence approving activates, verbatim. */
  do: string;
  /** Distinct (day, project) observations behind it. */
  observedDays: number;
  /** How many real records it cites. */
  cites: number;
  sources: string[];
  created: string;
}

/** R2-L5 (flag-only) — an ACTIVE rule flagged for the owner's review; still delivered to agents unchanged. */
export interface FlaggedRuleItem {
  id: string;
  scope: ReviewScope;
  /** The project slug; empty for a user-scope rule. */
  project: string;
  severity: string;
  rule: string;
  /** RULE_QUALITY_FLAGS class: agent_speech | fragment | version_pinned. */
  kind: string;
  /** What to do about it (the class's rewrite hint). */
  hint: string;
  /** recurrence_count: how often the mistake it targets recurred after the rule was shown. */
  recurrenceCount: number;
}

export interface ReviewListView {
  /** Who signed in, e.g. "GitHub account 101". */
  account: string;
  /** The memory (tenant) the account maps to. */
  uid: string;
  csrf: string;
  /** A key of NOTICES (the session's one-shot outcome of the last post); anything else is ignored, never echoed. */
  notice?: string;
  items: ReviewItem[];
  /** Captures that cannot be approved as they stand (not the structured form). */
  incomplete: number;
  /** Ready proposals not shown because of the display cap. */
  hidden: number;
  /** v3.6 Wave 4 — proposed habits; absent or [] renders no Habits block. */
  habits?: HabitReviewItem[];
  /** R2-L5 — active rules flagged for review; absent or [] renders no section. Read-only (no forms). */
  flagged?: FlaggedRuleItem[];
}

export interface ReviewSignInView {
  providers: Array<{ name: string; label: string }>;
  error?: string;
  privacyUrl?: string;
}

/** The exact badge a user-scope proposal carries. */
export const GLOBAL_BADGE = "[GLOBAL · ALL PROJECTS]";
const GLOBAL_SENTENCE = "Approving this makes every one of your agents follow it in every project of this memory, not only the project it was proposed in.";

const NOTICES: Record<string, string> = {
  approved: "Approved. It is active from the next session_start.",
  approved_user: "Approved. It is active in all projects of this memory from the next session_start.",
  merged: "Approved. An active correction with the same rule already existed, so this one was merged into it and the existing wording is kept.",
  rejected: "Rejected. It will not become active.",
  gone: "That proposal is no longer waiting, or its text changed after it was shown. Nothing was activated.",
  failed: "That proposal could not be approved. Nothing was activated; if it is still waiting it is listed below.",
  unavailable: "Your proposals could not be read just now. Nothing was changed; please try again.",
  habit_activated: "Habit approved. Your agents see it in every project from the next session_start.",
  habit_retired: "Habit rejected. It will not become active and will not be proposed again.",
};

/** The exact badge a proposed habit carries. */
export const HABIT_BADGE = "[HABIT · ALL PROJECTS]";
const HABIT_SENTENCE = "Approving this shows it to every one of your agents at session_start, in every project of this memory.";
const SOURCE_LABELS: Record<string, string> = {
  correction_cluster: "same rule approved in several projects",
  state_pattern: "same blocker on several projects' state cards",
  review_decision: "you rejected the same proposal repeatedly",
  agent_proposal: "proposed by an agent",
};

function habitItem(h: HabitReviewItem, csrf: string): string {
  const fields = hidden("id", h.id) + hidden("csrf", csrf);
  const why = h.sources.map((s) => SOURCE_LABELS[s] ?? s).join("; ");
  return `<section class="p global habit" data-kind="habit">` +
    `<p class="badge" data-scope="habit">${esc(HABIT_BADGE)}</p><p class="warn">${esc(HABIT_SENTENCE)}</p>` +
    `<p class="meta">observed on ${esc(h.observedDays)} distinct day/project pair${h.observedDays === 1 ? "" : "s"} · cites ${esc(h.cites)} records · proposed ${esc(h.created)}</p>` +
    `<p class="rule">${esc(h.do)}</p>` +
    (why ? `<p class="why"><strong>Why proposed:</strong> ${esc(why)}</p>` : "") +
    `<p class="id">${esc(h.id)}</p>` +
    `<div class="acts">` +
    `<form method="post" action="/review/habit/approve">${fields}<button type="submit">Approve habit</button></form>` +
    `<form method="post" action="/review/habit/reject">${fields}<button type="submit" class="reject">Reject habit</button></form>` +
    `</div></section>`;
}

function habitsBlock(habits: HabitReviewItem[] | undefined, csrf: string): string {
  if (!habits || habits.length === 0) return "";
  const n = habits.length;
  return `<h2>Proposed habits</h2>` +
    `<p>${n} habit${n === 1 ? " was" : "s were"} found by counting what repeats across your projects (no AI judgment). ` +
    `None is active until you approve it.</p>` +
    habits.map((h) => habitItem(h, csrf)).join("");
}

const FLAG_LABELS: Record<string, string> = {
  agent_speech: "reads like the agent's own narration",
  fragment: "a fragment without a why",
  version_pinned: "a decision about one release",
};

function flaggedBlock(flagged: FlaggedRuleItem[] | undefined): string {
  if (!flagged || flagged.length === 0) return "";
  const n = flagged.length;
  return `<h2>Rules flagged for review</h2>` +
    `<p>${n} active rule${n === 1 ? " looks" : "s look"} like ${n === 1 ? "it is" : "they are"} not a lasting rule. ` +
    `${n === 1 ? "It is" : "They are"} still delivered to your agents exactly as before; nothing was changed or deleted. ` +
    `Rewrite, re-approve or retract ${n === 1 ? "it" : "them"} with your agent or the operator CLI.</p>` +
    flagged.map((f) => {
      const where = f.scope === "user" ? `scope <strong>all projects</strong>` : `project <strong>${esc(f.project)}</strong>`;
      return `<section class="p flagged" data-kind="flagged">` +
        `<p class="meta">${where} · ${esc(f.severity)} · flagged: <code>${esc(f.kind)}</code> (${esc(FLAG_LABELS[f.kind] ?? f.kind)}) · recurred ${esc(f.recurrenceCount)}× after being shown</p>` +
        `<p class="rule">${esc(f.rule)}</p>` +
        `<p class="why"><strong>Suggested:</strong> ${esc(f.hint)}</p>` +
        `<p class="id">${esc(f.id)}</p></section>`;
    }).join("");
}

export function noticeKey(v: unknown): string | undefined {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(NOTICES, v) ? v : undefined;
}

const REVIEW_STYLE = `
main{max-width:760px}
.p{background:var(--sunk);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:16px 0}
.p.global{border-color:var(--gold);border-width:2px}
.badge{display:inline-block;background:var(--gold);color:var(--bg);font:700 13px/1.4 var(--mono);letter-spacing:.04em;border-radius:6px;padding:3px 8px;margin:0 0 8px}
.meta{font-size:13px;color:var(--dim);margin:0 0 6px}
.rule{font-size:17px;font-weight:600;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0}
.why{white-space:pre-wrap;overflow-wrap:anywhere}
.when{font-size:14px}.when code{background:var(--bg);border:1px solid var(--line);color:var(--cyan);font:13px var(--mono);border-radius:6px;padding:1px 6px;margin-right:4px;white-space:pre-wrap;overflow-wrap:anywhere}
.id{font:12px var(--mono);color:var(--dim);overflow-wrap:anywhere}
.acts{display:flex;gap:10px}.acts form{flex:1}
.ok{background:var(--ok-bg);border:1px solid var(--ok-line);border-left-width:4px;color:var(--ok-ink);border-radius:10px;padding:10px 14px;font-size:14.5px;margin:14px 0}
.bar{display:flex;justify-content:space-between;align-items:center;gap:12px}.bar form{width:auto}.bar button{margin:0;width:auto;padding:9px 16px;font-size:14px;white-space:nowrap}
@media (max-width:520px){.acts{flex-direction:column;gap:0}}
`;

const hidden = (name: string, value: string): string => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;

export function reviewSignInPage(v: ReviewSignInView): string {
  return shell("Review your AgentRecall corrections",
    `<h1>Review your corrections</h1>` +
    `<p>Your agents can only <strong>propose</strong> an always-follow rule. Nothing becomes active until you approve it here.</p>` +
    `<p class="note">Sign in with the account your hosted memory belongs to. Agent tokens are not accepted on this page, so an agent cannot approve its own proposals.</p>` +
    (v.error ? `<div class="err" role="alert">${esc(v.error)}</div>` : "") +
    `<form method="post" action="/review/start">` +
    v.providers.map((p) => `<button type="submit" name="provider" value="${esc(p.name)}">Continue with ${esc(p.label)}</button>`).join("") +
    `</form>` +
    (v.privacyUrl ? `<p class="note"><a href="${esc(v.privacyUrl)}" rel="noopener noreferrer" target="_blank">Privacy policy</a></p>` : ""),
    REVIEW_STYLE);
}

function item(it: ReviewItem, csrf: string): string {
  const user = it.scope === "user";
  const isPrinciple = it.ruleKind === "principle";
  // A user-scope form names the scope and carries NO project field: the server picks the user scope
  // only from scope=user, never from a project value.
  const fields = hidden("id", it.id) + hidden("scope", user ? "user" : "project") + (user ? "" : hidden("project", it.project)) + hidden("csrf", csrf);
  const where = user ? `scope <strong>all projects</strong>` : `project <strong>${esc(it.project)}</strong>`;
  return `<section class="p${user ? " global" : ""}">` +
    (user
      ? `<p class="badge" data-scope="user">${esc(GLOBAL_BADGE)}</p><p class="warn">${esc(GLOBAL_SENTENCE)}</p>`
      : "") +
    (isPrinciple ? `<p class="badge" data-kind="principle">[Design Principle]</p>` : "") +
    `<p class="meta">${where} · ${esc(it.severity)} · proposed ${esc(it.seenCount)}× · first ${esc(it.firstSeen)} · last ${esc(it.lastSeen)}</p>` +
    `<p class="rule">${esc(it.rule)}</p>` +
    (it.tradeoff ? `<p class="tradeoff"><strong>Trade-off:</strong> ${esc(it.tradeoff)}</p>` : "") +
    `<p class="why"><strong>Why:</strong> ${esc(it.why)}</p>` +
    `<p class="when"><strong>Applies when:</strong> ${it.appliesWhen.map((w) => `<code>${esc(w)}</code>`).join("")}</p>` +
    `<p class="id">${esc(it.id)}</p>` +
    `<div class="acts">` +
    `<form method="post" action="/review/approve">${fields}<button type="submit">Approve</button></form>` +
    `<form method="post" action="/review/reject">${fields}<button type="submit" class="reject">Reject</button></form>` +
    `</div></section>`;
}

export function reviewListPage(v: ReviewListView): string {
  const key = noticeKey(v.notice);
  const n = v.items.length;
  return shell("Review your AgentRecall corrections",
    `<div class="bar"><h1>Review your corrections</h1>` +
    `<form method="post" action="/review/logout">${hidden("csrf", v.csrf)}<button type="submit" class="secondary">Sign out</button></form></div>` +
    `<p class="note">Signed in with ${esc(v.account)} · memory <strong>${esc(v.uid)}</strong></p>` +
    (key ? `<div class="${key === "gone" || key === "failed" || key === "unavailable" ? "err" : "ok"}" role="status" data-notice="${esc(key)}">${esc(NOTICES[key])}</div>` : "") +
    (n === 0
      ? (v.habits && v.habits.length > 0 ? `<p>No corrections are waiting for your review.</p>` : `<p>Nothing is waiting for your review.</p>`)
      : `<p>${n} proposed correction${n === 1 ? " is" : "s are"} waiting, oldest first. An approved correction is loaded by every one of your agents at session_start; ` +
        `a p0 shows up under HARD RULES. Read it in full: what you see is exactly what approving activates.</p>` +
        v.items.map((it) => item(it, v.csrf)).join("")) +
    (v.hidden > 0 ? `<p class="note">${esc(v.hidden)} more waiting. Approve or reject these to see them.</p>` : "") +
    habitsBlock(v.habits, v.csrf) +
    flaggedBlock(v.flagged) +
    (v.incomplete > 0
      ? `<p class="note">${esc(v.incomplete)} other capture${v.incomplete === 1 ? "" : "s"} cannot be approved as ${v.incomplete === 1 ? "it stands" : "they stand"}: ` +
        `ask your agent to re-submit ${v.incomplete === 1 ? "it" : "them"} with a rule (at most 200 characters), a why (at most 600) and applies_when (at most 8 entries of at most 60 characters). They expire after 14 days.</p>`
      : ""),
    REVIEW_STYLE);
}

/** A standalone message (errors, expired sessions) with a way back to the start. */
export function reviewMessagePage(title: string, message: string): string {
  return shell("AgentRecall review",
    `<h1>${esc(title)}</h1><div class="err" role="alert">${esc(message)}</div><p><a href="/review">Back to the review page</a></p>`,
    REVIEW_STYLE);
}
