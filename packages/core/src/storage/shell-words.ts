/**
 * shell-words.ts — argv of ONE simple command (agent-resume SPEC §2.6 修订 #26, effect-key's curl / http / wget /
 * SQL argument parsers). Splitting a line into simple commands is lane A's quote-aware `segments()`; this only
 * tokenizes one segment: quotes removed, backslash escapes applied. Reports `balanced` (every quote closed) and
 * `dynamic` (command substitution outside single quotes); callers that derive an identity from the words fail
 * closed when either is off. Pure string work, no shell.
 */

export interface WordsResult { words: string[]; balanced: boolean; dynamic: boolean; /** per word: it contained quoting or an escape (never a redirection) */ quoted: boolean[] }

export function shellWords(seg: string): WordsResult {
  const words: string[] = [];
  const quotedFlags: boolean[] = [];
  let cur = "";
  let inWord = false;
  let wq = false;
  let quote: "'" | '"' | null = null;
  let dynamic = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote === "'") { wq = true; if (ch === "'") quote = null; else cur += ch; continue; }
    if (quote === '"') {
      wq = true;
      if (ch === '"') { quote = null; continue; }
      if (ch === "\\" && i + 1 < seg.length && /["\\$`]/.test(seg[i + 1])) { cur += seg[i + 1]; i++; continue; }
      if (ch === "`" || (ch === "$" && seg[i + 1] === "(")) dynamic = true;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) { cur += seg[i + 1]; i++; inWord = true; wq = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inWord = true; wq = true; continue; }
    if (/\s/.test(ch)) { if (inWord) { words.push(cur); quotedFlags.push(wq); cur = ""; inWord = false; wq = false; } continue; }
    if (ch === "`" || (ch === "$" && seg[i + 1] === "(")) dynamic = true;
    cur += ch;
    inWord = true;
  }
  if (inWord) { words.push(cur); quotedFlags.push(wq); }
  return { words, balanced: quote === null, dynamic, quoted: quotedFlags };
}

/**
 * The argv without shell redirections (review-2 H2): an UNQUOTED word that is a redirection operator (`2>&1`,
 * `>/dev/null`, `>>log`, `<in`, `&>x`, `<<<s`) is dropped, and so is the next word when the target is separate
 * (`> out.json`). A quoted `'<a>1</a>'` is data and stays.
 */
const REDIRECTION = /^(\d*|&)?(>>|>&|<&|&>>|&>|<<<|>|<)(.*)$/;
export function stripRedirections(w: WordsResult): string[] {
  const out: string[] = [];
  for (let i = 0; i < w.words.length; i++) {
    const t = w.words[i];
    const m = w.quoted[i] ? null : REDIRECTION.exec(t);
    if (m) { if (m[3] === "") i++; continue; }
    out.push(t);
  }
  return out;
}
