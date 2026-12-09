// Port of wikisearch/engine.py: gather candidates, score passages, keep the best passage per article.
import { analyze, ftsExpr, parse, required } from "./query.js";
import { BONUSES, SIGNALS, Scorer, key, snippet, tokenize, total } from "./score.js";
import { RARE_DF, Speller } from "./spell.js";
import { Stemmer, fold, tokens } from "./text.js";

// Same strategy as the Python engine, but every passage read costs network time here, so fewer candidates get
// their text fetched. PYTHON_LIMITS reproduces the local engine for parity tests.
export const LIMITS = { rankUnder: 20000, rankedLimit: 600, earlyLimit: 3000, perArticle: 2, maxCandidates: 160,
  fewArticles: 30, vectorK: 100, introTop: 24 };
export const PYTHON_LIMITS = { ...LIMITS, perArticle: 3, maxCandidates: 400, vectorK: 200, introTop: 60 };
const TITLE = 0, REDIRECT = 2;

const marks = n => new Array(n).fill("?").join(",");
const now = () => performance.now();

export class Engine {
  // articles: columns from articles.json (title, path, first, npass, inlinks), in article id order
  constructor(db, manifest, meaning, articles, text) {
    this.db = db;
    this.text = text;
    this.titles = articles.title;
    this.paths = articles.path;
    this.firsts = Int32Array.from(articles.first);
    this.npass = articles.npass;
    this.inlinks = articles.inlinks;
    this.info = manifest.info;
    this.weights = manifest.weights;
    this.n = this.info.passages;
    this.avgdl = this.info.avg_tokens[2] || 100;
    this.maxInlinks = this.info.max_inlinks;
    this.stemmer = new Stemmer(db);
    this.speller = new Speller(db);
    this.meaning = meaning;
    this.limits = { ...LIMITS };
  }

  q(sql, params = []) {
    return this.db.query(sql, params);
  }

  async inChunks(ids, sql) {
    const out = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      out.push(...await this.q(sql.replace("(?)", `(${marks(part.length)})`), part));
    }
    return out;
  }

  async dfMany(terms) {
    const uniq = [...new Set(terms)], out = new Map();
    if (!uniq.length) return out;
    for (const r of await this.inChunks(uniq, "SELECT term, df FROM vocab WHERE term IN (?)")) out.set(r.term, r.df);
    // rare terms have short doclists, so asking fts5vocab directly is cheap
    for (const t of uniq.filter(t => !out.has(t))) {
      const r = await this.q("SELECT doc FROM fts_row WHERE term=?", [t]);
      out.set(t, r.length ? r[0].doc : 0);
    }
    return out;
  }

  // Rank every match when there are few; otherwise keep the first ones in storage order (most-linked article
  // first), because bm25() costs time per matching row and FTS5 can't skip low scorers.
  async fts(expr) {
    try {
      let rows = await this.q("SELECT rowid AS id FROM fts WHERE fts MATCH ? LIMIT ?", [expr, this.limits.rankUnder]);
      if (rows.length < this.limits.rankUnder) {
        rows = await this.q("SELECT rowid AS id FROM fts WHERE fts MATCH ? ORDER BY bm25(fts, 4.0, 2.0, 1.0) LIMIT ?",
          [expr, this.limits.rankedLimit]);
      } else {
        rows = rows.slice(0, this.limits.earlyLimit);
      }
      return rows.map(r => r.id);
    } catch {
      return [];
    }
  }

  // passages of an article are numbered consecutively from its first, so a binary search finds the article
  articleOf(pid) {
    const f = this.firsts;
    let lo = 0, hi = f.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (f[mid] <= pid) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  // whole query 1.0, content words only 0.5, a 2-5 word stretch up to 0.4; partial titles count 0.8x
  async aliasHits(q) {
    const words = q.words.map(w => fold(w.surface));
    const spans = new Map();
    const put = (norm, v) => { if (norm && v > (spans.get(norm) || 0)) spans.set(norm, v); };
    put(q.norm, 1);
    // titles write designations both ways too: "HD 80606 b" but "WASP-17b"
    put(q.norm.replace(/(\d)([a-z])\b/g, "$1 $2"), 1);
    put(q.norm.replace(/\b(\d+) ([a-z])\b/g, "$1$2"), 1);
    const content = fold(q.words.filter(w => !w.optional).map(w => w.surface).join(" "));
    if (content && content !== q.norm) put(content, 0.5);
    const n = words.length;
    for (let i = 0; i < n; i++) {
      for (let j = i + 2; j <= Math.min(n, i + 5); j++) if (j - i < n) put(words.slice(i, j).join(" "), (j - i) / n * 0.4);
    }
    const hits = new Map();
    if (!spans.size) return hits;
    const norms = [...spans.keys()];
    const rows = await this.q(`SELECT norm, article AS id, kind FROM aliases WHERE norm IN (${marks(norms.length)})`, norms);
    const byNorm = new Map();
    for (const r of rows) (byNorm.get(r.norm) || byNorm.set(r.norm, []).get(r.norm)).push(r);
    for (const [norm, rs] of byNorm) {
      rs.sort((a, b) => this.inlinks[b.id] - this.inlinks[a.id]);
      for (const r of rs.slice(0, 20)) {
        const v = spans.get(norm) * (r.kind === TITLE || r.kind === REDIRECT ? 1 : 0.8);
        if (v > (hits.get(r.id) || 0)) hits.set(r.id, v);
      }
    }
    return hits;
  }

  async gather(q, mode, timing, cos) {
    const cands = new Map();
    const add = (pids, missing = []) => {
      const per = new Map();
      for (const [a] of cands.values()) per.set(a, (per.get(a) || 0) + 1);
      for (const p of pids) {
        const a = this.articleOf(p);
        if ((per.get(a) || 0) < this.limits.perArticle && cands.size < this.limits.maxCandidates && !cands.has(p)) {
          per.set(a, (per.get(a) || 0) + 1);
          cands.set(p, [a, missing]);
        }
      }
    };
    let t = now();
    if (mode !== "meaning") {
      const expr = ftsExpr(q);
      if (expr) {
        add(await this.fts(expr));
        const req = required(q);
        if (new Set([...cands.values()].map(c => c[0])).size < this.limits.fewArticles && req.length >= 2) {
          for (const w of req) {
            const e = ftsExpr(q, w);
            if (e) add((await this.fts(e)).slice(0, 150), [w.surface]);
          }
        }
      }
    }
    timing.fts = now() - t;
    t = now();
    const aliases = await this.aliasHits(q);
    if (aliases.size) add([...aliases.keys()].map(a => this.firsts[a]));
    timing.alias = now() - t;
    if (cos) {
      t = now();
      add(topK(cos, this.limits.vectorK).map(a => this.firsts[a]));
      timing.vector = now() - t;
    }
    return { cands, aliases };
  }

  async fetch(cands) {
    const recs = await this.text.get([...cands.keys()]);
    return [...cands].map(([id, [a, missing]]) => {
      const r = recs.get(id);
      return { id, article: a, ord: id - this.firsts[a], kind: r.kind, section: r.section, text: r.text,
        title: this.titles[a], path: this.paths[a], inlinks: this.inlinks[a], missing, f: {}, score: 0 };
    });
  }

  async intros(articles) {
    const recs = await this.text.get(articles.map(a => this.firsts[a]));
    return articles.map(a => ({ id: a, body: recs.get(this.firsts[a]).text }));
  }

  async passagesOf(a) {
    const ids = Array.from({ length: this.npass[a] }, (_, i) => this.firsts[a] + i);
    const recs = await this.text.get(ids);
    return ids.map(id => ({ id, ...recs.get(id) }));
  }

  async spelling(q) {
    if (q.exclude.length || q.words.some(w => w.title || w.prefix || w.phrase >= 0)) return [null, false];
    const out = [];
    let changed = false, unknown = false;
    for (const w of q.words) {
      const c = !w.optional && w.df < RARE_DF ? await this.speller.correct(fold(w.surface)) : null;
      if (c) {
        changed = true;
        unknown ||= w.df === 0;
      }
      out.push(c || w.surface);
    }
    return [changed ? out.join(" ") : null, unknown];
  }

  async search(raw, { k = 10, mode = "hybrid", correct = true } = {}) {
    const timing = {}, t0 = now(), w = this.weights;
    if (mode !== "keywords" && !this.meaning?.ready) mode = "keywords";
    const q = await analyze(parse(raw), this.stemmer, terms => this.dfMany(terms), this.n);
    timing.parse = now() - t0;
    if (!q.words.length) return { query: raw, mode, results: [], timing, candidates: 0 };
    const [suggestion, unknown] = correct ? await this.spelling(q) : [null, false];
    if (suggestion && unknown) {
      // a word that appears nowhere: show results for the correction, like "Showing results for"
      const res = await this.search(suggestion, { k, mode, correct: false });
      return { ...res, corrected_from: raw };
    }
    let cos = null;
    if (mode !== "keywords") {
      const t = now();
      cos = this.meaning.scores(await this.meaning.embed(raw));
      timing.embed = now() - t;
    }
    const { cands, aliases } = await this.gather(q, mode, timing, cos);

    let t = now();
    let ps = await this.fetch(cands);
    timing.text = now() - t;
    await tokenize(ps, this.stemmer);
    const scorer = new Scorer(q, this.stemmer, this.n, this.avgdl, this.maxInlinks);
    await scorer.prepare(ps);
    ps = ps.filter(p => scorer.allowed(p));
    const introOf = new Map(ps.filter(p => p.ord === 0).map(p => [p.article, p.terms]));
    timing.fetch = now() - t;

    t = now();
    const meaningOf = p => (cos ? this.meaning.calibrate(cos[p.article]) : 0);
    const present = new Map();
    for (const p of ps) present.set(p.id, scorer.features(p, introOf.get(p.article), aliases.get(p.article) || 0, meaningOf(p)));
    // a word missing from a passage may sit in its article's introduction; only worth checking for the leaders
    const lead = new Set();
    for (const p of [...ps].sort((a, b) => total(b.f, w) - total(a.f, w))) {
      if (!introOf.has(p.article) && lead.size < this.limits.introTop) lead.add(p.article);
    }
    const intros = await this.intros([...lead]);
    if (intros.length) {
      const toks = intros.map(r => tokens(r.body).map(x => x[2]));
      const terms = await this.stemmer.terms(toks.flat());
      let i = 0;
      intros.forEach((r, j) => { introOf.set(r.id, terms.slice(i, i + toks[j].length)); i += toks[j].length; });
    }
    const presentByArticle = new Map();
    for (const p of ps) {
      if (lead.has(p.article)) {
        present.set(p.id, scorer.features(p, introOf.get(p.article), aliases.get(p.article) || 0, meaningOf(p)));
      }
      const s = presentByArticle.get(p.article) || presentByArticle.set(p.article, new Set()).get(p.article);
      for (const x of present.get(p.id)) s.add(x);
    }
    timing.score = now() - t;

    t = now();
    if (mode === "meaning") {
      for (const p of ps) p.score = p.f.meaning + 0.05 * p.f.importance;
    } else {
      let lift = 1;
      if (w.boost && cos && ps.length) {
        // weak keyword evidence everywhere -> trust meaning more (vocabulary mismatch)
        lift = 1 + w.boost * Math.max(0, 1 - Math.max(...ps.map(p => p.f.coverage)));
      }
      const ww = { ...w, meaning: w.meaning * lift };
      for (const p of ps) p.score = total(p.f, ww);
    }
    const best = new Map(), strong = new Map();
    for (const p of [...ps].sort((a, b) => b.score - a.score)) {
      if (!best.has(p.article)) best.set(p.article, p);
      else if (p.score >= 0.8 * best.get(p.article).score) strong.set(p.article, (strong.get(p.article) || 0) + 1);
    }
    for (const [a, p] of best) {
      p.f.multi = Math.min(strong.get(a) || 0, 3) / 3;
      if (mode !== "meaning") p.score += w.multi * p.f.multi;
    }
    const ranked = [...best.values()].sort((a, b) => b.score - a.score).slice(0, k);
    timing.rank = now() - t;

    const keys = new Map(q.words.filter(x => !x.optional).map(x => [key(x), x.surface]));
    const results = ranked.map(p => ({
      title: p.title, path: p.path, section: p.section, passage: p.id, article: p.article,
      score: p.score, snippet: snippet(p, scorer),
      missing: [...new Set([...keys].filter(([kk]) => !presentByArticle.get(p.article).has(kk)).map(([, s]) => s))].sort(),
      bars: Object.fromEntries([...SIGNALS, ...BONUSES].map(s => [s, w[s] * (p.f[s] || 0)])),
      features: { ...p.f },
    }));
    timing.total = now() - t0;
    return { query: raw, mode, results, timing, candidates: ps.length, did_you_mean: suggestion };
  }
}

function topK(scores, k) {
  // partial selection: keep a small sorted list instead of sorting every article
  const top = [];
  for (let i = 0; i < scores.length; i++) {
    const s = scores[i];
    if (top.length < k) {
      top.push([s, i]);
      if (top.length === k) top.sort((a, b) => a[0] - b[0]);
    } else if (s > top[0][0]) {
      top[0] = [s, i];
      for (let j = 0; j + 1 < top.length && top[j][0] > top[j + 1][0]; j++) [top[j], top[j + 1]] = [top[j + 1], top[j]];
    }
  }
  return top.sort((a, b) => b[0] - a[0]).map(x => x[1]);
}
