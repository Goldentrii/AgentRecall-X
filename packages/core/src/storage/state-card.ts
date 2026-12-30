/** Cards v1 (G4) — projects/<slug>/state-card.md, REWRITTEN at session_end with carry-forward. Values single-line (no forged "## "), scrubbed, capped per field and per file; age_days computed at read time. */
import * as fs from "node:fs";
import * as path from "node:path";
import { projectSubPath } from "./paths.js";
import { writeTextAtomicPrivate } from "./fs-utils.js";
import { scrubForCloud } from "./content-guard.js";
import { parseFrontmatter } from "./frontmatter.js";

export const STATE_CARD_FILE_CAP = 2400;
/** A state card this many whole days old (or older) is stale: formatStateSection and the session_start Portfolio both flag it. */
export const STATE_CARD_STALE_DAYS = 7;
const CAP = { goal: 300, next: 300, success_metrics: 6, open_decisions: 5, blockers: 5, pointers: 8, item: 160, pointer: 200, summary: 200 } as const;
export interface StateCardInput { goal?: string; success_metrics?: string[]; open_decisions?: string[]; blockers?: string[]; next?: string; pointers?: string[] }
export interface StateCardBody { updated: string; session: string; goal: string; success_metrics?: string[]; open_decisions: string[]; blockers: string[]; next: string; pointers: string[]; last_session: string }
export interface StateCard extends StateCardBody { age_days: number }
export interface MergeStateCardArgs { previous: StateCardBody | null; state?: StateCardInput; trajectory?: string; summary?: string; session: string; now?: Date }
type List = "success_metrics" | "open_decisions" | "blockers" | "pointers";
const LISTS: string[] = ["success_metrics", "open_decisions", "blockers", "pointers"];
const SECTIONS: Array<[string, keyof StateCardBody]> = [["Goal", "goal"], ["Success metrics", "success_metrics"], ["Open decisions", "open_decisions"], ["Blockers", "blockers"], ["Next", "next"], ["Pointers", "pointers"], ["Last session", "last_session"]];
/** One line, and never starting with a section marker ("## x" as a value would be read back as a heading and the value lost). */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().replace(/^(?:## )+/, "");
/** s.slice(0, n) that never ends on half a surrogate pair (a lone surrogate is written as U+FFFD). */
const cutAt = (s: string, n: number) => { const hi = n > 0 && s.charCodeAt(n - 1) >= 0xd800 && s.charCodeAt(n - 1) <= 0xdbff; return s.slice(0, hi ? n - 1 : n); };
const warn = (slug: string, msg: string) => { try { process.stderr.write(`[AgentRecall] ${slug}/state-card.md: ${msg}\n`); } catch { /* never throw */ } };
export const stateCardPath = (slug: string): string => projectSubPath(slug, "state-card.md");

export function serializeStateCard(c: StateCardBody): string {
  const out = ["---", "kind: state-card", `updated: ${c.updated}`, `session: ${c.session}`, "---"];
  for (const [h, k] of SECTIONS) {
    const v = c[k] ?? [];
    if (v.length) out.push(`## ${h}`, ...(Array.isArray(v) ? v.map((x) => `- ${x}`) : [v]));
  }
  return out.join("\n") + "\n";
}

/** Normalize + cap each field, then pop list tails (longest first; stable ties pointers → open_decisions → blockers) until the file fits. Idempotent. */
export function capStateCard(c: StateCardBody): { card: StateCardBody; truncated: string[] } {
  const cut = new Set<string>();
  const clip = (name: string, s: string, cap: number) => {
    const t = oneLine(scrubForCloud(s));
    if (t.length <= cap) return t;
    if (name) cut.add(name);
    return cutAt(t, cap - 1) + "…";
  };
  const list = (name: List) => {
    const all = (c[name] ?? []).map(oneLine).filter((x) => x && x !== "(none)");
    if (all.length > CAP[name]) cut.add(name);
    return all.slice(0, CAP[name]).map((x) => clip(name, x, name === "pointers" ? CAP.pointer : CAP.item));
  };
  const card: StateCardBody = {
    updated: c.updated, session: c.session.replace(/\s+/g, "").slice(0, 200),
    goal: clip("goal", c.goal, CAP.goal), next: clip("next", c.next, CAP.next),
    success_metrics: list("success_metrics"),
    open_decisions: list("open_decisions"), blockers: list("blockers"), pointers: list("pointers"),
    last_session: clip("", c.last_session, 13 + CAP.summary),
  };
  while (serializeStateCard(card).length > STATE_CARD_FILE_CAP) {
    const volatile = (["pointers", "open_decisions", "blockers"] as const).filter((f) => card[f].length).sort((a, b) => card[b].length - card[a].length)[0];
    const v = volatile ?? ((card.success_metrics?.length ?? 0) > 0 ? "success_metrics" : undefined);
    if (!v) break;
    card[v] = (card[v] ?? []).slice(0, -1);
    cut.add(v);
  }
  return { card, truncated: [...cut] };
}

export function mergeStateCard(a: MergeStateCardArgs): { card: StateCardBody; truncated: string[] } | null {
  // Scrub BEFORE the 200-char cut below: a token straddling the cut would otherwise be stored as a prefix fragment no pattern recognises.
  const p = a.previous, s: StateCardInput = a.state ?? {}, summary = oneLine(scrubForCloud(a.summary ?? "")), now = a.now ?? new Date();
  if (!p && !a.state && !a.trajectory && !summary) return null;
  return capStateCard({
    updated: now.toISOString(), session: a.session,
    goal: s.goal ?? p?.goal ?? "", next: s.next ?? (a.trajectory || p?.next || ""),
    success_metrics: s.success_metrics ?? p?.success_metrics ?? [],
    open_decisions: s.open_decisions ?? p?.open_decisions ?? [], blockers: s.blockers ?? p?.blockers ?? [], pointers: s.pointers ?? p?.pointers ?? [],
    last_session: summary ? `${now.toLocaleDateString("sv")} — ${cutAt(summary, CAP.summary)}` : p?.last_session ?? "",
  });
}

export function parseStateCard(text: string, now: Date = new Date()): StateCard | null {
  const fm = parseFrontmatter(text);
  const ms = Date.parse(fm?.fields.get("updated") ?? "");
  if (!fm || fm.fields.get("kind") !== "state-card" || Number.isNaN(ms)) return null;
  const v = new Map<string, string[]>();
  let cur: string | undefined;
  for (const line of fm.body.split("\n")) {
    const h = /^## (.+?)\s*$/.exec(line);
    if (h) cur = SECTIONS.find(([name]) => name === h[1])?.[1];
    else if (cur && line.trim() && (!LISTS.includes(cur) || line.startsWith("- "))) v.set(cur, [...(v.get(cur) ?? []), LISTS.includes(cur) ? line.slice(2) : line.trim()]);
  }
  const join = (k: string) => (v.get(k) ?? []).join(" ");
  const { card } = capStateCard({ updated: fm.fields.get("updated") ?? "", session: fm.fields.get("session") ?? "", goal: join("goal"), next: join("next"), last_session: join("last_session"), success_metrics: v.get("success_metrics") ?? [], open_decisions: v.get("open_decisions") ?? [], blockers: v.get("blockers") ?? [], pointers: v.get("pointers") ?? [] });
  return { ...card, age_days: Math.max(0, Math.floor((now.getTime() - ms) / 86_400_000)) };
}

export function readStateCard(slug: string, now: Date = new Date()): StateCard | null {
  try {
    if (!fs.existsSync(stateCardPath(slug))) return null;
    const raw = fs.readFileSync(stateCardPath(slug), "utf-8");
    if (raw.includes("\u0000")) { warn(slug, "binary content — skipped"); return null; }
    const card = parseStateCard(raw, now);
    if (!card) warn(slug, raw.trim() ? "malformed frontmatter — skipped" : "empty file — skipped");
    return card;
  } catch (err) { warn(slug, `unreadable (${String(err)}) — skipped`); return null; }
}

/**
 * An existing regular file that readStateCard could not parse is renamed aside, never silently overwritten (one stderr line).
 * Returns the backup path, or null when nothing was moved. Re-parses right before the rename: a concurrent first session_end may
 * have written a valid card since the caller's read returned null, and that card must stay. Never throws — a failed rename is
 * one stderr line and the file is left in place.
 */
export function backupUnreadableStateCard(slug: string, now: Date = new Date()): string | null {
  const p = stateCardPath(slug);
  try {
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return null;
    const raw = fs.readFileSync(p, "utf-8");
    if (!raw.includes("\u0000") && parseStateCard(raw, now)) return null;
    const bak = `${p}.bak-${now.toISOString().replace(/[:.]/g, "-")}`;
    fs.renameSync(p, bak);
    warn(slug, `unreadable card moved to ${path.basename(bak)} before rewrite`);
    return bak;
  } catch (err) {
    warn(slug, `unreadable card could not be moved aside (${String(err)}) — left in place`);
    return null;
  }
}

export function writeStateCard(slug: string, card: StateCardBody): { path: string; chars: number; truncated: string[] } {
  const { card: capped, truncated } = capStateCard(card);
  const text = serializeStateCard(capped);
  writeTextAtomicPrivate(stateCardPath(slug), text);
  return { path: stateCardPath(slug), chars: text.length, truncated };
}

/** False when every field is empty (a frontmatter-only file): such a card is not project memory and renders nothing. */
export const stateCardHasContent = (c: StateCardBody): boolean =>
  Boolean(c.goal || c.next || c.last_session || (c.success_metrics?.length ?? 0) || c.open_decisions.length || c.blockers.length || c.pointers.length);

/** Shared renderer: non-empty fields in the order Goal, Success metrics, Blockers, Next, Open decisions, Pointers, Last session; [] for a card without content. */
export function formatStateSection(c: StateCard): string[] {
  if (!stateCardHasContent(c)) return [];
  const d = c.updated.slice(0, 10);
  const out = [c.age_days >= STATE_CARD_STALE_DAYS ? `State (updated ${d}, stale: ${c.age_days} d)` : `State (updated ${d})`];
  const list = (label: string, v: string[] | undefined) => { if (v && v.length) out.push(`${label}:`, ...v.map((x) => `  - ${x}`)); };
  if (c.goal) out.push(`Goal: ${c.goal}`);
  list("Success metrics", c.success_metrics);
  list("Blockers", c.blockers);
  if (c.next) out.push(`Next: ${c.next}`);
  list("Open decisions", c.open_decisions);
  list("Pointers", c.pointers);
  if (c.last_session) out.push(`Last session: ${c.last_session}`);
  return out;
}
