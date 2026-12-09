# Wiki Search

Ranked search over the 50,000 most-linked English Wikipedia articles, running in the browser.
**Live: [andrewjb541.github.io/Wiki-Search-demo](https://andrewjb541.github.io/Wiki-Search-demo/)**

This is a public slice of an offline search engine for all of English Wikipedia (7.2 million articles, 43 million
passages). The engine is written in Python. This repository holds the browser port of its query side, plus the
static files it reads: the opening five passages of each article, about 330 MB.

## Ranking

Keyword scoring combines six signals:
- BM25
- the share of query words a passage contains, with rarer words weighted higher
- the length of the shortest span holding all matched words
- matches in the title or a redirect
- the number of articles linking to the page

Hybrid mode adds the cosine similarity between the query and each article's introduction, using
[bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5). The model runs on the device through
transformers.js. Every result can show its score broken down by signal.

The query syntax supports `"exact phrase"`, `-exclude`, `prefix*` and `title:word`. Words that appear nowhere in the
index are corrected automatically, and rare ones get a suggestion.

Accuracy is measured in the browser on the 1,085 test queries whose answer is in the slice. "First" is the share
with the right article at rank 1; MRR is over the top 10.

| Mode | Hand-written (123): first / top 10 / MRR | Natural Questions (962): first / top 10 / MRR |
|---|---|---|
| Keywords | 75.6% / 92.7% / 0.818 | 47.0% / 66.3% / 0.541 |
| Hybrid | 87.0% / 97.6% / 0.908 | 65.3% / 87.9% / 0.733 |

The hand-written set covers:
- lookups by name
- questions
- phrases
- acronyms
- misspellings
- accents
- symbols (C++, AT&T)
- queries with operators

Natural Questions are real search queries with Wikipedia answers, from the KILT dev set. With the Python engine's
candidate limits, the JavaScript port returns the same top five as the Python engine for all 300 parity queries.

## How it works without a server

```
GitHub Pages                                        browser
data/index/db.NNN   SQLite: FTS5 index, word       sql.js-httpvfs (SQLite in WebAssembly) reads
                    counts, titles, redirects,     4 KB pages with HTTP Range requests, only the
                    spelling                       pages a query touches
data/text/NNN.bin   deflated passages              fetched in parallel by Range, inflated with
                                                   DecompressionStream
data/vectors.bin    int8 introduction vectors      dot products against the query embedding
js/                 parser, scoring, snippets, spelling, ported from the Python engine
```

The keyword index is the Python engine's SQLite FTS5 index with the Porter stemmer, used unchanged. Query words are
stemmed by FTS5 itself through a temporary table, so the browser and the index can't disagree.

Three things measurement changed:
- The in-browser SQLite reads one page per request. At 40 ms of latency, loading 160 scattered passages through it
  took 10 s, so passage text moved to separately fetched files: about 2 s for a first search, milliseconds for
  repeats.
- Chrome serializes concurrent requests for the same URL behind its cache entry. Passage fetches use
  `cache: "no-store"`, and the page keeps its own cache.
- Passages are numbered consecutively within an article. A list of each article's first passage maps a passage to
  its article without a database read.

## Running it locally

The data is a release asset, `site-data.tar.gz`; `data-release.txt` names the tag. Unpack it into `data/`, then:

```
python tools/serve.py            # http://127.0.0.1:8000, answers Range requests as Pages does
python tools/serve.py 8000 40    # adds 40 ms to each request
```

## Licences

- The code is MIT ([LICENSE](LICENSE)).
- The Wikipedia text and the files derived from it are CC BY-SA 4.0; [DATA-LICENSE.md](DATA-LICENSE.md) lists the
  changes made.
- [sql.js-httpvfs](https://github.com/phiresky/sql.js-httpvfs) is vendored under Apache-2.0.
- [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) and the model weights (MIT) load
  from their CDNs.
