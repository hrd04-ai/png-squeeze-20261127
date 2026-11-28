// png-squeeze entry: recompress each input screenshot into the smallest lossless PNG we can
// produce with Node's built-in zlib. For every image we decode it to RGBA, look at what the
// pixels allow (palette, grey, RGB+tRNS, ...), build a few candidate sample streams, filter
// each one every way that might win, rank the results with fast trial deflates, spend the
// expensive level-9 deflates on the finalists, and keep the smallest complete file.
//
// Run: node main.ts   (reads /input/<id>/image.png, writes /output/<id>/image.png;
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the roots.)

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants as ZC } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32 (PNG polynomial)

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf, from, to) {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- PNG decoding (8-bit, non-interlaced)

const CHANNEL_COUNT = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left, up, upLeft) {
  const est = left + up - upLeft;
  const dLeft = Math.abs(est - left);
  const dUp = Math.abs(est - up);
  const dUpLeft = Math.abs(est - upLeft);
  if (dLeft <= dUp && dLeft <= dUpLeft) return left;
  return dUp <= dUpLeft ? up : upLeft;
}

// Undo the per-row filters in place on the inflated scanline buffer; returns the sample bytes.
function unfilterRows(raw, width, height, bytesPerPixel) {
  const rowBytes = width * bytesPerPixel;
  const out = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const kind = raw[y * (rowBytes + 1)];
    const srcOff = y * (rowBytes + 1) + 1;
    const dstOff = y * rowBytes;
    const upOff = dstOff - rowBytes;
    if (kind === 0) {
      out.set(raw.subarray(srcOff, srcOff + rowBytes), dstOff);
    } else if (kind === 1) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bytesPerPixel ? out[dstOff + i - bytesPerPixel] : 0;
        out[dstOff + i] = (raw[srcOff + i] + left) & 0xff;
      }
    } else if (kind === 2) {
      for (let i = 0; i < rowBytes; i++) {
        const up = y > 0 ? out[upOff + i] : 0;
        out[dstOff + i] = (raw[srcOff + i] + up) & 0xff;
      }
    } else if (kind === 3) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bytesPerPixel ? out[dstOff + i - bytesPerPixel] : 0;
        const up = y > 0 ? out[upOff + i] : 0;
        out[dstOff + i] = (raw[srcOff + i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (kind === 4) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bytesPerPixel ? out[dstOff + i - bytesPerPixel] : 0;
        const up = y > 0 ? out[upOff + i] : 0;
        const upLeft = y > 0 && i >= bytesPerPixel ? out[upOff + i - bytesPerPixel] : 0;
        out[dstOff + i] = (raw[srcOff + i] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new Error('unknown filter type ' + kind);
    }
  }
  return out;
}

// Decode a PNG file to { width, height, rgba } with 4 bytes per pixel, top row first.
function decodeToRgba(fileBytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (fileBytes[i] !== sig[i]) throw new Error('not a PNG file');
  }
  const view = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let transparency = null;
  const idatParts = [];
  let pos = 8;
  while (pos + 8 <= fileBytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(fileBytes[pos + 4], fileBytes[pos + 5], fileBytes[pos + 6], fileBytes[pos + 7]);
    const data = fileBytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      if (data[8] !== 8) throw new Error('only 8-bit PNGs are expected');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNGs are not expected');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      transparency = data;
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const bpp = CHANNEL_COUNT[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  const inflated = inflateSync(Buffer.concat(idatParts));
  const samples = unfilterRows(inflated, width, height, bpp);
  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const keyR = transparency ? transparency[1] : -1;
    const keyG = transparency ? transparency[3] : -1;
    const keyB = transparency ? transparency[5] : -1;
    for (let i = 0; i < pixelCount; i++) {
      const s = i * 3;
      const d = i * 4;
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = samples[s] === keyR && samples[s + 1] === keyG && samples[s + 2] === keyB ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = transparency ? transparency[1] : -1;
    for (let i = 0; i < pixelCount; i++) {
      const g = samples[i];
      const d = i * 4;
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0; i < pixelCount; i++) {
      const s = i * 2;
      const d = i * 4;
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // colour type 3: samples are palette indices
    for (let i = 0; i < pixelCount; i++) {
      const idx = samples[i];
      const d = i * 4;
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = transparency && idx < transparency.length ? transparency[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- pixel analysis

// Walk the RGBA buffer once and collect everything the candidate builder needs.
function analysePixels(rgba) {
  const counts = new Map(); // packed RGBA -> frequency
  let greyOnly = true;
  let fullyOpaque = true;
  // tRNS trick bookkeeping: all alpha=0 pixels must share one RGB, everything else alpha=255.
  let transparentRgb = -1;
  let trnsPossible = true;
  const total = rgba.length / 4;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    const packed = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    counts.set(packed, (counts.get(packed) || 0) + 1);
    if (r !== g || g !== b) greyOnly = false;
    if (a !== 255) {
      fullyOpaque = false;
      if (a === 0) {
        const rgb = (r << 16) | (g << 8) | b;
        if (transparentRgb === -1) transparentRgb = rgb;
        else if (transparentRgb !== rgb) trnsPossible = false;
      } else {
        trnsPossible = false;
      }
    }
  }
  if (transparentRgb === -1) trnsPossible = false; // no transparent pixel at all
  return { counts, greyOnly, fullyOpaque, trnsPossible, transparentRgb };
}

// ---------------------------------------------------------------- candidate sample streams

function buildPaletteCandidate(rgba, counts, ordering) {
  const entries = [...counts.entries()].map(([packed, freq]) => ({
    r: (packed >>> 24) & 0xff,
    g: (packed >>> 16) & 0xff,
    b: (packed >>> 8) & 0xff,
    a: packed & 0xff,
    freq,
    packed,
  }));
  if (ordering === 'frequency') {
    entries.sort((x, y) => y.freq - x.freq || x.packed - y.packed);
  } else {
    // luminance order: nearby shades get nearby indices, which filters and deflate like.
    const lum = (e) => 299 * e.r + 587 * e.g + 114 * e.b;
    entries.sort((x, y) => lum(x) - lum(y) || x.packed - y.packed);
  }
  const indexOf = new Map();
  entries.forEach((e, i) => indexOf.set(e.packed, i));
  const samples = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < samples.length; i++) {
    const o = i * 4;
    const packed = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
    samples[i] = indexOf.get(packed);
  }
  const paletteBytes = new Uint8Array(entries.length * 3);
  entries.forEach((e, i) => {
    paletteBytes[i * 3] = e.r;
    paletteBytes[i * 3 + 1] = e.g;
    paletteBytes[i * 3 + 2] = e.b;
  });
  // tRNS carries one alpha per palette entry; trailing opaque entries can be left off.
  let lastNonOpaque = -1;
  entries.forEach((e, i) => {
    if (e.a !== 255) lastNonOpaque = i;
  });
  let trnsBytes = null;
  if (lastNonOpaque >= 0) {
    trnsBytes = new Uint8Array(lastNonOpaque + 1);
    for (let i = 0; i <= lastNonOpaque; i++) trnsBytes[i] = entries[i].a;
  }
  return { colourType: 3, bpp: 1, samples, paletteBytes, trnsBytes };
}

function buildCandidates(rgba, width, height, info) {
  const list = [];
  const pixelCount = width * height;
  if (info.counts.size <= 256) {
    list.push(buildPaletteCandidate(rgba, info.counts, 'frequency'));
    list.push(buildPaletteCandidate(rgba, info.counts, 'luminance'));
  }
  if (info.greyOnly && info.fullyOpaque) {
    const samples = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) samples[i] = rgba[i * 4];
    list.push({ colourType: 0, bpp: 1, samples, paletteBytes: null, trnsBytes: null });
  } else if (info.greyOnly && info.trnsPossible) {
    const samples = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) samples[i] = rgba[i * 4];
    const trnsBytes = new Uint8Array([0, (info.transparentRgb >> 16) & 0xff]);
    list.push({ colourType: 0, bpp: 1, samples, paletteBytes: null, trnsBytes });
  } else if (info.greyOnly) {
    const samples = new Uint8Array(pixelCount * 2);
    for (let i = 0; i < pixelCount; i++) {
      samples[i * 2] = rgba[i * 4];
      samples[i * 2 + 1] = rgba[i * 4 + 3];
    }
    list.push({ colourType: 4, bpp: 2, samples, paletteBytes: null, trnsBytes: null });
  }
  if (!info.greyOnly && info.fullyOpaque) {
    const samples = new Uint8Array(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    list.push({ colourType: 2, bpp: 3, samples, paletteBytes: null, trnsBytes: null });
  } else if (!info.greyOnly && info.trnsPossible) {
    const samples = new Uint8Array(pixelCount * 3);
    for (let i = 0; i < pixelCount; i++) {
      samples[i * 3] = rgba[i * 4];
      samples[i * 3 + 1] = rgba[i * 4 + 1];
      samples[i * 3 + 2] = rgba[i * 4 + 2];
    }
    const trnsBytes = new Uint8Array([
      0, (info.transparentRgb >> 16) & 0xff,
      0, (info.transparentRgb >> 8) & 0xff,
      0, info.transparentRgb & 0xff,
    ]);
    list.push({ colourType: 2, bpp: 3, samples, paletteBytes: null, trnsBytes });
  } else if (!info.greyOnly) {
    list.push({ colourType: 6, bpp: 4, samples: rgba, paletteBytes: null, trnsBytes: null });
  }
  if (list.length === 0) {
    list.push({ colourType: 6, bpp: 4, samples: rgba, paletteBytes: null, trnsBytes: null });
  }
  return list;
}

// ---------------------------------------------------------------- filtering

// Filter one row with the given type into `out` (length = rowBytes).
function filterOneRow(kind, row, rowAbove, bpp, out) {
  const n = row.length;
  if (kind === 0) {
    out.set(row);
  } else if (kind === 1) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 0xff;
  } else if (kind === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - (rowAbove ? rowAbove[i] : 0)) & 0xff;
  } else if (kind === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = rowAbove ? rowAbove[i] : 0;
      out[i] = (row[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = rowAbove ? rowAbove[i] : 0;
      const upLeft = rowAbove && i >= bpp ? rowAbove[i - bpp] : 0;
      out[i] = (row[i] - paethPredictor(left, up, upLeft)) & 0xff;
    }
  }
}

// Row-cost heuristics for adaptive filter choice. Each scores one filtered row; lower wins.
function signedByteCost(row) {
  // Bytes read as signed values, summed absolutely (the classic MSAD heuristic).
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

const ENTROPY_FREQ = new Int32Array(256);

function entropyCost(row) {
  // Order-0 entropy of the filtered bytes, in bits for the whole row.
  ENTROPY_FREQ.fill(0);
  for (let i = 0; i < row.length; i++) ENTROPY_FREQ[row[i]]++;
  let bits = 0;
  const n = row.length;
  for (let i = 0; i < 256; i++) {
    const f = ENTROPY_FREQ[i];
    if (f !== 0) bits -= f * Math.log2(f / n);
  }
  return bits;
}

function deltaEntropyCost(row) {
  // Entropy of the byte-to-byte differences inside the filtered row; rewards rows whose
  // filtered bytes drift slowly, which deflate's matches like.
  ENTROPY_FREQ.fill(0);
  for (let i = 1; i < row.length; i++) ENTROPY_FREQ[(row[i] - row[i - 1]) & 0xff]++;
  let bits = 0;
  const n = row.length - 1;
  for (let i = 0; i < 256; i++) {
    const f = ENTROPY_FREQ[i];
    if (f !== 0) bits -= f * Math.log2(f / n);
  }
  return bits;
}

const ADAPTIVE_COSTS = [
  ['msad', signedByteCost],
  ['entropy', entropyCost],
  ['delta-entropy', deltaEntropyCost],
];

// A second-round adaptive variant: score each row's filtered bytes with the *global*
// byte frequencies of the locally-entropy-chosen stream, instead of the row's own.
// Rows then prefer filters whose output bytes are common across the whole image,
// which is what deflate's Huffman table rewards.
function buildGlobalEntropyVariant(samples, width, height, bpp, referenceData) {
  const rowBytes = width * bpp;
  const freq = new Float64Array(256);
  for (let y = 0; y < height; y++) {
    const base = y * (rowBytes + 1) + 1;
    for (let i = 0; i < rowBytes; i++) freq[referenceData[base + i]]++;
  }
  const total = width * height * bpp;
  const byteCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) byteCost[i] = -Math.log2((freq[i] + 1) / (total + 256));
  const data = new Uint8Array(height * (rowBytes + 1));
  const scratch = [new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes)];
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const above = y === 0 ? null : samples.subarray((y - 1) * rowBytes, y * rowBytes);
    const dst = y * (rowBytes + 1);
    let bestKind = 0;
    let bestCost = Infinity;
    for (let kind = 0; kind < 5; kind++) {
      filterOneRow(kind, row, above, bpp, scratch[kind]);
      let cost = 0;
      const filteredRow = scratch[kind];
      for (let i = 0; i < rowBytes; i++) cost += byteCost[filteredRow[i]];
      if (cost < bestCost) {
        bestCost = cost;
        bestKind = kind;
      }
    }
    data[dst] = bestKind;
    data.set(scratch[bestKind], dst + 1);
  }
  return { name: 'adaptive-global-entropy', data };
}

// Build every filtered variant of a sample stream in one pass over the rows: the five
// fixed-filter streams plus one adaptive stream per cost heuristic. On synthetic
// screenshots the unfiltered stream often wins outright (whole rows repeat verbatim),
// so no variant is assumed better in advance; the caller ranks them by trial deflate.
function buildFilteredVariants(samples, width, height, bpp) {
  const rowBytes = width * bpp;
  const variants = [];
  for (let kind = 0; kind < 5; kind++) {
    variants.push({ name: 'fixed-' + kind, data: new Uint8Array(height * (rowBytes + 1)) });
  }
  for (const [name] of ADAPTIVE_COSTS) {
    variants.push({ name: 'adaptive-' + name, data: new Uint8Array(height * (rowBytes + 1)) });
  }
  const scratch = [new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes)];
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const above = y === 0 ? null : samples.subarray((y - 1) * rowBytes, y * rowBytes);
    const dst = y * (rowBytes + 1);
    for (let kind = 0; kind < 5; kind++) {
      filterOneRow(kind, row, above, bpp, scratch[kind]);
      const fixed = variants[kind].data;
      fixed[dst] = kind;
      fixed.set(scratch[kind], dst + 1);
    }
    for (let a = 0; a < ADAPTIVE_COSTS.length; a++) {
      const costFn = ADAPTIVE_COSTS[a][1];
      let bestKind = 0;
      let bestCost = Infinity;
      for (let kind = 0; kind < 5; kind++) {
        const cost = costFn(scratch[kind]);
        if (cost < bestCost) {
          bestCost = cost;
          bestKind = kind;
        }
      }
      const adaptive = variants[5 + a].data;
      adaptive[dst] = bestKind;
      adaptive.set(scratch[bestKind], dst + 1);
    }
  }
  return variants;
}

// ---------------------------------------------------------------- PNG writing

function writeChunk(parts, type, data) {
  const header = new Uint8Array(8);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) header[4 + i] = type.charCodeAt(i);
  parts.push(header, data);
  // CRC covers the type bytes plus the data.
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(header.subarray(4), 0);
  crcInput.set(data, 4);
  const crcBytes = new Uint8Array(4);
  new DataView(crcBytes.buffer).setUint32(0, crc32(crcInput, 0, crcInput.length));
  parts.push(crcBytes);
}

function assemblePng(width, height, candidate, compressedIdat) {
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = candidate.colourType;
  writeChunk(parts, 'IHDR', ihdr);
  if (candidate.paletteBytes) writeChunk(parts, 'PLTE', candidate.paletteBytes);
  if (candidate.trnsBytes) writeChunk(parts, 'tRNS', candidate.trnsBytes);
  writeChunk(parts, 'IDAT', compressedIdat);
  writeChunk(parts, 'IEND', new Uint8Array(0));
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

// ---------------------------------------------------------------- per-image squeeze

function squeezeImage(fileBytes) {
  const { width, height, rgba } = decodeToRgba(fileBytes);
  const info = analysePixels(rgba);
  const candidates = buildCandidates(rgba, width, height, info);

  // Phase 1: build every filtered variant of every candidate and rank them with a fast
  // level-6 deflate. The level-6 results are valid PNGs themselves, so the best of them
  // is kept as the fallback answer.
  const ranked = [];
  let bestPng = null;
  for (const candidate of candidates) {
    const variants = buildFilteredVariants(candidate.samples, width, height, candidate.bpp);
    const entropyVariant = variants.find((v) => v.name === 'adaptive-entropy');
    variants.push(buildGlobalEntropyVariant(candidate.samples, width, height, candidate.bpp, entropyVariant.data));
    for (const variant of variants) {
      const compressed = deflateSync(variant.data, { level: 6 });
      const png = assemblePng(width, height, candidate, compressed);
      ranked.push({ candidate, filtered: variant.data, trialSize: png.length });
      if (bestPng === null || png.length < bestPng.length) bestPng = png;
    }
  }
  ranked.sort((a, b) => a.trialSize - b.trialSize);

  // Phase 2: spend the expensive level-9 deflates on the few streams that ranked best.
  // (Measured on the practice set: memLevel 8 beats 9, and the Z_FILTERED strategy wins
  // on some streams, so both get a shot; one memLevel-9 shot on the leader for luck.)
  const finalists = ranked.slice(0, 4);
  const finalShots = [];
  for (const f of finalists) finalShots.push({ entry: f, opts: { level: 9 } });
  for (const f of finalists.slice(0, 2)) finalShots.push({ entry: f, opts: { level: 9, strategy: ZC.Z_FILTERED } });
  if (finalists.length > 0) finalShots.push({ entry: finalists[0], opts: { level: 9, memLevel: 9 } });

  for (const shot of finalShots) {
    const compressed = deflateSync(shot.entry.filtered, shot.opts);
    const png = assemblePng(width, height, shot.entry.candidate, compressed);
    if (png.length < bestPng.length) bestPng = png;
  }
  return bestPng;
}

// ---------------------------------------------------------------- main loop

const inputRoot = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputRoot = process.env.MAKEFUN_OUTPUT_DIR || '/output';

const ids = readdirSync(inputRoot).sort();
for (const id of ids) {
  const source = readFileSync(join(inputRoot, id, 'image.png'));
  const squeezed = squeezeImage(source);
  mkdirSync(join(outputRoot, id), { recursive: true });
  writeFileSync(join(outputRoot, id, 'image.png'), squeezed);
}
