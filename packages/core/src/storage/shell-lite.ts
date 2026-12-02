/**
 * shell-lite.ts — a small, bounded Bash parser for the action classifier (agent-resume fix round 3c).
 *
 * Produces the simple commands ("call expressions") of a command line: their words (raw text + quote-removed
 * value), leading assignments, heredocs (delimiter, quoted?, body), and whether stdin comes from a pipe. Command
 * substitutions `$( )`, backticks and process substitutions `<( )` / `>( )` are parsed recursively (they execute),
 * also inside double quotes and unquoted heredoc bodies; single-quoted text and quoted heredoc bodies are data.
 *
 * Its segmentation is checked against a real shell parser (mvdan/sh via `sh-syntax`, tests only —
 * test/agent-resume-shell-oracle.test.mjs). Constructs it does not model (`case`, function definitions) set
 * `unsupported`; an open quote / substitution sets `unbalanced`. Callers fail closed on either.
 */

export interface ShWord {
  /** Exact source text of the word. */
  raw: string;
  /** Quote-removed text (expansions kept verbatim). */
  value: string;
  /** Contains a parameter / command / arithmetic expansion. */
  dynamic: boolean;
  start: number;
  end: number;
}

export interface ShHeredoc {
  delim: string;
  /** Quoted delimiter (<<'EOF'): the body is literal text, no expansions. */
  quoted: boolean;
  body: string;
  bodyStart: number;
}

export interface ShCmd {
  words: ShWord[];
  assigns: ShWord[];
  heredocs: ShHeredoc[];
  /** Source text of the command (redirections and heredoc operators included, bodies and comments excluded). */
  text: string;
  start: number;
  end: number;
  /** stdin is the previous command of the same pipeline. */
  pipeIn: boolean;
  /** 0 = top level; > 0 = inside a command / process substitution. */
  depth: number;
  /** Index (in ShParse.cmds) of the command whose stdout feeds this one, when pipeIn. */
  upstream: number | null;
  /**
   * round 3g (B1): stdin of an enclosing compound — a pipe, heredoc or here-string into `( … )` / `{ …; }`, or the
   * stdin of a `>( … )` process substitution — reaches EVERY command inside, not only the first one.
   */
  compoundStdin?: boolean;
  /**
   * round 3h: stdin shared with an enclosing KEYWORD compound (`… | while …; done`, `if …; fi <<X`, `for …; done < f`)
   * or given to the rest of the line by `exec <…` (C1). Unlike compoundStdin, only a command that EXECUTES its stdin
   * is refused (a piped `while read` loop and `exec </dev/null` are common idioms).
   */
  sharedStdin?: boolean;
  /** round 3h (C2): redirection targets other than heredocs (`> p`, `>> p`, `< p`, `0< <(…)`), with their fd prefix. */
  redirTargets: Array<{ op: string; fd: string; word: ShWord }>;
  /** Redirection operators (">", ">>", "2>&1" as ">&", "<<", …). */
  redirs: string[];
}

/**
 * Why a line is outside the accepted grammar G0 (round 3d) — callers fail closed (external + dangerous) and record it.
 * Parse-level codes; the classifier adds "stdin-to-executor", "dynamic-payload", "awk-sed-exec".
 */
export type UnsureReason = "unbalanced" | "subst-in-test" | "subst-in-arith" | "subst-in-param" | "function-def" | "unknown-construct" | "over-cap";

export interface ShParse {
  cmds: ShCmd[];
  unbalanced: boolean;
  /** Same as `unsure` unless the only problem is an open quote (kept for callers of round 3c). */
  unsupported: string | null;
  /** First reason the line is outside G0, or null. */
  unsure: UnsureReason | null;
  /** round 3h: every parse-level reason (first = unsure), for the all-reasons pendulum measurement. */
  reasons: UnsureReason[];
  /** round 3h: heredoc bodies on keyword compounds (`while …; done <<X`): kept here, not on an inner command. */
  compoundHeredocs: ShHeredoc[];
  /** round 3i (D2): output redirects on a command with no words — `{ …; } > f`, `( … ) > f`, `done > f`, a bare `> f`
   *  (position + target). Their content is not attributable; round 3j uses the target as write evidence. */
  wordlessWrites: Array<{ at: number; target: ShWord }>;
  /** round 3k (E2): assignment-only commands (`NAME=value`, no command word) with their substitution depth — the
   *  classifier resolves `$NAME` path words from them (C2 basenames only). */
  assignments: Array<{ depth: number; word: ShWord }>;
}

const RESERVED_PREFIX = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time"]);
/** Outside G0: refused, not modelled (round 3d). `case` is OUT until real-command frequency says otherwise. */
const UNSUPPORTED_HEAD: ReadonlyMap<string, UnsureReason> = new Map([["case", "unknown-construct"], ["esac", "unknown-construct"],
  ["function", "function-def"], ["coproc", "unknown-construct"], ["select", "unknown-construct"]]);
/** A substitution that would execute inside a region the parser does not model. */
const HAS_SUBST = /\$\(|`|<\(|>\(/;
const REDIR_RE = /^(\d*)(&>>|&>|>>|>&|>\||<<<|<<-|<<|<&|<>|>|<)/;
const WORD_STOP = new Set([" ", "\t", "\n", "\r", ";", "&", "|", "<", ">", "(", ")"]);
export const SHELL_PARSE_MAX_BYTES = 32 * 1024;

class Parser {
  readonly cmds: ShCmd[] = [];
  unbalanced = false;
  unsupported: string | null = null;
  unsure: UnsureReason | null = null;
  readonly allReasons = new Set<UnsureReason>();
  /** round 3h (C1): source position after which `exec <…` gave stdin to the rest of the line. */
  execStdinAt: number | null = null;
  readonly wordlessWrites: Array<{ at: number; target: ShWord }> = [];
  readonly assignments: Array<{ depth: number; word: ShWord }> = [];
  readonly compoundHeredocs: ShHeredoc[] = [];
  private refuse(r: UnsureReason): void { this.unsure ??= r; this.unsupported ??= r; this.allReasons.add(r); }
  private pending: Array<{ cmd: ShCmd; delim: string; quoted: boolean; dash: boolean; sink?: ShHeredoc[] }> = [];
  /** round 3h: open keyword compounds (if/for/while/until): first cmd index and whether a pipe feeds them. */
  private keywords: Array<{ from: number; piped: boolean }> = [];
  private markShared(from: number, to: number): void { for (let k = from; k < to; k++) this.cmds[k].sharedStdin = true; }
  private pipeNext = false;
  private lastCmdIdx: number | null = null;
  /** round 3g (B1): the compound that just closed (its cmds index range), for a heredoc / here-string after it. */
  private lastCompound: { from: number; to: number } | null = null;
  /** Open `{ …; }` groups: first cmd index and whether a pipe feeds the group. */
  private braces: Array<{ from: number; piped: boolean }> = [];
  /** Every command in cmds[from, to) reads the compound's stdin. */
  private markStdin(from: number, to: number): void { for (let k = from; k < to; k++) this.cmds[k].compoundStdin = true; }
  i = 0;
  constructor(private readonly src: string) {}

  private peek(k = 0): string { return this.src[this.i + k] ?? ""; }

  parseList(depth: number, stop: string | null): void {
    const s = this.src;
    while (this.i < s.length) {
      const ch = s[this.i];
      if (ch === " " || ch === "\t" || ch === "\r") { this.i++; continue; }
      if (ch === "\\" && s[this.i + 1] === "\n") { this.i += 2; continue; }
      if (stop && ch === stop) return;
      if (ch === "\n" || ch === ";" || ch === "&" || ch === "|") this.lastCompound = null;
      if (ch === "\n") { this.i++; this.readHeredocs(depth); this.pipeNext = false; this.lastCmdIdx = null; continue; }
      if (ch === ";") {
        if (s[this.i + 1] === ";") { this.refuse("unknown-construct"); }
        this.i++; this.pipeNext = false; this.lastCmdIdx = null; continue;
      }
      if (ch === "&") {
        if (s[this.i + 1] === "&") this.i++;
        this.i++; this.pipeNext = false; this.lastCmdIdx = null; continue;
      }
      if (ch === "|") {
        if (s[this.i + 1] === "|") { this.i += 2; this.pipeNext = false; this.lastCmdIdx = null; continue; }
        this.i += s[this.i + 1] === "&" ? 2 : 1; this.pipeNext = true; continue;
      }
      if (ch === "#") { while (this.i < s.length && s[this.i] !== "\n") this.i++; continue; }
      if (ch === "(") {
        if (s[this.i + 1] === "(") { this.skipBalanced("((", "))", "subst-in-arith"); continue; } // arithmetic command: no call
        const from = this.cmds.length, piped = this.pipeNext;
        this.i++;
        this.parseList(depth, ")");
        if (this.peek() === ")") this.i++; else this.unbalanced = true;
        if (piped) this.markStdin(from, this.cmds.length); // B1: `echo P | (true; sh)`
        this.lastCompound = { from, to: this.cmds.length };
        continue;
      }
      if (ch === ")") { this.i++; if (!stop) this.refuse("unknown-construct"); continue; }
      if (ch === "[" && s[this.i + 1] === "[" && /\s/.test(s[this.i + 2] ?? "")) { this.testClause(depth); continue; } // test clause
      this.parseCommand(depth);
    }
    if (stop) this.unbalanced = true; // reached EOF before the closing paren
  }

  /** Skip an arithmetic command `(( … ))` (not modelled): a substitution inside it would execute unseen → refuse (G0). */
  private skipBalanced(open: string, close: string, reason: UnsureReason): void {
    const end = this.src.indexOf(close, this.i + open.length);
    if (end < 0) { this.unbalanced = true; this.i = this.src.length; return; }
    if (HAS_SUBST.test(this.src.slice(this.i + open.length, end))) this.refuse(reason);
    this.i = end + close.length;
  }

  /**
   * `[[ … ]]` (round 3f, A3): not a call. Its operands are read with readWord — the word scanner the oracle checks —
   * so a substitution in them is parsed (it runs) instead of refused. Operators and grouping are skipped. A process
   * substitution inside the clause is not modelled → refused (subst-in-test).
   */
  private testClause(depth: number): void {
    const s = this.src;
    this.i += 2;
    while (this.i < s.length) {
      const ch = s[this.i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { this.i++; continue; }
      if (ch === "\\" && s[this.i + 1] === "\n") { this.i += 2; continue; }
      if (ch === "]" && s[this.i + 1] === "]" && (this.i + 2 >= s.length || /[\s;&|)]/.test(s[this.i + 2]))) { this.i += 2; return; }
      if ((ch === "<" || ch === ">") && s[this.i + 1] === "(") { this.refuse("subst-in-test"); this.i += 2; this.subst(depth, ")"); continue; }
      if (ch === ";") { this.refuse("unknown-construct"); this.i++; continue; }
      if ("()<>&|!".includes(ch)) { this.i++; continue; }
      const w = this.readWord(depth);
      if (w.raw === "") this.i++;
    }
    this.unbalanced = true; // no closing ]]
  }

  /** round 3h: the elements of `name=( … )` — words read with readWord (substitutions in them are parsed: they run). */
  private arrayLiteral(depth: number): void {
    const s = this.src;
    this.i++;
    while (this.i < s.length) {
      const ch = s[this.i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { this.i++; continue; }
      if (ch === "\\" && s[this.i + 1] === "\n") { this.i += 2; continue; }
      if (ch === ")") { this.i++; return; }
      if (ch === "#" && /\s/.test(s[this.i - 1] ?? " ")) { while (this.i < s.length && s[this.i] !== "\n") this.i++; continue; }
      if ((ch === "<" || ch === ">") && s[this.i + 1] !== "(" || ch === "(" || ch === ";" || ch === "&" || ch === "|") { this.refuse("unknown-construct"); this.i++; continue; }
      const w = this.readWord(depth);
      if (w.raw === "") this.i++;
    }
    this.unbalanced = true; // no closing )
  }

  private parseCommand(depth: number): void {
    const s = this.src;
    const cmd: ShCmd = { words: [], assigns: [], heredocs: [], text: "", start: this.i, end: this.i, pipeIn: this.pipeNext, depth, upstream: this.pipeNext ? this.lastCmdIdx : null, redirs: [], redirTargets: [] };
    this.pipeNext = false;
    let lastEnd = this.i;
    let comp = this.lastCompound; // a compound closed right before this (empty) command: its redirections are the compound's
    this.lastCompound = null;
    let kcomp: { from: number; to: number } | null = null; // a keyword compound closed by `done` / `fi` in this command
    let stdinRedir = false; // C1: this command redirects fd 0
    let skipHeader = false; // `for NAME in …` header
    let timeKw = false; // the previous word was the `time` keyword
    while (this.i < s.length) {
      const ch = s[this.i];
      if (ch === " " || ch === "\t") { this.i++; continue; }
      if (ch === "\\" && s[this.i + 1] === "\n") { this.i += 2; continue; }
      if (ch === "\n" || ch === ";" || ch === "&" && s[this.i + 1] !== ">" || ch === "|" || ch === ")") break;
      if (ch === "#" && (this.i === 0 || /\s/.test(s[this.i - 1]))) { while (this.i < s.length && s[this.i] !== "\n") this.i++; break; }
      if ((ch === "<" || ch === ">") && s[this.i + 1] === "(") { // process substitution: a word part that executes
        const w = this.readWord(depth);
        lastEnd = this.i;
        if (skipHeader) continue; // `for i in <(cmd)`: part of the loop header, not a call word
        if (cmd.words.length === 0 && cmd.assigns.length === 0) cmd.start = w.start;
        cmd.words.push(w); continue;
      }
      const rm = REDIR_RE.exec(s.slice(this.i, this.i + 6));
      if (rm && (rm[1] === "" || /\d/.test(ch))) {
        const op = rm[2];
        cmd.redirs.push(op);
        this.i += rm[0].length;
        while (s[this.i] === " " || s[this.i] === "\t") this.i++;
        const procTarget = (s[this.i] === "<" || s[this.i] === ">") && s[this.i + 1] === "(";
        if ((rm[1] === "" || rm[1] === "0") && /^(<|<<|<<-|<<<|<&|<>)$/.test(op)) stdinRedir = true;
        // B1: a heredoc / here-string on a compound feeds every command inside; the body is kept on its first command
        const onComp = comp && cmd.words.length === 0 && cmd.assigns.length === 0 && comp.to > comp.from ? comp : null;
        if (onComp && (op === "<<" || op === "<<-" || op === "<<<" || (op === "<" && procTarget))) this.markStdin(onComp.from, onComp.to); // C1: `( … ) < <(…)`
        // round 3h: a heredoc / here-string / `< file` on a keyword compound feeds every command inside (body kept apart)
        const onKw = !onComp && kcomp && cmd.words.length === 0 && cmd.assigns.length === 0 && kcomp.to > kcomp.from ? kcomp : null;
        if (onKw && (op === "<<" || op === "<<-" || op === "<<<" || op === "<")) this.markShared(onKw.from, onKw.to);
        if (op === "<<" || op === "<<-") {
          const w = this.readWord(depth, true);
          const quoted = /['"\\]/.test(w.raw);
          this.pending.push({ cmd: onComp ? this.cmds[onComp.from] : cmd, delim: w.value, quoted, dash: op === "<<-", ...(onKw ? { sink: this.compoundHeredocs } : {}) });
        } else if (this.i < s.length && (!WORD_STOP.has(s[this.i]) || ((s[this.i] === "<" || s[this.i] === ">") && s[this.i + 1] === "("))) {
          cmd.redirTargets.push({ op, fd: rm[1], word: this.readWord(depth) }); // redirection target (may be a process substitution: `> >(cmd)`)
        }
        lastEnd = this.i;
        continue;
      }
      if (cmd.words.length === 0 && cmd.assigns.length === 0 && !skipHeader) {
        // round 3f (A3): after a reserved word (`do`, `then`, `else`, `time`, `!`, `{`, …) these are compound
        // commands, exactly as at the start of a list — `do (cd d && npm test)`, `if (( n > 1 ))`, `if [[ … ]]`
        if (ch === "(" && s[this.i + 1] === "(") { this.skipBalanced("((", "))", "subst-in-arith"); lastEnd = this.i; continue; }
        if (ch === "(") {
          const from = this.cmds.length;
          this.i++;
          this.pipeNext = cmd.pipeIn;
          this.parseList(depth, ")");
          if (this.peek() === ")") this.i++; else this.unbalanced = true;
          if (cmd.pipeIn) this.markStdin(from, this.cmds.length);
          comp = { from, to: this.cmds.length };
          lastEnd = this.i;
          continue;
        }
        if (ch === "[" && s[this.i + 1] === "[" && /\s/.test(s[this.i + 2] ?? "")) { this.testClause(depth); lastEnd = this.i; continue; }
      }
      if (ch === "(") { this.refuse("function-def"); this.i++; continue; } // `f()`, `X=1 (…)`
      const w = this.readWord(depth);
      lastEnd = this.i;
      if (w.raw === "") { this.i++; continue; }
      // round 3h: `name=( … )` / `name+=( … )` is an array assignment (was refused as function-def)
      if (s[this.i] === "(" && /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=$/.test(w.raw)) { this.arrayLiteral(depth); lastEnd = this.i; }
      if (skipHeader) { if (w.raw === "do") skipHeader = false; continue; }
      if (cmd.words.length === 0) {
        // `X=1 time …` is the time PROGRAM (a word, see WRAPPERS), not the keyword
        if (RESERVED_PREFIX.has(w.raw) && !(w.raw === "time" && cmd.assigns.length > 0)) {
          cmd.start = this.i; timeKw = w.raw === "time";
          if (w.raw === "{") this.braces.push({ from: this.cmds.length, piped: cmd.pipeIn }); // B1: `… | { a; b; }`
          if (w.raw === "if" || w.raw === "while" || w.raw === "until") this.keywords.push({ from: this.cmds.length, piped: cmd.pipeIn });
          if (w.raw === "fi" || w.raw === "done") {
            const k = this.keywords.pop();
            if (k) { if (k.piped) this.markShared(k.from, this.cmds.length); kcomp = { from: k.from, to: this.cmds.length }; }
          }
          if (w.raw === "}") {
            const g = this.braces.pop();
            if (g) { if (g.piped) this.markStdin(g.from, this.cmds.length); comp = { from: g.from, to: this.cmds.length }; }
          }
          continue;
        }
        if (timeKw && w.raw === "-p") { cmd.start = this.i; timeKw = false; continue; } // bash: `time [-p] pipeline`
        timeKw = false;
        if (w.raw === "for") { skipHeader = true; this.keywords.push({ from: this.cmds.length, piped: cmd.pipeIn }); continue; }
        const out = UNSUPPORTED_HEAD.get(w.raw);
        if (out) this.refuse(out);
        if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w.raw)) { if (cmd.assigns.length === 0) cmd.start = w.start; cmd.assigns.push(w); continue; }
        if (cmd.assigns.length === 0) cmd.start = w.start;
      }
      cmd.words.push(w);
    }
    cmd.end = lastEnd;
    cmd.text = s.slice(cmd.start, cmd.end).trim();
    // C1: `exec 0< <(…)`, `exec < file`, `exec <<X` — the rest of the line reads that stdin
    if (stdinRedir && cmd.words.length === 1 && cmd.words[0].value === "exec") this.execStdinAt ??= cmd.end;
    // D2: an output redirect on a compound (or a bare `> f`) writes content we cannot attribute
    if (cmd.words.length === 0) {
      for (const r of cmd.redirTargets) {
        const sink = !r.word.dynamic && /^\/dev\/(null|stdout|stderr|tty|fd\/[12])$/.test(r.word.value);
        if (!sink && (/^(>|>>|>\||&>|&>>)$/.test(r.op) || (r.op === ">&" && !/^(\d+-?|-)$/.test(r.word.value)))) this.wordlessWrites.push({ at: r.word.start, target: r.word });
      }
    }
    if (cmd.words.length > 0) {
      this.cmds.push(cmd);
      this.lastCmdIdx = this.cmds.length - 1;
    } else for (const a of cmd.assigns) this.assignments.push({ depth, word: a }); // E2: `NAME=value;` sets a shell variable
  }

  /** One shell word starting at this.i (quotes, escapes, substitutions). */
  readWord(depth: number, heredocDelim = false): ShWord {
    const s = this.src;
    const start = this.i;
    let value = "";
    let dynamic = false;
    while (this.i < s.length) {
      const ch = s[this.i];
      if (WORD_STOP.has(ch)) {
        if ((ch === "<" || ch === ">") && s[this.i + 1] === "(" && (this.i === start || s[this.i - 1] === "=") && !heredocDelim) {
          const from = this.cmds.length;
          this.i += 2; this.subst(depth, ")"); dynamic = true;
          if (ch === ">") this.markStdin(from, this.cmds.length); // B1: `… | tee >(sh)` — the writer's output is its stdin
          continue;
        }
        break;
      }
      if (ch === "\\") {
        if (s[this.i + 1] === "\n") { this.i += 2; continue; }
        value += s[this.i + 1] ?? ""; this.i += 2; continue;
      }
      if (ch === "'") {
        const j = s.indexOf("'", this.i + 1);
        if (j < 0) { this.unbalanced = true; value += s.slice(this.i + 1); this.i = s.length; break; }
        value += s.slice(this.i + 1, j); this.i = j + 1; continue;
      }
      if (ch === "$" && s[this.i + 1] === "'") { // ANSI-C quoting
        let j = this.i + 2;
        while (j < s.length && s[j] !== "'") j += s[j] === "\\" ? 2 : 1;
        if (j >= s.length) { this.unbalanced = true; this.i = s.length; break; }
        value += s.slice(this.i + 2, j); this.i = j + 1; continue;
      }
      if (ch === '"') {
        this.i++;
        let closed = false;
        while (this.i < s.length) {
          const c = s[this.i];
          if (c === '"') { this.i++; closed = true; break; }
          if (c === "\\" && '"$`\\\n'.includes(s[this.i + 1] ?? "")) { if (s[this.i + 1] !== "\n") value += s[this.i + 1]; this.i += 2; continue; }
          if (c === "$" && s[this.i + 1] === "(" && !heredocDelim) {
            if (s[this.i + 2] === "(") { this.skipArith(); dynamic = true; continue; }
            this.i += 2; this.subst(depth, ")"); dynamic = true; continue;
          }
          if (c === "`" && !heredocDelim) { this.backtick(depth); dynamic = true; continue; }
          if (c === "$" && s[this.i + 1] === "{") { this.skipBraces(); dynamic = true; continue; }
          if (c === "$") dynamic = true;
          value += c; this.i++;
        }
        if (!closed) { this.unbalanced = true; break; }
        continue;
      }
      if (ch === "$" && s[this.i + 1] === "(" && !heredocDelim) {
        if (s[this.i + 2] === "(") { this.skipArith(); dynamic = true; continue; }
        this.i += 2; this.subst(depth, ")"); dynamic = true; continue;
      }
      if (ch === "$" && s[this.i + 1] === "{") { this.skipBraces(); dynamic = true; continue; }
      if (ch === "`" && !heredocDelim) { this.backtick(depth); dynamic = true; continue; }
      if (ch === "$") dynamic = true;
      value += ch; this.i++;
    }
    return { raw: s.slice(start, this.i), value, dynamic, start, end: this.i };
  }

  private skipArith(): void {
    // $(( … )) — no commands of its own; a substitution inside would run unseen → refuse (G0)
    const end = this.src.indexOf("))", this.i + 3);
    if (end < 0) { this.unbalanced = true; this.i = this.src.length; return; }
    if (HAS_SUBST.test(this.src.slice(this.i + 3, end))) this.refuse("subst-in-arith");
    this.i = end + 2;
  }

  private skipBraces(): void {
    // ${…}: plain $VAR / ${VAR} and operators whose operand holds no substitution are G0; otherwise refuse
    let d = 0;
    for (let j = this.i + 1; j < this.src.length; j++) {
      if (this.src[j] === "{") d++;
      else if (this.src[j] === "}") {
        d--;
        if (d === 0) {
          if (HAS_SUBST.test(this.src.slice(this.i + 2, j))) this.refuse("subst-in-param");
          this.i = j + 1;
          return;
        }
      }
    }
    this.unbalanced = true; this.i = this.src.length;
  }

  /** `$(` / `<(` / `>(` already consumed: parse the nested list up to `)`. */
  private subst(depth: number, close: string): void {
    const savedPipe = this.pipeNext, savedLast = this.lastCmdIdx, savedPending = this.pending;
    this.pipeNext = false; this.lastCmdIdx = null; this.pending = [];
    this.parseList(depth + 1, close);
    if (this.peek() === close) this.i++; else this.unbalanced = true;
    this.pipeNext = savedPipe; this.lastCmdIdx = savedLast; this.pending = savedPending;
  }

  private backtick(depth: number): void {
    const s = this.src;
    let j = this.i + 1;
    let inner = "";
    while (j < s.length && s[j] !== "`") {
      if (s[j] === "\\" && (s[j + 1] === "`" || s[j + 1] === "\\" || s[j + 1] === "$")) { inner += s[j + 1]; j += 2; continue; }
      inner += s[j]; j++;
    }
    if (j >= s.length) { this.unbalanced = true; this.i = s.length; return; }
    const sub = parseShell(inner, depth + 1);
    for (const c of sub.cmds) this.cmds.push({ ...c, start: c.start + this.i + 1, end: c.end + this.i + 1 });
    if (sub.unbalanced) this.unbalanced = true;
    for (const r of sub.reasons) if (r !== "unbalanced") this.refuse(r);
    this.compoundHeredocs.push(...sub.compoundHeredocs);
    this.wordlessWrites.push(...sub.wordlessWrites.map((x) => ({ at: x.at + this.i + 1, target: x.target })));
    this.i = j + 1;
  }

  /** After a newline: read the bodies of the heredocs opened on the previous line. */
  private readHeredocs(depth: number): void {
    if (this.pending.length === 0) return;
    const s = this.src;
    for (const h of this.pending.splice(0)) {
      const bodyStart = this.i;
      let bodyEnd = s.length;
      let next = s.length;
      let pos = this.i;
      while (pos < s.length) {
        const nl = s.indexOf("\n", pos);
        const line = s.slice(pos, nl < 0 ? s.length : nl);
        if ((h.dash ? line.replace(/^\t+/, "") : line) === h.delim) { bodyEnd = pos; next = nl < 0 ? s.length : nl + 1; break; }
        pos = nl < 0 ? s.length : nl + 1;
      }
      const body = s.slice(bodyStart, bodyEnd).replace(/\n$/, "");
      (h.sink ?? h.cmd.heredocs).push({ delim: h.delim, quoted: h.quoted, body, bodyStart });
      if (!h.quoted) this.scanExpansions(bodyStart, bodyEnd, depth);
      this.i = next;
    }
  }

  /** Command substitutions inside an unquoted heredoc body execute: parse them in place. */
  private scanExpansions(from: number, to: number, depth: number): void {
    const saved = this.i;
    let j = from;
    while (j < to) {
      const c = this.src[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "$" && this.src[j + 1] === "(" && this.src[j + 2] !== "(") { this.i = j + 2; this.subst(depth, ")"); j = this.i; continue; }
      if (c === "`") { this.i = j; this.backtick(depth); j = this.i; continue; }
      j++;
    }
    this.i = saved;
  }
}

/** Parse a command line. Inputs over SHELL_PARSE_MAX_BYTES (UTF-8 bytes, L-d) are not parsed (over-cap). */
export function parseShell(src: string, depth = 0): ShParse {
  if (typeof src !== "string") return { cmds: [], unbalanced: true, unsupported: null, unsure: "unbalanced", reasons: ["unbalanced"], compoundHeredocs: [], wordlessWrites: [], assignments: [] };
  if (Buffer.byteLength(src, "utf8") > SHELL_PARSE_MAX_BYTES) return { cmds: [], unbalanced: false, unsupported: "over-cap", unsure: "over-cap", reasons: ["over-cap"], compoundHeredocs: [], wordlessWrites: [], assignments: [] };
  const p = new Parser(src);
  try {
    p.parseList(depth, null);
  } catch {
    p.unsupported ??= "unknown-construct";
    p.unsure ??= "unknown-construct";
    p.allReasons.add("unknown-construct");
  }
  const cmds = [...p.cmds].sort((a, b) => a.start - b.start);
  if (p.execStdinAt !== null) for (const c of cmds) if (c.start >= p.execStdinAt) c.sharedStdin = true;
  // keep `upstream` indices valid after the sort
  const idx = new Map(p.cmds.map((c, i) => [i, c] as const));
  const pos = new Map(cmds.map((c, i) => [c, i] as const));
  for (const c of cmds) if (c.upstream !== null) { const u = idx.get(c.upstream); c.upstream = u ? pos.get(u) ?? null : null; }
  const reasons: UnsureReason[] = [...new Set<UnsureReason>([...(p.unbalanced ? ["unbalanced" as const] : []), ...p.allReasons])];
  return { cmds, unbalanced: p.unbalanced, unsupported: p.unsupported, unsure: p.unbalanced ? "unbalanced" : p.unsure, reasons, compoundHeredocs: p.compoundHeredocs, wordlessWrites: p.wordlessWrites,
    assignments: p.assignments };
}
