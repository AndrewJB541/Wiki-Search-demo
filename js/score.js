// Port of wikisearch/score.py: the ranking signals, the phrase and exclusion filters, and snippets.
import { designation } from "./query.js";
import { bareTitle, foldWord, tokens } from "./text.js";

const K1 = 1.2, B = 0.75;
export const SIGNALS = ["bm25", "coverage", "closeness", "title", "meaning", "importance"];
export const BONUSES = ["alias", "intro", "exact", "multi", "facts"];

export const total = (f, w) => [...SIGNALS, ...BONUSES].reduce((s, k) => s + w[k] * (f[k] || 0), 0);
export const key = w => (w.prefix ? "*" + w.term : w.term);

export async function tokenize(passages, stemmer) {
  const surf = [];
  for (const p of passages) {
    p.toks = tokens(p.text);
    for (const t of p.toks) surf.push(t[2]);
  }
  const terms = await stemmer.terms(surf);
  let i = 0;
  for (const p of passages) {
    p.terms = terms.slice(i, i + p.toks.length);
    i += p.toks.length;
  }
}

export class Scorer {
  constructor(q, stemmer, n, avgdl, maxInlinks) {
    Object.assign(this, { q, stemmer, n, avgdl });
    this.logMax = Math.log1p(maxInlinks || 1);
    this.idf = new Map();
    for (const w of q.words) {
      const df = w.prefix ? 1000 : w.df;
      this.idf.set(key(w), Math.log(1 + (n - df + 0.5) / (df + 0.5)));
    }
    this.total = [...this.idf.values()].reduce((a, b) => a + b, 0) || 1;
    const keys = q.words.filter(w => !w.optional).map(key);
    this.keys = keys.length ? keys : q.words.map(key);
    this.prefixes = q.words.filter(w => w.prefix).map(w => w.term);
    this.highlight = new Set(this.keys);
    this.exactWords = q.words.filter(w => !w.optional && !w.prefix).map(w => [w, foldWord(w.surface)]);
    // "80606b" in the query should also match the two tokens "80606 b"
    this.designations = new Map(q.words.filter(w => designation(w.surface)).map(w => [w.term, designation(w.surface)]));
    this.titles = new Map();
    this.sections = new Map();
  }

  // stem every title and section heading up front so features() can stay synchronous
  async prepare(passages) {
    const titles = [...new Set(passages.map(p => p.title))].filter(t => !this.titles.has(t));
    const sections = [...new Set(passages.map(p => p.section))].filter(s => s && !this.sections.has(s));
    const parts = titles.map(t => [tokens(t).map(x => x[2]), tokens(bareTitle(t)).map(x => x[2])]);
    const secParts = sections.map(s => tokens(s).map(x => x[2]));
    const flat = [...parts.flatMap(([f, b]) => [...f, ...b]), ...secParts.flat()];
    const terms = await this.stemmer.terms(flat);
    let i = 0;
    titles.forEach((t, j) => {
      const [full, bare] = parts[j];
      const fullTerms = terms.slice(i, i + full.length);
      i += full.length;
      const bareTerms = terms.slice(i, i + bare.length);
      i += bare.length;
      const set = new Set(fullTerms);
      for (const [, term] of this.joined(fullTerms)) set.add(term);
      this.titles.set(t, { set, seq: fullTerms, bare: bareTerms, words: new Set(full.map(foldWord)) });
    });
    sections.forEach((s, j) => {
      this.sections.set(s, new Set(terms.slice(i, i + secParts[j].length)));
      i += secParts[j].length;
    });
  }

  // [position, query term] for each split designation, e.g. "1214", "b" -> "1214b"
  joined(terms) {
    const out = [];
    if (!this.designations.size) return out;
    for (let i = 0; i + 1 < terms.length; i++) {
      for (const [term, [num, letter]] of this.designations) if (terms[i] === num && terms[i + 1] === letter) out.push([i, term]);
    }
    return out;
  }

  match(term) {
    if (this.idf.has(term)) return term;
    for (const p of this.prefixes) if (term.startsWith(p)) return "*" + p;
    return null;
  }

  features(p, introTerms, alias, meaning) {
    const t = this.titles.get(p.title);
    const sectionTerms = p.section ? this.sections.get(p.section) : new Set();
    const pos = new Map();
    p.terms.forEach((term, i) => {
      const k = this.match(term);
      if (k !== null) (pos.get(k) || pos.set(k, []).get(k)).push(i);
    });
    for (const [i, term] of this.joined(p.terms)) (pos.get(term) || pos.set(term, []).get(term)).push(i);
    const present = new Set(pos.keys());
    for (const src of [t.set, sectionTerms, introTerms || []]) {
      for (const term of src) {
        const k = this.match(term);
        if (k !== null) present.add(k);
      }
    }
    const dl = p.terms.length || 1;
    const norm = K1 * (1 - B + B * dl / this.avgdl);
    let bm25 = 0;
    for (const [k, v] of pos) bm25 += this.idf.get(k) * v.length * (K1 + 1) / (v.length + norm);
    const f = p.f;
    f.bm25 = bm25 / (this.total * (K1 + 1));
    f.coverage = [...present].reduce((s, k) => s + this.idf.get(k), 0) / this.total;
    f.closeness = this.closeness(pos);
    const inTitle = new Set([...t.set].map(x => this.match(x)).filter(k => k !== null));
    const qInTitle = [...inTitle].reduce((s, k) => s + this.idf.get(k), 0) / this.total;
    const titleCov = t.bare.length ? t.bare.filter(x => this.match(x) !== null).length / t.bare.length : 0;
    f.title = (qInTitle + titleCov) / 2;
    f.meaning = meaning;
    f.importance = Math.log1p(p.inlinks) / this.logMax;
    f.alias = alias;
    f.intro = p.ord === 0 ? 1 : 0;
    f.facts = p.kind === 1 ? 1 : 0;
    if (this.exactWords.length) {
      let hit = 0;
      for (const [w, form] of this.exactWords) {
        if (t.words.has(form) || (pos.get(w.term) || []).some(i => foldWord(p.toks[i][2]) === form)) hit++;
      }
      f.exact = hit / this.exactWords.length;
    } else {
      f.exact = 0;
    }
    f.multi = 0;
    return present;
  }

  // the shortest stretch of the passage that holds every matched query word
  closeness(pos) {
    const keys = this.keys.filter(k => pos.has(k));
    if (this.keys.length === 1) return keys.length ? 1 : 0;
    if (keys.length < 2) return 0;
    const events = keys.flatMap(k => pos.get(k).map(i => [i, k])).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
    const need = keys.length, have = new Map();
    let best = 0, lo = 0;
    for (const [i, k] of events) {
      have.set(k, (have.get(k) || 0) + 1);
      while (have.size === need) {
        const span = i - events[lo][0] + 1;
        if (!best || span < best) best = span;
        const kk = events[lo][1];
        have.set(kk, have.get(kk) - 1);
        if (!have.get(kk)) have.delete(kk);
        lo++;
      }
    }
    return best ? Math.min(1, need / best) : 0;
  }

  phraseOk(terms, phrase) {
    const seq = phrase.map(w => w.term);
    const split = phrase.flatMap(w => this.designations.get(w.term) || [w.term]);
    for (const s of split.length !== seq.length ? [seq, split] : [seq]) {
      for (let i = 0; i + s.length <= terms.length; i++) {
        let ok = true;
        for (let j = 0; j < s.length && ok; j++) ok = terms[i + j] === s[j];
        if (ok) return true;
      }
    }
    return false;
  }

  allowed(p) {
    const t = this.titles.get(p.title);
    for (const ph of this.q.phrases) {
      if (!(this.phraseOk(p.terms, ph) || this.phraseOk(t.seq, ph))) return false;
    }
    for (const ex of this.q.exclude) {
      if (ex.length === 1) {
        if (p.terms.includes(ex[0].term) || t.set.has(ex[0].term)) return false;
      } else if (this.phraseOk(p.terms, ex) || this.phraseOk(t.seq, ex)) {
        return false;
      }
    }
    return true;
  }
}

export function snippet(p, scorer, width = 40) {
  const hits = [];
  p.terms.forEach((t, i) => { if (scorer.highlight.has(scorer.match(t))) hits.push(i); });
  if (!p.toks.length) return [[p.text.slice(0, 300), false]];
  let start = 0;
  if (hits.length) {
    let best = 0, bscore = -1;
    for (const h of hits) {
      const lo = Math.max(0, h - 8);
      const ks = new Set(hits.filter(i => i >= lo && i < lo + width).map(i => scorer.match(p.terms[i])));
      const s = [...ks].reduce((a, k) => a + scorer.idf.get(k), 0);
      if (s > bscore) { best = lo; bscore = s; }
    }
    start = best;
  }
  const end = Math.min(p.toks.length, start + width);
  const a = start === 0 ? 0 : p.toks[start][0];
  const b = end >= p.toks.length ? p.text.length : p.toks[end - 1][1];
  const hitset = new Set(hits), out = [];
  let cur = a;
  if (start > 0) out.push(["… ", false]);
  for (let i = start; i < end; i++) {
    if (!hitset.has(i)) continue;
    const [s, e] = p.toks[i];
    if (s > cur) out.push([p.text.slice(cur, s), false]);
    out.push([p.text.slice(s, e), true]);
    cur = e;
  }
  if (cur < b) out.push([p.text.slice(cur, b), false]);
  if (end < p.toks.length) out.push([" …", false]);
  return out;
}
