// Port of wikisearch/text.py. Tokens must line up exactly with what SQLite's FTS5 unicode61 tokenizer sees.
export const TOKENIZE = "porter unicode61 remove_diacritics 2";

// unicode61 reduces C++, C# and F# to a bare letter, so the index stores them as one invented word
const SYMBOL = /(?<![\p{L}\p{N}_+#])([A-Za-z])(\+\+|#)(?![\p{L}\p{N}_+#])/gu;
const TOKEN = /(?<![\p{L}\p{N}_+#])[A-Za-z](?:\+\+|#)(?![\p{L}\p{N}_+#])|[\p{L}\p{N}]+/gu;
const WORD = /[\p{L}\p{N}]+/gu;
const APOS = /['’]/g;
const PAREN = /\s*\([^)]*\)\s*$/u;
const COMMA = /^([^,()]+), [A-Z][^,()]*$/u;

export const rewrite = s => s.replace(SYMBOL, (_, c, sym) => c + (sym === "++" ? "plusplus" : "sharp"));
export const stripAccents = s => s.normalize("NFKD").replace(/\p{Mn}/gu, "");
export const foldWord = s => stripAccents(s.toLowerCase());

// key for exact title/alias lookup: "Zürich" -> "zurich", "U.S." -> "u s", "Who's Who" -> "whos who"
export function fold(s) {
  const t = stripAccents(rewrite(s).replace(APOS, "").toLowerCase());
  return (t.match(WORD) || []).join(" ");
}

export const bareTitle = t => t.replace(PAREN, "");

export function commaTitle(t) {
  const m = COMMA.exec(t);
  return m ? m[1] : null;
}

// [start, end, surface] for every word FTS5 would index
export function tokens(text) {
  const out = [];
  for (const m of text.matchAll(TOKEN)) out.push([m.index, m.index + m[0].length, m[0]]);
  return out;
}

// Maps surface words to the exact index terms by asking FTS5 itself through a temporary table, so there is no
// second Porter implementation to drift from SQLite's.
export class Stemmer {
  constructor(db) {
    this.db = db;
    this.cache = new Map();
    this.queue = Promise.resolve();
    this.ready = this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS temp.o USING fts5(w, tokenize='${TOKENIZE}');
       CREATE VIRTUAL TABLE IF NOT EXISTS temp.o_v USING fts5vocab(temp, o, instance);`);
  }

  async terms(words) {
    const miss = [...new Set(words)].filter(w => !this.cache.has(w));
    if (miss.length) {
      // one temp table is shared, so fills run one at a time
      this.queue = this.queue.then(() => this.fill(miss.filter(w => !this.cache.has(w))));
      await this.queue;
    }
    return words.map(w => this.cache.get(w));
  }

  async fill(surfaces) {
    await this.ready;
    const keys = new Map(surfaces.map(w => [w, rewrite(w).toLowerCase()]));
    const words = [...new Set(keys.values())];
    const termOf = new Map();
    // rowids written as literals so a batch can use all 999 bound parameters of this SQLite build
    for (let i = 0; i < words.length; i += 900) {
      const part = words.slice(i, i + 900);
      await this.db.exec("DELETE FROM temp.o");
      await this.db.exec("INSERT INTO temp.o(rowid, w) VALUES " + part.map((_, j) => `(${j + 1},?)`).join(","), part);
      const got = new Map();
      for (const r of await this.db.query('SELECT doc, term FROM temp.o_v ORDER BY doc, "offset"')) {
        if (!got.has(r.doc)) got.set(r.doc, r.term);
      }
      part.forEach((w, j) => termOf.set(w, got.get(j + 1) ?? w));
    }
    for (const [w, k] of keys) this.cache.set(w, termOf.get(k));
  }
}
