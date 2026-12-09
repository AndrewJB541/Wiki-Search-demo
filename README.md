# Wiki Search: live demo

**[Try it: andrewjb541.github.io/Wiki-Search-demo](https://andrewjb541.github.io/Wiki-Search-demo/)**

A Google-style ranked search engine over Wikipedia that runs **entirely in your browser**. There is no server: GitHub
Pages serves static files and your browser does the searching.

This is the public showcase of a private project, an offline search engine for all of English Wikipedia (7.2 million
articles, 43 million passages) that runs on a laptop. The demo carries the **50,000 most-linked articles** (first five
passages each, about 330 MB of static files) and the same ranking code, ported from Python to JavaScript.

## How well it ranks

Measured in the browser on the 1,085 test queries whose answer is in the demo's slice. "First" is the share where the
right article is result #1; MRR is the mean of 1/rank of the right article within the top 10.

| Mode | Hand-written queries (123): first / top 10 / MRR | Natural Questions (962): first / top 10 / MRR |
|---|---|---|
| Keywords only | 75.6% / 92.7% / 0.818 | 47.0% / 66.3% / 0.541 |
| **Hybrid** (default) | **87.0% / 97.6% / 0.908** | **65.3% / 87.9% / 0.733** |

The hand-written queries mix navigational lookups, questions, phrases, acronyms, misspellings, accents, symbols
(C++, AT&T) and operator queries. Natural Questions are real Google queries with Wikipedia answers (KILT dev set).

The JavaScript port is checked against the Python engine: with the Python candidate limits it returns identical top 5
lists for all 300 parity queries.

## What it does

- **Keyword ranking** combines the signals a web search engine uses:
  - BM25 relevance
  - coverage: how many of your words match, with rare words counting more
  - closeness: how near together they appear
  - title and redirect matches
  - article importance, from how many other articles link to it

  Each result shows **why** it ranked: a coloured bar per signal, plus a "Missing:" line for words it didn't
  contain.
- **Meaning search.** `bge-small-en-v1.5` runs in the browser and embeds your query. The page compares it with
  precomputed vectors for every article's introduction, so *"animal that changes color to hide"* finds Camouflage,
  a word the query never uses.
- **Operators:** `"exact phrase"`, `-exclude`, `prefix*`, `title:word`.
- **Fixes:** "Did you mean" and automatic correction of misspellings.
- **A reader** that opens the matching passage in context.

## How it runs without a server

```
GitHub Pages (static files)                          your browser
───────────────────────────                          ────────────────────────────────────────────
data/index/db.000 …  SQLite: FTS5 index,       ◄──── SQLite compiled to WebAssembly (sql.js-httpvfs)
                     word counts, titles,              reads 4 KB pages with HTTP Range requests,
                     redirects, spelling               only the ones a search touches
data/text/000.bin …  compressed passages        ◄──── fetched in parallel (Range requests), inflated with
                                                       the built-in DecompressionStream
data/vectors.bin     int8 introduction vectors  ◄──── dot products against the query vector from
                                                       bge-small (transformers.js, ONNX, q8)
js/                  parser, ranking, snippets, spelling: a port of the Python engine
```

The keyword index is SQLite FTS5 with the Porter stemmer, built by the Python engine. The browser runs the same
SQLite, so the index is used unchanged. Words are even stemmed by asking FTS5 itself, through a temporary table,
so the browser and the index always agree.

Design notes from building it:
- The in-browser SQLite reads one page at a time. At about 40 ms per request, fetching 160 scattered passages
  through it took 10 s. Moving passage text into separately fetched files brought a first search to about 2 s.
  On the live site a typical search takes 0.4–2 s on first use, and repeats take milliseconds.
- Chrome queues concurrent requests to the same URL behind its cache entry, so the parallel fetches bypass the
  browser cache and the page keeps its own.
- Passage numbers are consecutive within an article. A small table of each article's first passage number lets the
  browser map a passage to its article without a database read.

## Run it locally

The search data isn't in git. It's a GitHub Release asset (`site-data.tar.gz`; the tag is in
`data-release.txt`). Unpack it into `data/`, then:

```
python tools/serve.py        # http://127.0.0.1:8000, answers Range requests like GitHub Pages
python tools/serve.py 8000 40   # adds 40 ms per request to feel real network latency
```

## Credits and licences

- **Code:** MIT ([LICENSE](LICENSE)).
- **Text:** Wikipedia, CC BY-SA 4.0. The changes made and the licence of the derived index are in
  [DATA-LICENSE.md](DATA-LICENSE.md).
- **Libraries:**
  - [sql.js-httpvfs](https://github.com/phiresky/sql.js-httpvfs) (Apache-2.0, vendored)
  - [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0, from jsDelivr)
  - [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5) (MIT, from Hugging Face)
