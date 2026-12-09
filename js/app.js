/* global createDbWorker */
import { Engine } from "./engine.js";
import { Meaning } from "./meaning.js";
import { BONUSES, SIGNALS } from "./score.js";
import { fold } from "./text.js";
import { TextStore } from "./textstore.js";

const LABELS = {
  bm25: "Term relevance (BM25)", coverage: "Query words present", closeness: "Words close together",
  title: "Words in the title", meaning: "Meaning similarity", importance: "Links to the article",
  alias: "Title or redirect match", intro: "From the introduction", exact: "Exact word forms",
  multi: "Several matching passages", facts: "Infobox facts",
};
const EXAMPLES = ["animal that changes color to hide", "who invented the telephone", "einstien relativty",
  "jaguar -car", "\"general relativity\"", "C++"];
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

// removed pronunciations leave "( ; born" and "()" behind
const tidy = t => t.replace(/\(\s*[;,]\s*/g, "(").replace(/\s*\(\s*\)/g, "");
const wikiUrl = path => "https://en.wikipedia.org/wiki/" + encodeURIComponent(path).replace(/%2F/g, "/");
const mb = n => (n / 1e6).toFixed(n < 1e7 ? 1 : 0);
const searchLink = (text, q, correct = true) =>
  el("a", { href: `?q=${encodeURIComponent(q)}`, onclick: e => { e.preventDefault(); go(q, correct); } }, text);

async function fetched() {
  let index = 0;
  try {
    index = (await worker.worker.getStats())?.totalFetchedBytes || 0;
  } catch { /* the figure is informational */ }
  return `${mb(index + engine.text.fetched)} of ${mb(manifest.index_bytes + manifest.text_bytes)} MB fetched`;
}

function setMode(m) {
  mode = m;
  document.querySelectorAll(".tabs button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
}

function meaningState(text, ready = false) {
  $('.tabs button[data-mode="meaning"]').disabled = !ready;
  $("#meaning-state").textContent = text;
}

function showView(view) {
  document.body.classList.toggle("is-home", view === "home");
  document.body.classList.toggle("is-serp", view !== "home");
  $("#home").hidden = view !== "home";
  $("#results").hidden = view !== "results";
  $("#notes").hidden = view !== "results";
  $("#status").hidden = view === "reader";
  $("#reader").hidden = view !== "reader";
}

function ledger(r) {
  const rows = SIGNALS.concat(BONUSES).map(s => [s, r.bars[s]]).filter(([, v]) => Math.abs(v) > 5e-4)
    .sort((a, b) => b[1] - a[1]);
  const max = Math.max(...rows.map(([, v]) => Math.abs(v)), 1e-9);
  const fmt = v => (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(3);
  return el("table", { class: "ledger", hidden: "" },
    el("tbody", {}, ...rows.map(([s, v]) => el("tr", { class: v < 0 ? "neg" : "" },
      el("th", { scope: "row" }, LABELS[s]),
      el("td", { class: "bar" }, el("span", { style: `width:${(100 * Math.abs(v) / max).toFixed(1)}%` })),
      el("td", { class: "val" }, fmt(v))))),
    el("tfoot", {}, el("tr", {}, el("th", { scope: "row" }, "Score"), el("td", {}), el("td", { class: "val" }, r.score.toFixed(3)))));
}

function render(res) {
  const notes = $("#notes"), out = $("#results");
  notes.replaceChildren();
  if (res.corrected_from) {
    notes.append(el("p", {}, "Showing results for ", el("b", {}, res.query), "."),
      el("p", { class: "soft" }, "Search instead for ", searchLink(res.corrected_from, res.corrected_from, false)));
  } else if (res.did_you_mean) {
    notes.append(el("p", {}, "Did you mean ", searchLink(el("b", {}, res.did_you_mean), res.did_you_mean), "?"));
  }
  if (mode !== "keywords" && res.mode === "keywords") {
    notes.append(el("p", { class: "soft" }, "Keyword results while the meaning model loads; this list will update."));
  }
  const items = res.results.map((r, i) => {
    const snip = el("p", { class: "snippet" });
    for (const [t, hit] of r.snippet) snip.append(hit ? el("b", {}, t) : document.createTextNode(t));
    const table = ledger(r);
    const toggle = el("button", { type: "button", class: "why-toggle", "aria-expanded": "false" }, "Why this result");
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(open));
      table.hidden = !open;
    });
    return el("li", { class: "hit" },
      el("h3", {}, el("a", { href: `#/article/${r.article}/${r.passage}` }, r.title)),
      r.section ? el("div", { class: "sec" }, "§ " + r.section) : null,
      snip,
      el("div", { class: "meta" },
        r.missing.length ? el("span", { class: "missing" }, "Missing: ",
          ...r.missing.flatMap((m, j) => [j ? ", " : "", el("s", {}, m)])) : null,
        toggle),
      table);
  });
  out.replaceChildren(...items);
  if (!items.length) {
    out.append(el("li", { class: "empty" }, "No matching articles. The demo holds the 50,000 most-linked articles; " +
      "the full engine covers all 7.2 million."));
  }
}

async function go(q, correct = true) {
  q = q.trim();
  if (!q || !engine) return;
  lastQuery = q;
  $("#q").value = q;
  hideSug();
  if (location.hash) history.pushState(null, "", `?q=${encodeURIComponent(q)}&mode=${mode}`);
  else history.replaceState(null, "", `?q=${encodeURIComponent(q)}&mode=${mode}`);
  showView("results");
  $("#status").textContent = "Searching…";
  try {
    const res = await engine.search(q, { k: 10, mode, correct });
    startMeaning();
    if (q !== lastQuery) return;
    render(res);
    const n = res.results.length;
    $("#status").textContent = `${n} result${n === 1 ? "" : "s"} · ${(res.timing.total / 1000).toFixed(2)} s · ${await fetched()}`;
    window.scrollTo(0, 0);
  } catch (e) {
    console.error(e);
    $("#status").textContent = "Search failed: " + e.message;
  }
}

// infobox passages are "Label: value." sentences; lay them out as a table when they parse cleanly
function infobox(text) {
  const rows = text.split(/\.\s+(?=[A-Z][\w ,()'’/-]{0,40}:\s)/).map(r => {
    const i = r.indexOf(": ");
    return i > 0 ? [r.slice(0, i), r.slice(i + 2).replace(/\.$/, "")] : null;
  });
  if (rows.length < 2 || rows.some(r => !r)) return null;
  return el("table", { class: "infobox" }, el("tbody", {},
    ...rows.map(([k, v]) => el("tr", {}, el("th", { scope: "row" }, k), el("td", {}, v)))));
}

async function openArticle(id, passage) {
  showView("reader");
  const box = $("#reader");
  if (!(id >= 0 && id < engine.titles.length)) {
    box.replaceChildren(el("p", {}, "Article not found."));
    return;
  }
  box.replaceChildren(el("p", { class: "from" }, "Loading…"));
  const title = engine.titles[id], wiki = wikiUrl(engine.paths[id]);
  const ps = await engine.passagesOf(id);
  const facts = ps.filter(p => p.kind === 1).map(p => infobox(p.text)).find(Boolean);
  const nodes = [
    el("nav", { class: "reader-nav" },
      lastQuery ? searchLink("← Results", lastQuery) : el("a", { href: "./" }, "← Search"),
      el("a", { href: wiki, rel: "noopener" }, "Open on Wikipedia")),
    el("h1", {}, title),
    el("p", { class: "from" }, "From Wikipedia, the opening of the article"),
    facts,
  ];
  let section = null, target = null;
  for (const p of ps) {
    if (p.kind === 1) {
      if (facts) continue;
      nodes.push(el("h2", {}, "Facts"));
    } else if (p.section !== section) {
      section = p.section;
      if (section) nodes.push(el("h2", {}, section.split(" › ").pop()));
    }
    const para = el("p", { class: p.id === passage ? "target" : "" }, tidy(p.text));
    if (p.id === passage) target = para;
    nodes.push(para);
  }
  nodes.push(el("p", { class: "end" }, "The demo keeps the first five passages of each article. ",
    el("a", { href: wiki, rel: "noopener" }, "Continue reading on Wikipedia"), "."));
  box.replaceChildren(...nodes);
  if (target && target !== box.querySelector("p:not(.from)")) target.scrollIntoView({ block: "center" });
  else window.scrollTo(0, 0);
}

function route() {
  const m = location.hash.match(/^#\/article\/(\d+)\/(\d+)$/);
  if (m && engine) openArticle(Number(m[1]), Number(m[2]));
  else if (lastQuery) showView("results");
  else showView("home");
}

function hideSug() {
  $("#sug").hidden = true;
  sugIndex = -1;
}

async function suggest() {
  const norm = fold($("#q").value);
  if (norm.length < 3 || !engine) return hideSug();
  const rows = await engine.q("SELECT article FROM aliases WHERE norm >= ? AND norm < ? AND kind <= 1 LIMIT 300",
    [norm, norm + "￿"]);
  const ids = [...new Set(rows.map(r => r.article))].sort((a, b) => engine.inlinks[b] - engine.inlinks[a]).slice(0, 7);
  $("#sug").replaceChildren(...ids.map(i => el("li", { role: "option", "aria-selected": "false",
    onmousedown: e => { e.preventDefault(); go(engine.titles[i]); } }, engine.titles[i])));
  $("#sug").hidden = !ids.length || document.activeElement !== $("#q");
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
  meaningState("loading");
  let settled = false;
  try {
    await meaning.load(p => { if (!settled) meaningState(p < 1 ? `${Math.round(p * 100)}%` : "loading"); });
    settled = true;
    meaningState("", true);
    if (lastQuery && mode !== "keywords" && !$("#results").hidden) go(lastQuery);
  } catch (e) {
    settled = true;
    console.error(e);
    meaningState("unavailable");
    if (mode !== "keywords") setMode("keywords");
  }
}

async function start() {
  $("#examples").replaceChildren(...EXAMPLES.map(x => searchLink(x, x)));
  try {
    manifest = await (await fetch(new URL("data/manifest.json", base))).json();
    const d = new Date(manifest.info.zim_date);
    if (!isNaN(d)) $("#snapshot").textContent = d.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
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
    $("#q").placeholder = "The index could not be loaded";
    $("#status").textContent = e.message;
    return;
  }
  const q = $("#q");
  q.disabled = false;
  q.placeholder = `Search ${manifest.info.articles.toLocaleString("en-US")} articles`;
  if (document.body.classList.contains("is-home")) q.focus();
  meaningState("after first search");
  warmUp().catch(e => console.warn("warm-up", e)).finally(() => setTimeout(startMeaning, 4000));
  const params = new URLSearchParams(location.search);
  if (params.get("mode")) setMode(params.get("mode"));
  if (params.get("q") && !location.hash) go(params.get("q"));
  else route();
}

$("#q").addEventListener("input", () => { clearTimeout(sugTimer); sugTimer = setTimeout(suggest, 150); });
$("#q").addEventListener("keydown", e => {
  const items = [...document.querySelectorAll("#sug li")];
  if (!items.length || $("#sug").hidden) return;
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
  go($("#q").value);
});
document.querySelectorAll(".tabs button").forEach(b => b.addEventListener("click", () => {
  setMode(b.dataset.mode);
  if (lastQuery) go(lastQuery);
}));
window.addEventListener("hashchange", route);
window.addEventListener("popstate", () => {
  const q = new URLSearchParams(location.search).get("q");
  if (!location.hash && q && q !== lastQuery) go(q);
});
start();
