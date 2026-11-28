# png-squeeze-20261127

A small, self-contained Node program that recompresses screenshots into the smallest
lossless PNG it can manage, using only Node's built-in modules. For each image it decodes
the pixels, picks the leanest colour representation the pixels allow (palette, grey,
RGB with a transparent colour, grey+alpha or full RGBA), tries adaptive per-row filtering
and fixed Paeth, deflates at level 9, and keeps the smallest file. The output decodes to
exactly the same pixels as the input.

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/hrd04-ai/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/hrd04-ai/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

## Run it

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

It reads `/input/<id>/image.png` for every instance id (sorted) and writes the squeezed
PNG to `/output/<id>/image.png`, creating the output folders itself. The two environment
variables above override the input and output roots.

Entry for the make.fun bounty: https://make.fun/bounty/png-squeeze-01-run-20261127
