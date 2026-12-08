// Meaning search: bge-small runs in the browser for the query only; article introductions were embedded offline
// (PyTorch, fp16) and ship as int8 rows, one per article in id order.
const TRANSFORMERS = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

export class Meaning {
  constructor(manifest, vectorsUrl) {
    this.m = manifest;
    this.url = vectorsUrl;
    this.ready = false;
    this.cache = new Map();
  }

  async load(onProgress = () => {}) {
    const [bytes, { pipeline }] = await Promise.all([
      fetch(this.url).then(r => {
        if (!r.ok) throw new Error(`vectors: HTTP ${r.status}`);
        return r.arrayBuffer();
      }),
      import(TRANSFORMERS),
    ]);
    this.rows = new Int8Array(bytes);
    const { dim, vec_lo: lo, vec_hi: hi } = this.m;
    this.dim = dim;
    this.scale = Float32Array.from(lo, (l, d) => (hi[d] - l) / 255);
    this.offset = Float32Array.from(lo, (l, d) => l + 128 * this.scale[d]);
    this.extract = await pipeline("feature-extraction", this.m.model, {
      dtype: "q8",
      progress_callback: e => { if (e.status === "progress" && e.total) onProgress(e.loaded / e.total); },
    });
    this.ready = true;
  }

  async embed(text) {
    if (this.cache.has(text)) return this.cache.get(text);
    const out = await this.extract(this.m.query_prefix + text, { pooling: this.m.pooling, normalize: true });
    const v = Float32Array.from(out.data);
    if (this.cache.size > 64) this.cache.clear();
    this.cache.set(text, v);
    return v;
  }

  // cosine of the query with every article introduction, without dequantising the rows
  scores(qv) {
    const { dim, rows } = this;
    const w = new Float32Array(dim);
    let c = 0;
    for (let d = 0; d < dim; d++) {
      w[d] = qv[d] * this.scale[d];
      c += qv[d] * this.offset[d];
    }
    const n = rows.length / dim, out = new Float32Array(n);
    for (let a = 0; a < n; a++) {
      let s = c;
      const base = a * dim;
      for (let d = 0; d < dim; d++) s += rows[base + d] * w[d];
      out[a] = s;
    }
    return out;
  }

  calibrate(cos) {
    return Math.min(1, Math.max(0, (cos - this.m.cos_lo) / (this.m.cos_hi - this.m.cos_lo)));
  }
}
