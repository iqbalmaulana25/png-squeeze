// png-squeeze: losslessly recompress 1280x720 RGBA screenshots into the smallest
// PNG we can, in one deterministic run over a set of 8. Pure Node builtins.
// Strategy: reduce the colour form (palette / grey / RGB / RGBA, plus a tRNS
// key when the image has a single transparent value), pick each row's filter
// by a cheap cost model or by brute force with the real compressor, screen
// every candidate with zlib level 6, then encode the best candidate with a
// built-in optimal-parse deflate (zopfli-style: hash-chain LZ77, a Huffman
// cost model refined by re-parsing, per-block dynamic or static tables in
// 256 KiB blocks) and keep whichever of that and zlib level 9 is smaller.
// The custom stream is trusted only when it round-trips through inflate.
// Deterministic: fixed work, no clock, no randomness, no environment reads
// that could change the output.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const Z6 = { level: 6, memLevel: 8 };
const Z9 = { level: 9, memLevel: 9 };

/* ---------------- CRC-32 (PNG) ---------------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ---------------- PNG decode (to RGBA) ---------------- */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 0;
  let palette = null, trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG (depth/interlace)');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('unsupported colour type ' + colourType);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    else throw new Error('unexpected chunk ' + type);
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('bad IDAT length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

/* ---------------- PNG encode ---------------- */
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ---------------- image analysis ---------------- */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/* ---------------- row filters ---------------- */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
/** Filtered data for one form under one strategy.
 *  Strategies: 0..4 fixed, 'minsum', 'pairs', 'brute' (per-row, real deflate cost). */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const pairsOf = (row) => {
    let n = 0;
    stamp++;
    for (let i = 1; i < row.length; i++) {
      const pair = (row[i - 1] << 8) | row[i];
      if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
    }
    return n;
  };
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1));
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/* ---------------- per-image compression ---------------- */
const FILTERS = {
  palette: [0, 'minsum'],
  channels: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
};
/** Cheap content hash (FNV-1a) to spot identical filtered streams. */
function contentHash(data) {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  const screened = [];
  for (const form of forms) {
    const strategies = form.colourType === 3 ? FILTERS.palette : FILTERS.channels;
    const seen = new Map();
    for (const choice of strategies) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      // Different strategies often pick the same filter for every row (for
      // example minsum collapsing to filter 0 on flat images): screening the
      // same bytes twice only burns time, so reuse the earlier score.
      const key = data.length + ':' + contentHash(data);
      const prev = seen.get(key);
      if (prev !== undefined && prev.data.length === data.length && prev.data.equals(data)) {
        screened.push({ form, data: prev.data, z6: prev.z6 });
        continue;
      }
      const z6 = deflateSync(data, Z6).length + chunkBytes(form);
      seen.set(key, { data, z6 });
      screened.push({ form, data, z6 });
    }
  }
  screened.sort((a, b) => a.z6 - b.z6);
  const finalists = screened.slice(0, 3);
  let best = null;
  for (const c of finalists) {
    const z9 = deflateSync(c.data, Z9);
    const total = z9.length + chunkBytes(c.form) + 57;
    if (best === null || total < best.total) best = { form: c.form, zlib: z9, total };
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}



/* ---------------- optimal-parse deflate (zopfli-lite) ---------------- */
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const LEN_SLOT = new Int16Array(259);
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = LEN_BASE[s]; l <= hi; l++) LEN_SLOT[l] = s;
}
const DIST_SLOT = new Int16Array(32769);
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) DIST_SLOT[d] = s;
}
function candidateLengths(L, out) {
  let n = 0;
  out[n++] = L;
  for (let s = 28; s >= 0; s--) {
    const b = LEN_BASE[s];
    if (b < L && b >= 3) out[n++] = b;
  }
  return n;
}

/* ---------- Huffman code lengths via boundary package-merge ---------- */
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  let items = syms.map((s) => ({ w: freq[s], syms: [s] }));
  const counts = new Int32Array(n);
  for (let level = 0; level < maxBits - 1; level++) {
    const packaged = [];
    for (let i = 0; i + 1 < items.length; i += 2) {
      packaged.push({ w: items[i].w + items[i + 1].w, syms: items[i].syms.concat(items[i + 1].syms) });
    }
    const leaves = syms.map((s) => ({ w: freq[s], syms: [s] }));
    const merged = [];
    let a = 0, b = 0;
    while (a < packaged.length || b < leaves.length) {
      if (b >= leaves.length || (a < packaged.length && packaged[a].w <= leaves[b].w)) merged.push(packaged[a++]);
      else merged.push(leaves[b++]);
    }
    items = merged;
  }
  const take = 2 * syms.length - 2;
  for (let i = 0; i < Math.min(take, items.length); i++) {
    for (const s of items[i].syms) counts[s]++;
  }
  for (const s of syms) lengths[s] = counts[s];
  return lengths;
}

/* ---------- LZ77 match finding (hash chains) ---------- */
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
function hash3(data, i) {
  return ((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 0x9e3779b1 >>> (32 - HASH_BITS) & (HASH_SIZE - 1);
}
function findMatches(data, maxChain) {
  const n = data.length;
  const longestLen = new Int32Array(n);
  const longestDist = new Int32Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let bestLen = 0, bestDist = 0;
    if (i + 2 < n) {
      const h = hash3(data, i);
      let cand = head[h];
      let chain = maxChain;
      const maxLen = Math.min(258, n - i);
      while (cand !== -1 && chain-- > 0) {
        const dist = i - cand;
        if (dist > 32768) break;
        if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
          let l = 0;
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
          if (l >= 3 && l > bestLen) {
            bestLen = l; bestDist = dist;
            if (l >= 258 || l >= maxLen) break;
          }
        }
        cand = prev[cand];
      }
      prev[i] = head[h];
      head[h] = i;
    }
    longestLen[i] = bestLen;
    longestDist[i] = bestDist;
  }
  return { longestLen, longestDist };
}

/* ---------- parses over a range [start, end) ---------- */
function greedyStats(data, longestLen, longestDist, start, end) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  let i = start;
  while (i < end) {
    const L = Math.min(longestLen[i], end - i);
    if (L >= 3) {
      if (i + 1 < end && Math.min(longestLen[i + 1], end - i - 1) > L) { litFreq[data[i]]++; i++; continue; }
      litFreq[257 + LEN_SLOT[L]]++;
      distFreq[DIST_SLOT[longestDist[i]]]++;
      i += L;
    } else { litFreq[data[i]]++; i++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

const candBuf = new Int32Array(32);
function optimalParse(data, longestLen, longestDist, litCost, distCost, start, end) {
  const n = end - start;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n);
  cost[n] = 0;
  for (let i = end - 1; i >= start; i--) {
    const li = i - start;
    let best = litCost[data[i]] + cost[li + 1];
    let bestL = 1;
    const L = Math.min(longestLen[i], end - i);
    if (L >= 3) {
      const dslot = DIST_SLOT[longestDist[i]];
      const dc = distCost[dslot] + DIST_EXTRA[dslot];
      const cnt = candidateLengths(L, candBuf);
      for (let k = 0; k < cnt; k++) {
        const len = candBuf[k];
        const slot = LEN_SLOT[len];
        const c = litCost[257 + slot] + LEN_EXTRA[slot] + dc + cost[li + len];
        if (c < best) { best = c; bestL = len; }
      }
    }
    cost[li] = best;
    choiceLen[li] = bestL;
  }
  const tokens = [];
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  let i = start;
  while (i < end) {
    const L = choiceLen[i - start];
    if (L === 1) { tokens.push(data[i]); litFreq[data[i]]++; i++; }
    else {
      tokens.push(257 + LEN_SLOT[L], L, longestDist[i]);
      litFreq[257 + LEN_SLOT[L]]++;
      distFreq[DIST_SLOT[longestDist[i]]]++;
      i += L;
    }
  }
  litFreq[256] = 1;
  return { tokens, litFreq, distFreq };
}

/* ---------- bit writer / emitter ---------- */
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; this.totalBits = 0; }
  bits(value, count) {
    this.totalBits += count;
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}
function canonicalCodes(lengths) {
  const maxBits = Math.max(...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s] > 0) codes[s] = nextCode[lengths[s]]++;
  return codes;
}
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function tokenBits(tokens, litLen, distLen) {
  let bits = litLen[256];
  for (let t = 0; t < tokens.length; t++) {
    const s = tokens[t];
    bits += litLen[s];
    if (s >= 257) {
      const len = tokens[++t];
      const dist = tokens[++t];
      bits += LEN_EXTRA[LEN_SLOT[len]] + distLen[DIST_SLOT[dist]] + DIST_EXTRA[DIST_SLOT[dist]];
    }
  }
  return bits;
}
function writeTokens(w, tokens, litCode, litLen, distCode, distLen) {
  for (let t = 0; t < tokens.length; t++) {
    const s = tokens[t];
    w.bits(reverseBits(litCode[s], litLen[s]), litLen[s]);
    if (s >= 257) {
      const len = tokens[++t];
      const dist = tokens[++t];
      const slot = LEN_SLOT[len];
      if (LEN_EXTRA[slot] > 0) w.bits(len - LEN_BASE[slot], LEN_EXTRA[slot]);
      const dslot = DIST_SLOT[dist];
      w.bits(reverseBits(distCode[dslot], distLen[dslot]), distLen[dslot]);
      if (DIST_EXTRA[dslot] > 0) w.bits(dist - DIST_BASE[dslot], DIST_EXTRA[dslot]);
    }
  }
  w.bits(reverseBits(litCode[256], litLen[256]), litLen[256]);
}

/** Build the dynamic-header plan (RLE + CL table) for given lit/dist lengths. */
function dynamicPlan(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const rle = [];
  for (let i = 0; i < seq.length;) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) { const r = Math.min(run, 138); rle.push(18, r - 11); run -= r; }
      while (run >= 3) { const r = Math.min(run, 10); rle.push(17, r - 3); run -= r; }
      while (run-- > 0) rle.push(0);
    } else {
      rle.push(v);
      run--;
      while (run >= 3) { const r = Math.min(run, 6); rle.push(16, r - 3); run -= r; }
      while (run-- > 0) rle.push(v);
    }
  }
  const clFreq = new Float64Array(19);
  for (let i = 0; i < rle.length; i++) { clFreq[rle[i]]++; if (rle[i] >= 16) i++; }
  const clLen = codeLengths(clFreq, 7);
  const usedCl = [];
  for (let i = 0; i < 19; i++) if (clLen[i] > 0) usedCl.push(i);
  if (usedCl.length === 1) clLen[usedCl[0] === 0 ? 1 : 0] = 1;
  let hclen = 19;
  while (hclen > 4 && clLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let i = 0; i < rle.length; i++) {
    const s = rle[i];
    headerBits += clLen[s];
    if (s === 16) { headerBits += 2; i++; }
    else if (s === 17) { headerBits += 3; i++; }
    else if (s === 18) { headerBits += 7; i++; }
  }
  return { hlit, hdist, rle, clLen, hclen, headerBits };
}
function emitDynamicBlock(w, tokens, litLen, distLen, isFinal) {
  const plan = dynamicPlan(litLen, distLen);
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const clCode = canonicalCodes(plan.clLen);
  w.bits(isFinal ? 1 : 0, 1);
  w.bits(2, 2);
  w.bits(plan.hlit - 257, 5);
  w.bits(plan.hdist - 1, 5);
  w.bits(plan.hclen - 4, 4);
  for (let i = 0; i < plan.hclen; i++) w.bits(plan.clLen[CLEN_ORDER[i]], 3);
  for (let i = 0; i < plan.rle.length; i++) {
    const s = plan.rle[i];
    w.bits(reverseBits(clCode[s], plan.clLen[s]), plan.clLen[s]);
    if (s === 16) w.bits(plan.rle[++i], 2);
    else if (s === 17) w.bits(plan.rle[++i], 3);
    else if (s === 18) w.bits(plan.rle[++i], 7);
  }
  writeTokens(w, tokens, litCode, litLen, distCode, distLen);
}

const STATIC_LIT = (() => {
  const L = new Int32Array(288);
  for (let i = 0; i <= 143; i++) L[i] = 8;
  for (let i = 144; i <= 255; i++) L[i] = 9;
  for (let i = 256; i <= 279; i++) L[i] = 7;
  for (let i = 280; i <= 287; i++) L[i] = 8;
  return L;
})();
const STATIC_DIST = new Int32Array(30).fill(5);
const STATIC_LIT_CODE = canonicalCodes(STATIC_LIT);
const STATIC_DIST_CODE = canonicalCodes(STATIC_DIST);
function emitStaticBlock(w, tokens, isFinal) {
  w.bits(isFinal ? 1 : 0, 1);
  w.bits(1, 2);
  writeTokens(w, tokens, STATIC_LIT_CODE, STATIC_LIT, STATIC_DIST_CODE, STATIC_DIST);
}

function costsFromLengths(lengths) {
  const out = new Float64Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) out[i] = lengths[i] > 0 ? lengths[i] : 15;
  return out;
}
function fixDistLengths(distLen) {
  const used = [];
  for (let i = 0; i < 30; i++) if (distLen[i] > 0) used.push(i);
  if (used.length === 1) distLen[used[0] === 0 ? 1 : 0] = 1;
  return distLen;
}

/** Encode one segment [start,end) into the shared writer as a single block. */
function encodeSegment(w, data, longestLen, longestDist, start, end, iterations, isFinal) {
  let stats = greedyStats(data, longestLen, longestDist, start, end);
  let parsed = null;
  for (let iter = 0; iter < iterations; iter++) {
    const litLen = codeLengths(stats.litFreq, 15);
    const distLen = fixDistLengths(codeLengths(stats.distFreq, 15));
    parsed = optimalParse(data, longestLen, longestDist, costsFromLengths(litLen), costsFromLengths(distLen), start, end);
    stats = { litFreq: parsed.litFreq, distFreq: parsed.distFreq };
  }
  const fl = codeLengths(parsed.litFreq, 15);
  const fd = fixDistLengths(codeLengths(parsed.distFreq, 15));
  const dynBits = dynamicPlan(fl, fd).headerBits + tokenBits(parsed.tokens, fl, fd);
  const staBits = 3 + tokenBits(parsed.tokens, STATIC_LIT, STATIC_DIST);
  if (dynBits <= staBits) emitDynamicBlock(w, parsed.tokens, fl, fd, isFinal);
  else emitStaticBlock(w, parsed.tokens, isFinal);
}

function deflateOptimal(data, { maxChain = 128, iterations = 2, blockSize = 0 } = {}) {
  const { longestLen, longestDist } = findMatches(data, maxChain);
  const w = new BitWriter();
  w.bits(0x78, 8); w.bits(0x9c, 8);
  const n = data.length;
  if (n === 0) {
    emitStaticBlock(w, [], true);
  } else {
    const seg = blockSize > 0 ? blockSize : n;
    for (let start = 0; start < n; start += seg) {
      const end = Math.min(n, start + seg);
      encodeSegment(w, data, longestLen, longestDist, start, end, iterations, end >= n);
    }
  }
  const stream = w.finish();
  let a = 1, b = 0;
  for (let i = 0; i < n; i++) { a = (a + data[i]) % 65521; b = (b + a) % 65521; }
  const out = new Uint8Array(stream.length + 4);
  out.set(stream);
  const ad = (b << 16) | a;
  out[stream.length] = (ad >>> 24) & 0xff;
  out[stream.length + 1] = (ad >>> 16) & 0xff;
  out[stream.length + 2] = (ad >>> 8) & 0xff;
  out[stream.length + 3] = ad & 0xff;
  return out;
}

/* ---------------- per-image compression ---------------- */
const Z9A = { level: 9, memLevel: 9 };
const Z9B = { level: 9, memLevel: 8, strategy: constants.Z_FILTERED };
function optParams(len) {
  if (len <= 1300000) return { maxChain: 1024, iterations: 4, blockSize: 262144 };
  if (len <= 3000000) return { maxChain: 256, iterations: 2, blockSize: 262144 };
  return { maxChain: 128, iterations: 2, blockSize: 262144 };
}
const FILTERS2 = {
  palette: [0, 'minsum'],
  channels: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
};
function compressImage2(rgba, width, height) {
  const forms = formsOf(rgba);
  const screened = [];
  for (const form of forms) {
    const strategies = form.colourType === 3 ? FILTERS2.palette : FILTERS2.channels;
    const seen = new Map();
    for (const choice of strategies) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const key = data.length + ':' + contentHash(data);
      const prev = seen.get(key);
      if (prev !== undefined && prev.data.length === data.length && prev.data.equals(data)) {
        screened.push({ form, data: prev.data, z6: prev.z6 });
        continue;
      }
      const z6 = deflateSync(data, Z6).length + chunkBytes(form);
      seen.set(key, { data, z6 });
      screened.push({ form, data, z6 });
    }
  }
  screened.sort((a, b) => a.z6 - b.z6);
  const finalists = screened.slice(0, 3);
  let best = null;
  const consider = (form, zlib) => {
    const total = zlib.length + chunkBytes(form) + 57;
    if (best === null || total < best.total) best = { form, zlib, total };
  };
  finalists.forEach((c, idx) => {
    const useOpt = idx === 0;
    let z9 = null;
    if (!useOpt || idx === 0) {
      z9 = deflateSync(c.data, Z9A);
      consider(c.form, z9);
    }
    if (useOpt) {
      const opt = deflateOptimal(c.data, optParams(c.data.length));
      // Safety: only trust the custom encoder when its stream round-trips.
      let ok = false;
      try {
        const back = inflateSync(opt);
        ok = back.length === c.data.length && Buffer.from(back).equals(Buffer.from(c.data));
      } catch { ok = false; }
      if (ok) consider(c.form, opt);
      else if (z9 === null) consider(c.form, deflateSync(c.data, Z9A));
    }
  });
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/* ---------------- main ---------------- */
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  if (image.width !== 1280 || image.height !== 720) throw new Error(`${id}: not 1280x720`);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), compressImage2(image.rgba, image.width, image.height));
}
