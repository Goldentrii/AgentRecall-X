#!/usr/bin/env node
// Copies README.md into every published package (npm run sync-readme).
//
// npm resolves relative links against packages/<name>/ (the `directory` in each
// package.json's repository field), so relative paths in the root README break
// on npmjs.com. The copies get absolute URLs instead: images point at
// raw.githubusercontent.com, everything else at github.com/.../blob/main.
// In-page anchors (#...) and absolute URLs are left alone, and so is code (fenced blocks, inline code spans).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "Goldentrii/AgentRecall-X";
const BRANCH = "main";
const RAW = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/`;
const BLOB = `https://github.com/${REPO}/blob/${BRANCH}/`;
const PACKAGES = ["core", "mcp-server", "sdk", "cli"];

const isRelative = (url) => url !== "" && !/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(url);
const isImage = (url) => /\.(?:svg|png|jpe?g|gif|webp)(?:[?#].*)?$/i.test(url);
const absolute = (url) => (isImage(url) ? RAW : BLOB) + url.replace(/^\.\//, "");

// Code is never rewritten: fenced blocks (``` / ~~~, CommonMark: up to 3 spaces of indent, closed by a fence of the
// same character at least as long; an unclosed fence runs to the end) and inline code spans (a backtick run closed by
// a run of the same length). The README's hook block carries regexes such as `[-_](?<!pull[-_])`.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** Apply `fn` to the inline (non-code) text of one non-fenced chunk; code spans pass through unchanged. */
function mapOutsideInlineCode(text, fn) {
  let out = "", plain = "", i = 0;
  while (i < text.length) {
    if (text[i] !== "`") { plain += text[i++]; continue; }
    let j = i;
    while (text[j] === "`") j++;
    const n = j - i;
    let k = j, close = -1;
    while (k < text.length) {
      if (text[k] !== "`") { k++; continue; }
      let e = k;
      while (text[e] === "`") e++;
      if (e - k === n) { close = k; break; }
      k = e;
    }
    if (close === -1) { plain += text.slice(i, j); i = j; continue; } // no closing run: literal backticks
    out += fn(plain) + text.slice(i, close + n);
    plain = "";
    i = close + n;
  }
  return out + fn(plain);
}

/** Apply `fn` to every part of `md` that is not code (fenced blocks and inline code spans are left byte-identical). */
export function mapOutsideCode(md, fn) {
  const lines = md.split(/(?<=\n)/);
  let out = "", prose = "", fence = null;
  const flush = () => { if (prose) { out += mapOutsideInlineCode(prose, fn); prose = ""; } };
  for (const line of lines) {
    if (fence) {
      out += line;
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?\n?$/.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      continue;
    }
    const m = FENCE_OPEN.exec(line);
    if (m && !(m[1][0] === "`" && line.slice(m[0].length).includes("`"))) { flush(); fence = m[1]; out += line; continue; }
    prose += line;
  }
  flush();
  return out;
}

export function absolutize(md) {
  return mapOutsideCode(md, (text) => text
    // HTML attributes: src="…", srcset="…", href="…"
    .replace(/\b(src|srcset|href)="([^"]*)"/g, (m, attr, url) => (isRelative(url) ? `${attr}="${absolute(url)}"` : m))
    // Markdown links and images: [text](url) / ![alt](url)
    .replace(/(\]\()([^)\s]+)(\))/g, (m, open, url, close) => (isRelative(url) ? `${open}${absolute(url)}${close}` : m)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const md = absolutize(fs.readFileSync(path.join(root, "README.md"), "utf8"));
  for (const p of PACKAGES) {
    fs.writeFileSync(path.join(root, "packages", p, "README.md"), md);
    console.log(`packages/${p}/README.md`);
  }
}
