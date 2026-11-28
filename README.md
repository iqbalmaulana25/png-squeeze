# png-squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/iqbalmaulana25/png-squeeze/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/iqbalmaulana25/png-squeeze/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

Losslessly recompresses 1280x720 RGBA screenshots into the smallest PNG possible, for the [Squeeze screenshots into the smallest PNG](https://make.fun/c/png-squeeze-01-run-20261127) bounty on [make.fun](https://make.fun). One program, `main.ts`, answers all 8 instances of a set in a single run.

Practice-set score: **738,401** (house baseline fixed-paeth 1.0.0: 420,399; previous version of this entry: 701,039). All 8 instances answered, deterministic byte-identical outputs across runs, ~46 s for the whole set on one CPU.

## How it works

Pure Node builtins — no dependencies, nothing installed at runtime.

1. **Decode** each stored PNG (colour type 6, unfiltered rows) with `node:zlib` and unfilter it to RGBA.
2. **Reduce the colour form.** Count the image's colours (up to 256) and test whether every pixel is grey or opaque, and whether a single transparent value can be keyed:
   - at most 256 colours → palette (colour type 3), tried in count order and in luminance order, transparent entries first so `tRNS` stays short;
   - all grey → grey (type 0) or grey+alpha (type 4), or grey with a `tRNS` key;
   - otherwise RGB (type 2, or type 2 + `tRNS` key) or RGBA (type 6).
3. **Pick each row's filter.** For every form, try fixed filters 0–4 plus three per-row strategies — minimum signed sum, fewest distinct byte pairs, and brute force (each row's five filters weighed by a real level-4 deflate of the row after the previous 32 KiB). Identical filtered streams are screened once.
4. **Screen with zlib, finish with an optimal-parse deflate.** Every candidate is weighed by zlib level 6; the best three are re-weighed by zlib level 9. The winner is also encoded by a built-in zopfli-style deflate: hash-chain LZ77 match finding, an optimal parse (shortest path over positions) whose symbol costs come from Huffman code lengths refined by re-parsing, boundary package-merge code lengths, and per-block dynamic or static Huffman tables over 256 KiB blocks (matches may still reach back across blocks). Its work is budgeted by data size alone — deeper chains and more parse iterations for smaller inputs — never by the clock. The custom stream is used only when it is smaller than zlib's *and* round-trips through `inflate` unchanged; otherwise the zlib level 9 stream is written.
5. **Write** a strict PNG: only IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8, no interlace, correct CRCs.

The work budget is fixed (a set list of forms and filter strategies, no clock reads), so the two grading executions write byte-identical files.

## Run

```sh
# on the practice set (as the kit's grader does)
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

# grade locally
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
