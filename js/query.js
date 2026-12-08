// Port of wikisearch/query.py: operators, common words, and a safe FTS5 expression.
import { fold, rewrite, stripAccents, tokens } from "./text.js";

// never required for a match; they still count towards phrases, closeness and coverage
const STOP = new Set(`a an the of in on at to for by with from and or nor as is are was were be been being am do does
did done who what when where why how which whom whose this that these those it its i you he she they we his her their
our my your me him them can could would should will shall may might must has have had not no so than then there here
about into onto over under after before between during many much some any all most more very`.split(/\s+/));
const COMMON_DF = 0.2;
const MIN_PREFIX = 3;

const CONTRACTION = /(?<=[\p{L}\p{N}_])['’](?:s|t|d|ll|re|ve|m)$/iu;
const PIECE = /(-?)(title:)?(?:"([^"]*)"?|(\S+))/giu;

const word = (surface, extra = {}) =>
  ({ surface, title: false, prefix: false, phrase: -1, term: "", df: 0, optional: false, ...extra });
export const fts = w => rewrite(w.surface);
export const required = q => q.words.filter(w => !w.optional && w.phrase < 0);

export function parse(raw) {
  const q = { raw, words: [], phrases: [], exclude: [], norm: "" };
  for (const m of raw.trim().matchAll(PIECE)) {
    const [, neg, titleOp, quoted, bare] = m;
    const title = Boolean(titleOp);
    let text = quoted !== undefined ? quoted : bare;
    let prefix = false;
    if (quoted === undefined) {
      // "it's" / "einstein's" would otherwise become the costly phrase "it s"
      text = text.replace(CONTRACTION, "");
      if (text.endsWith("*")) {
        text = text.replace(/\*+$/, "");
        prefix = stripAccents(text).length >= MIN_PREFIX;
      }
    }
    const toks = tokens(text).map(t => t[2]);
    if (!toks.length) continue;
    if (neg) {
      q.exclude.push(toks.map(t => word(t)));
      continue;
    }
    // "covid-19" or "u.s." typed as one chunk must stay together
    if (quoted !== undefined || toks.length > 1) {
      if (toks.length === 1) {
        q.words.push(word(toks[0], { title }));
      } else {
        const ws = toks.map(t => word(t, { title, phrase: q.phrases.length }));
        q.phrases.push(ws);
        q.words.push(...ws);
      }
      continue;
    }
    q.words.push(word(toks[0], { title, prefix }));
  }
  q.norm = fold(q.words.map(w => w.surface).join(" "));
  return q;
}

export async function analyze(q, stemmer, dfMany, nPassages) {
  const every = [...q.words, ...q.exclude.flat()];
  const terms = await stemmer.terms(every.map(fts));
  // FTS5 matches prefixes against stemmed terms without stemming the prefix itself
  every.forEach((w, i) => { w.term = w.prefix ? stripAccents(fts(w).toLowerCase()) : terms[i]; });
  const dfs = await dfMany(every.filter(w => !w.prefix).map(w => w.term));
  for (const w of every) w.df = w.prefix ? 0 : (dfs.get(w.term) || 0);
  for (const w of q.words) {
    w.optional = w.phrase < 0 && !w.title && !w.prefix &&
      (STOP.has(fold(w.surface)) || w.df > COMMON_DF * nPassages);
  }
  if (q.words.length && !required(q).length && !q.phrases.length) {
    // every word is common ("the who", "this is us"): the words only make sense together
    if (q.words.length > 1) {
      q.phrases.push(q.words);
      for (const w of q.words) w.phrase = 0;
    }
    for (const w of q.words) w.optional = false;
  }
  return q;
}

const quote = s => '"' + s.replace(/"/g, '""') + '"';

export function ftsExpr(q, drop = null) {
  const parts = [];
  for (const w of required(q)) {
    if (w === drop) continue;
    const p = quote(fts(w)) + (w.prefix ? " *" : "");
    parts.push(w.title ? `title : ${p}` : p);
  }
  for (const ws of q.phrases) {
    const p = quote(ws.map(fts).join(" "));
    parts.push(ws[0].title ? `title : ${p}` : p);
  }
  if (!parts.length) return null;
  let e = parts.join(" AND ");
  for (const ws of q.exclude) e = `(${e}) NOT ${quote(ws.map(fts).join(" "))}`;
  return e;
}
