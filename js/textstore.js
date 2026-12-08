// Passage text lives outside SQLite: raw-deflate records in 10 MiB pieces, fetched in parallel with HTTP Range
// requests. (The in-browser SQLite reads one page at a time, so ~150 scattered passages would cost ~150 round trips.)
const GAP = 16 * 1024; // fetch through small gaps between wanted records rather than open another request

async function fetchRange(url, from, to, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      // Chrome queues concurrent requests for one URL behind its cache entry, which made "parallel" ranges serial;
      // this store keeps its own cache instead
      const r = await fetch(url, { cache: "no-store", headers: { Range: `bytes=${from}-${to}` } });
      if (!r.ok) throw new Error(`passage text: HTTP ${r.status}`);
      return r;
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise(res => setTimeout(res, 200 * i));
    }
  }
}

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(stream).text();
}

export class TextStore {
  constructor(base, idx, piece) {
    this.base = base;
    this.idx = idx;
    this.piece = piece;
    this.cache = new Map();
    this.fetched = 0;
  }

  static async open(base, piece) {
    const r = await fetch(new URL("text.idx", base));
    if (!r.ok) throw new Error(`text.idx: HTTP ${r.status}`);
    return new TextStore(base, new Uint32Array(await r.arrayBuffer()), piece);
  }

  // Map of passage id -> { kind, section, text }
  async get(pids) {
    const out = new Map();
    const want = [...new Set(pids)].filter(p => {
      if (this.cache.has(p)) { out.set(p, this.cache.get(p)); return false; }
      return true;
    }).sort((a, b) => a - b);
    const runs = [];
    for (const p of want) {
      const s = this.idx[p], e = this.idx[p + 1], piece = Math.floor(s / this.piece);
      const last = runs[runs.length - 1];
      if (last && last.piece === piece && s - last.end <= GAP) {
        last.end = Math.max(last.end, e);
        last.pids.push(p);
      } else {
        runs.push({ piece, start: s, end: e, pids: [p] });
      }
    }
    await Promise.all(runs.map(async run => {
      const base = run.piece * this.piece;
      const url = new URL(`text/${String(run.piece).padStart(3, "0")}.bin`, this.base);
      const r = await fetchRange(url, run.start - base, run.end - base - 1);
      const buf = new Uint8Array(await r.arrayBuffer());
      this.fetched += buf.length;
      // a server that ignores Range sends the whole piece
      const from = r.status === 206 ? run.start : base;
      await Promise.all(run.pids.map(async p => {
        const [kind, section, text] = (await inflate(buf.subarray(this.idx[p] - from, this.idx[p + 1] - from))).split("\x1f");
        const rec = { kind: Number(kind), section, text };
        this.cache.set(p, rec);
        out.set(p, rec);
      }));
    }));
    if (this.cache.size > 20000) this.cache.clear();
    return out;
  }
}
