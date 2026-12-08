# Data licence

The text this demo searches comes from the **English Wikipedia** (snapshot of 25 August 2026, read from the Kiwix
`wikipedia_en_all_maxi_2026-08` archive). Wikipedia text is available under the
[Creative Commons Attribution-ShareAlike 4.0 licence](https://creativecommons.org/licenses/by-sa/4.0/).

**Attribution.** Every result links to its article on Wikipedia, where the full list of authors is in the
article's history.

**Changes made.**
- The article HTML was converted to plain text.
- References, navigation boxes, image captions, hatnotes and maintenance notices were removed.
- Infobox fields were turned into short "Label: value." sentences.
- The text was split into passages of about 160 words.
- Only the opening passages of the most-linked articles are included.

**Licence of the derived files.** The files published under `data/` are derived from that text and are shared
under the same licence, CC BY-SA 4.0:
- the keyword index (`index/`)
- the compressed passages (`text/`, `text.idx`)
- the article list (`articles.json`)
- the introduction vectors (`vectors.bin`)

The meaning model, [bge-small-en-v1.5](https://huggingface.co/BAAI/bge-small-en-v1.5) by BAAI (MIT licence), is
loaded from Hugging Face in its [ONNX conversion](https://huggingface.co/Xenova/bge-small-en-v1.5). It is not part
of this repository.
