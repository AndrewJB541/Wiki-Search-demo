/* global createDbWorker */
import { Engine } from "./engine.js";
import { Meaning } from "./meaning.js";
import { BONUSES, SIGNALS } from "./score.js";
import { fold } from "./text.js";
import { TextStore } from "./textstore.js";

const LABELS = {
  bm25: "BM25 relevance", coverage: "coverage", closeness: "closeness", title: "title", meaning: "meaning",
  importance: "importance", alias: "title/alias match", intro: "introduction", exact: "exact word form",
  multi: "several strong passages", facts: "infobox facts",
};
const EXAMPLES = ["animal that changes color to hide", "who invented the telephone", "einstien relativty", "jaguar -car",
  "\"general relativity\"", "the study of earthquakes", "C++", "title:paris"];
const base = new URL(".", document.baseURI);
const $ = s => document.querySelector(s);
let engine, worker, meaning, manifest, mode = "hybrid", lastQuery = "", sugTimer = null, sugIndex = -1;
let meaningStarted = false;

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k === "style") e.style.cssText = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of kids) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

const wikiUrl = path => "https://en.wikipedia.org/wiki/" + encodeURIComponent(path).replace(/%2F/g, "/");
const mb = n => (n / 1e6).toFixed(n < 1e7 ? 1 : 0);

async function stats() {
  let index = 0;
  try {
    index = (await worker.worker.getStats())?.totalFetchedBytes || 0;
  } catch { /* stats are cosmetic */ }
  const total = manifest.index_bytes + manifest.text_bytes;
  return `downloaded ${mb(index + engine.text.fetched)} MB of ${mb(total)} MB`;
}

function setStatus(text) {
  $("#status").textContent = text;
}

function setMode(m) {
  mode = m;
  document.querySelectorAll(".modes button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
}

function meaningStatus(text) {
  const btn = document.querySelector('.modes button[data-mode="meaning"]');
  btn.disabled = !meaning?.ready;
  btn.title = text;
}

function legend() {
  $("#legend").replaceChildren(...SIGNALS.concat(BONUSES).map(s =>
    el("span", {}, el("i", { style: `background:var(--c-${s})` }), LABELS[s])));
}

function showView(view) {
  $("#home").hidden = view !== "home";
  $("#results").hidden = view !== "results";
  $("#notes").hidden = view !== "results";
  $("#legend").hidden = view !== "results";
  $("#reader").hidden = view !== "reader";
}

function render(res) {
  const notes = $("#notes"), out = $("#results");
  notes.replaceChildren();
  out.replaceChildren();
  if (res.corrected_from) {
    notes.append(el("p", { class: "note" }, "Showing results for ", el("b", {}, res.query), ". Search instead for ",
      el("a", { href: "#", onclick: e => { e.preventDefault(); go(res.corrected_from, false); } }, res.corrected_from)));
  } else if (res.did_you_mean) {
    notes.append(el("p", { class: "note" }, "Did you mean ",
      el("a", { href: "#", onclick: e => { e.preventDefault(); go(res.did_you_mean); } }, res.did_you_mean), "?"));
  }
  if (mode !== "keywords" && res.mode === "keywords") {
    notes.append(el("p", { class: "note" }, "The meaning model is still loading, so these are keyword results; they will refresh when it's ready."));
  }
  if (!res.results.length) out.append(el("p", { class: "note" }, "No results in this demo's slice of Wikipedia."));
  for (const r of res.results) {
    const snip = el("div", { class: "snippet" });
    for (const [t, hit] of r.snippet) snip.append(hit ? el("b", {}, t) : document.createTextNode(t));
    const parts = SIGNALS.concat(BONUSES).filter(s => r.bars[s] > 0);
    const sum = parts.reduce((a, s) => a + r.bars[s], 0) || 1;
    const bars = el("div", { class: "bars", role: "img", "aria-label": "score breakdown" },
      ...parts.map(s => el("span", { style: `width:${100 * r.bars[s] / sum}%;background:var(--c-${s})`, title: `${LABELS[s]} ${r.bars[s].toFixed(3)}` })));
    const why = el("div", { class: "why" }, `score ${r.score.toFixed(3)} = ` +
      SIGNALS.concat(BONUSES).filter(s => Math.abs(r.bars[s]) > 1e-4).map(s => `${LABELS[s]} ${r.bars[s].toFixed(3)}`).join(" + "));
    out.append(el("div", { class: "result" },
      el("a", { class: "title", href: `#/article/${r.article}/${r.passage}` }, r.title),
      r.section ? el("div", { class: "section" }, `${r.title} › ${r.section}`) : null,
      snip,
      r.missing.length ? el("div", { class: "missing" }, "Missing: ", ...r.missing.flatMap((m, i) => [i ? " " : "", el("s", {}, m)])) : null,
      bars, why));
  }
  legend();
}

async function go(q, correct = true) {
  q = q.trim();
  if (!q || !engine) return;
  lastQuery = q;
  $("#q").value = q;
  hideSug();
  history.replaceState(null, "", `?q=${encodeURIComponent(q)}&mode=${mode}`);
  showView("results");
  $("#results").replaceChildren(el("p", { class: "note" }, "Searching…"));
  try {
    const res = await engine.search(q, { k: 10, mode, correct });
    startMeaning();
    if (q !== lastQuery) return;
    render(res);
    const t = res.timing;
    setStatus(`${res.results.length} results from ${res.candidates} passages in ${(t.total / 1000).toFixed(2)} s · ${await stats()}`);
  } catch (e) {
    console.error(e);
    $("#results").replaceChildren(el("p", { class: "note" }, "Search failed: " + e.message));
  }
}

async function openArticle(id, passage) {
  showView("reader");
  const box = $("#reader");
  box.replaceChildren(el("p", { class: "note" }, "Loading…"));
  if (!(id >= 0 && id < engine.titles.length)) {
    box.replaceChildren(el("p", { class: "note" }, "Article not found."));
    return;
  }
  const a = { title: engine.titles[id], path: engine.paths[id] };
  const ps = await engine.passagesOf(id);
  const nodes = [
    el("div", { class: "reader-nav" },
      el("a", { href: "#", onclick: e => { e.preventDefault(); history.back(); } }, "← Back to results"),
      el("a", { href: wikiUrl(a.path), target: "_blank", rel: "noopener" }, "Read the full article on Wikipedia ↗")),
    el("h1", {}, a.title),
  ];
  let section = null, target = null;
  for (const p of ps) {
    if (p.kind === 0 && p.section !== section) {
      section = p.section;
      if (section) nodes.push(el("h2", {}, section));
    }
    if (p.kind === 1) nodes.push(el("h2", {}, "Facts"));
    const para = el("p", { class: p.kind === 1 ? "facts" : "" }, p.id === passage ? el("mark", {}, p.text) : p.text);
    if (p.id === passage) target = para;
    nodes.push(para);
  }
  nodes.push(el("p", { class: "note" }, "This demo keeps the opening of each article. ",
    el("a", { href: wikiUrl(a.path), target: "_blank", rel: "noopener" }, "Continue on Wikipedia ↗")));
  box.replaceChildren(...nodes);
  (target || box).scrollIntoView({ block: target ? "center" : "start" });
}

function route() {
  const m = location.hash.match(/^#\/article\/(\d+)\/(\d+)$/);
  if (m && engine) openArticle(Number(m[1]), Number(m[2]));
  else if (lastQuery) { showView("results"); window.scrollTo(0, 0); }
  else showView("home");
}

function hideSug() {
  $("#sug").style.display = "none";
  sugIndex = -1;
}

async function suggest() {
  const norm = fold($("#q").value);
  if (norm.length < 3 || !engine) return hideSug();
  const rows = await engine.q(
    "SELECT a.title AS title, max(a.inlinks) AS n FROM aliases s JOIN articles a ON a.id = s.article " +
    "WHERE s.norm >= ? AND s.norm < ? AND s.kind <= 1 GROUP BY a.id ORDER BY n DESC LIMIT 8", [norm, norm + "￿"]);
  const ul = $("#sug");
  ul.replaceChildren(...rows.map(r => el("li", { role: "option", "aria-selected": "false",
    onmousedown: e => { e.preventDefault(); go(r.title); } }, r.title)));
  ul.style.display = rows.length ? "block" : "none";
  sugIndex = -1;
}

// the model (~34 MB) and vectors would otherwise compete with the first search for bandwidth
function startMeaning() {
  if (meaningStarted) return;
  meaningStarted = true;
  loadMeaning();
}

// read the pages every search touches (schema, FTS structure, B-tree tops) while the visitor is still typing
async function warmUp() {
  await engine.dfMany(["the", "world"]);
  await engine.fts('"world"');
  await engine.q("SELECT article FROM aliases WHERE norm = ?", ["world"]);
  await engine.stemmer.terms(["warming"]);
}

async function loadMeaning() {
  meaningStatus("Meaning model loading…");
  try {
    await meaning.load(p => meaningStatus(`Meaning model loading… ${Math.round(p * 100)}%`));
    meaningStatus("Meaning search ready");
    if (lastQuery && mode !== "keywords" && !$("#results").hidden) go(lastQuery);
  } catch (e) {
    console.error(e);
    meaningStatus("Meaning search unavailable: " + e.message);
    if (mode !== "keywords") setMode("keywords");
  }
}

async function start() {
  legend();
  $("#examples").replaceChildren(...EXAMPLES.map(x => el("button", { type: "button", onclick: () => go(x) }, x)));
  try {
    manifest = await (await fetch(new URL("data/manifest.json", base))).json();
    $("#snapshot").textContent = manifest.info.zim_date || "2026";
    worker = await createDbWorker(
      [{ from: "jsonconfig", configUrl: new URL("data/index/config.json", base).href }],
      new URL("vendor/sql.js-httpvfs/sqlite.worker.js", base).href,
      new URL("vendor/sql.js-httpvfs/sql-wasm.wasm", base).href);
    meaning = new Meaning(manifest, new URL("data/vectors.bin", base).href);
    const data = new URL("data/", base);
    const [articles, text] = await Promise.all([
      fetch(new URL("articles.json", data)).then(r => r.json()),
      TextStore.open(data, manifest.piece),
    ]);
    engine = new Engine(worker.db, manifest, meaning, articles, text);
    window.wiki = { engine, worker, meaning };
  } catch (e) {
    console.error(e);
    setStatus("Could not load the index: " + e.message);
    return;
  }
  $("#q").disabled = false;
  $("#go").disabled = false;
  const { articles, passages } = manifest.info;
  setStatus(`${articles.toLocaleString()} articles, ${passages.toLocaleString()} passages · nothing downloaded until you search`);
  $("#q").focus();
  meaningStatus("Meaning model loads after your first search");
  warmUp().catch(e => console.warn("warm-up", e)).finally(() => setTimeout(startMeaning, 4000));
  const params = new URLSearchParams(location.search);
  if (params.get("mode")) setMode(params.get("mode"));
  if (params.get("q") && !location.hash) go(params.get("q"));
  else route();
}

$("#q").addEventListener("input", () => { clearTimeout(sugTimer); sugTimer = setTimeout(suggest, 150); });
$("#q").addEventListener("keydown", e => {
  const items = [...document.querySelectorAll("#sug li")];
  if (!items.length || $("#sug").style.display === "none") return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    sugIndex = (sugIndex + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items.forEach((li, i) => li.setAttribute("aria-selected", String(i === sugIndex)));
    $("#q").value = items[sugIndex].textContent;
  } else if (e.key === "Escape") {
    hideSug();
  }
});
$("#q").addEventListener("blur", () => setTimeout(hideSug, 100));
$("#f").addEventListener("submit", e => {
  e.preventDefault();
  if (location.hash) history.pushState(null, "", location.pathname + location.search);
  go($("#q").value);
});
document.querySelectorAll(".modes button").forEach(b => b.addEventListener("click", () => {
  setMode(b.dataset.mode);
  if (lastQuery) go(lastQuery);
}));
window.addEventListener("hashchange", route);
start();
