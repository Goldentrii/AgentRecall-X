/**
 * loose-save.ts — reads what agents actually send to session_end.
 *
 * Many agents never see the tool's input format and guess it: lessons as plain text, project state as one sentence.
 * A schema refusal drops the whole save, so these shapes are converted before validation. The advertised JSON schema
 * stays the documented one. Core's completeness gate still decides which lessons are stored.
 */
import { extractKeywords, scrubForCloud, validateInsightCompleteness } from "agent-recall-core";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const TITLE_MAX = 200;
const KEYWORDS = 5;
/** Keywords come from the start of a lesson: extraction is quadratic on hostile text. */
const KEYWORD_TEXT_MAX = 2000;
const SEVERITIES = ["critical", "important", "minor"];

/** JSON text that holds an object or a list, parsed; anything else unchanged. */
function parsed(v: unknown): unknown {
  if (typeof v !== "string" || !/^\s*[[{]/.test(v)) return v;
  try { return JSON.parse(v); } catch { return v; }
}

/** The text itself if short, else its first sentence, else a cut at a word. */
function titleOf(body: string): string {
  if (body.length <= TITLE_MAX) return body;
  const sentence = /^[\s\S]{20,200}?[.!?](?=\s)|^[\s\S]{10,200}?[。！？]/.exec(body)?.[0];
  return sentence ?? `${body.slice(0, TITLE_MAX - 1).replace(/\s+\S*$/, "")}…`;
}

/** Keywords given as text are split; missing or unusable ones are taken from the lesson, scrubbed first. */
function keywordsOf(given: unknown, title: string, body: string): string[] {
  const usable = (k: string[]) => k.length > 0 && !validateInsightCompleteness({ title, evidence: body, applies_when: k }).failures.some((f) => f.field === "applies_when");
  const split = text(given).split(/[,;|\n，；、]+/).map((k) => k.trim()).filter(Boolean);
  if (usable(split)) return split;
  const own = extractKeywords(scrubForCloud(body).slice(0, KEYWORD_TEXT_MAX), KEYWORDS);
  return own.length > 0 ? own : [scrubForCloud(title).slice(0, 40)]; // no Latin words, e.g. Chinese
}

/** One lesson: well-formed ones pass through untouched. */
function looseLesson(v: unknown): unknown {
  if (typeof v === "string") v = { insight: v };
  if (!isObj(v)) return v;
  const given = text(v.title);
  const body = ["insight", "lesson", "text", "description", "detail"].map((k) => text((v as Obj)[k])).find(Boolean) ?? "";
  const whole = body || given;
  if (!whole) return v;
  // "Proxy buffering" + the lesson itself: too short to stand alone as a title.
  const title = given.length >= 20 || !body ? given : titleOf(given ? `${given}: ${body}` : body);
  return {
    ...v,
    title: given && !body ? v.title : title,
    evidence: text(v.evidence) || body || (v.evidence === undefined ? whole : v.evidence),
    applies_when: Array.isArray(v.applies_when) ? v.applies_when : keywordsOf(v.applies_when, title, `${title} ${text(v.evidence) || body}`),
    severity: SEVERITIES.includes(v.severity as string) ? v.severity : "important",
  };
}

export function looseInsights(v: unknown): unknown {
  v = parsed(v);
  if (typeof v === "string" || isObj(v)) v = [v];
  return Array.isArray(v) ? v.map(looseLesson) : v;
}

const STATE_TEXT = ["goal", "next"];
const STATE_LISTS = ["success_metrics", "open_decisions", "blockers", "pointers"];
/** Key under which a plain-text state travels to the handler. */
const PROSE = "text";
/** Any value as one line of text; "" when it holds none (null, [], {}, blank entries). */
const flat = (v: unknown): string => {
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v)) return v.map(flat).filter(Boolean).join("; ");
  return v === null || v === undefined || (isObj(v) && Object.keys(v).length === 0) ? "" : JSON.stringify(v);
};

export function looseState(v: unknown): unknown {
  v = parsed(v);
  if (typeof v === "string") return v.trim() ? { [PROSE]: v } : undefined;
  if (!isObj(v)) return v;
  const out: Array<[string, unknown]> = [];
  for (const [k, x] of Object.entries(v)) {
    if (x === null) continue;
    if (STATE_LISTS.includes(k)) {
      const items = (Array.isArray(x) ? x : [x]).map(flat).filter(Boolean);
      // Only [] clears a stored list; blank or null entries do not.
      if (items.length > 0 || (Array.isArray(x) && x.length === 0)) out.push([k, items]);
    } else if (!STATE_TEXT.includes(k)) out.push([k, x]);
    // Text may blank goal or next, as always; a list or object without text says nothing about them.
    else if (typeof x === "string" || flat(x)) out.push([k, flat(x)]);
  }
  return Object.fromEntries(out);
}

/**
 * Splits a state into the card's fields and the text the card has no field for, which goes to the journal.
 * A plain-text state also becomes the card's Next, unless the save has a trajectory for that.
 */
export function splitState(state: Obj | undefined, trajectory?: string): { state: Obj | undefined; notes: string | undefined } {
  if (!state) return { state, notes: undefined };
  const onCard = ([k]: [string, unknown]) => STATE_TEXT.includes(k) || STATE_LISTS.includes(k);
  const known = Object.entries(state).filter(onCard), rest = Object.entries(state).filter((e) => !onCard(e) && flat(e[1]));
  const prose = known.length === 0 && rest.length === 1 && rest[0][0] === PROSE ? flat(rest[0][1]) : "";
  const notes = prose || rest.map(([k, v]) => `${k}: ${flat(v)}`).join("; ");
  return { state: prose && !trajectory ? { next: prose } : Object.fromEntries(known), notes: notes || undefined };
}
