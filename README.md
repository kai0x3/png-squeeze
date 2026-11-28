# png-squeeze

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/kai0x3/png-squeeze/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/kai0x3/png-squeeze/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 screenshots into the
smallest possible PNG. Built for the make.fun bounty:
https://make.fun/c/png-squeeze-01-run-20261127

## How it works

`main.ts` (Node 22, no dependencies, plain JavaScript in a `.ts` file) reads
`/input/<id>/image.png` for `i001`–`i008` and writes
`/output/<id>/image.png`, creating the output directories. Everything is
deterministic: the same input always produces byte-identical output, with no
clock, no randomness, and fixed work budgets.

1. **Colour-type reduction.** Each screenshot is analysed and re-encoded in
   the cheapest faithful form: palette (colour type 3) when it uses at most
   256 colours, grey (type 0) for grey images, RGB (type 2) or RGBA (type 6)
   otherwise, with a `tRNS` transparency key when a single transparent colour
   can stand in for the alpha channel. Palette entries are ordered by
   frequency so the most common colours get the smallest indices.
2. **Per-row adaptive filtering.** For every colour form, several filter
   strategies are tried — no filter, Sub, Up, Paeth, minimum-sum-of-residuals,
   a paired-row heuristic, and a per-row brute-force choice scored by a
   small zlib pass — and the smallest (by zlib level 6 plus chunk overhead)
   wins. Unfiltered rows often win on flat and rich captures, where filtering
   would break the long exact row repeats the compressor exploits.
3. **A strong DEFLATE of its own.** The final stream is produced by a
   from-scratch optimal-parsing LZ77 + dynamic-Huffman compressor
   (zopfli-style): hash-chain longest-match search, a shortest-path dynamic
   programming parse run twice (fixed-Huffman costs, then refined dynamic
   costs), dynamic vs fixed vs stored block choice by exact bit estimate,
   and optimal length-limited Huffman codes. No part of the pipeline relies
   on Node's zlib for the final bytes; zlib is used only to screen filter
   candidates.

## Practice-set results

Scored with the kit's scorer on the practice set (8 instances, 1280×720):

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat | 12,534 | 716.5 |
| i002 | rich | 51,192 | 713.5 |
| i003 | alpha | 101,629 | 705.4 |
| i004 | grey | 100,687 | 726.0 |
| i005 | flat | 17,128 | 721.7 |
| i006 | rich | 174,612 | 705.1 |
| i007 | alpha | 62,062 | 689.7 |
| i008 | grey | 24,923 | 713.5 |

**Total score: 711,424 / 1,000,000** (mean 711.4 per instance). The house
baseline (fixed-paeth 1.0.0) scores 420,399 on the same set. All 8 answers
are exact (lossless) and pass the kit checker. One run takes ~49 s for all
8 instances (limit 60 s), and two runs write identical bytes.

## Run it

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`
(`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the directories for
local testing). Only Node's built-in modules are used.
