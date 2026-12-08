// Port of wikisearch/spell.py: "Did you mean" from the words of titles and redirects (SymSpell, edit distance <= 2).
const PREFIX = 7;
const MORE_COMMON = 30;
export const RARE_DF = 20;

function deletes(word, depth = 2) {
  const out = new Set([word]);
  let frontier = [word];
  for (let d = 0; d < depth; d++) {
    const next = [];
    for (const w of frontier) {
      for (let i = 0; i < w.length; i++) {
        const x = w.slice(0, i) + w.slice(i + 1);
        if (!out.has(x)) { out.add(x); next.push(x); }
      }
    }
    frontier = next;
  }
  return [...out];
}

// Damerau-Levenshtein, optimal string alignment
function distance(a, b) {
  let prev2 = null, d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const prev = d;
    d = [i, ...new Array(b.length).fill(0)];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] !== b[j - 1] ? 1 : 0;
      d[j] = Math.min(prev[j] + 1, d[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[j] = Math.min(d[j], prev2[j - 2] + 1);
    }
    prev2 = prev;
  }
  return d[b.length];
}

export class Speller {
  constructor(db) {
    this.db = db;
  }

  async freqs(words) {
    const out = new Map();
    for (let i = 0; i < words.length; i += 500) {
      const part = words.slice(i, i + 500);
      const rows = await this.db.query(`SELECT word, n FROM words WHERE word IN (${part.map(() => "?").join(",")})`, part);
      for (const r of rows) out.set(r.word, r.n);
    }
    return out;
  }

  async correct(word) {
    if (word.length < 4 || !/^\p{L}+$/u.test(word)) return null;
    const ds = deletes([...word].slice(0, PREFIX).join(""));
    const cands = new Set();
    for (let i = 0; i < ds.length; i += 500) {
      const part = ds.slice(i, i + 500);
      const rows = await this.db.query(`SELECT word FROM dels WHERE del IN (${part.map(() => "?").join(",")})`, part);
      for (const r of rows) if (r.word !== word) cands.add(r.word);
    }
    const close = [...cands].map(c => [c, distance(word, c)]).filter(([, d]) => d <= 2);
    const freq = await this.freqs([word, ...close.map(([c]) => c)]);
    const mine = freq.get(word) || 0;
    let best = null;
    for (const [c, d] of close) {
      const n = freq.get(c) || 0;
      if (n < MORE_COMMON * Math.max(mine, 1)) continue;
      if (!best || -d > -best[1] || (d === best[1] && n > best[2])) best = [c, d, n];
    }
    return best ? best[0] : null;
  }
}
