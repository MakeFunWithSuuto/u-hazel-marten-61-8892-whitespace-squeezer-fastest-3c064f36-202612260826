"use strict";
// Plain JavaScript on purpose: main.ts goes through Node's type stripper at every start,
// and that costs more CPU time the longer the file is.
const fs = require("node:fs");

const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const inName = fs.readdirSync(inDir).find((name) => name.endsWith(".in"));
const inFd = fs.openSync(inDir + "/" + inName, "r");
const outFd = fs.openSync(outDir + "/" + inName.slice(0, -3) + ".out", "w");

const LANE = 65536;
const CHUNK = 2 * LANE;
const BASE = 64; // room before the chunk for a space carried over from the last one
const SLICE = 1024; // byte pairs per squeeze() call: short calls get compiled once, with no OSR compile first

const bytes = new Uint8Array(BASE + CHUNK + 8);

// The state is what the output ends with: a word, a line start, or a space that a newline would take back.
const WORD = 0;
const LINE_START = 0x10000;
const SPACE = 0x20000;

function readChunk() {
  let n = 0;
  while (n < CHUNK) {
    const got = fs.readSync(inFd, bytes, BASE + n, CHUNK - n, null);
    if (got === 0) break;
    n += got;
  }
  return n;
}

function writeAll(from, to) {
  while (from < to) from += fs.writeSync(outFd, bytes, from, to - from);
}

function squeezeFile(n) {
  const pairs = new Uint16Array(bytes.buffer);
  const view = new DataView(bytes.buffer);

  // table[state | pair]: bits 0-15 xor the pair into its output, 16-17 are the next state,
  // 29-30 how many of the 2 bytes w does not advance by, 31 takes back the space before the pair.
  // A pair of two ordinary bytes is 0, so only the rows and columns of the three separators are filled.
  const table = new Int32Array(3 << 16);
  const SHORT = 1 << 29;
  const TAKE_BACK = 1 << 31;
  for (let s = 0; s < 3 << 16; s += 1 << 16) {
    table.fill(SPACE, s | 0x2000, s | 0x2100);
    table.fill(SPACE | 0x2900, s | 0x0900, s | 0x0a00);
    table.fill(LINE_START, s | 0x0a00, s | 0x0b00);
  }
  for (let b = 0; b < 256; b++) {
    const row = b << 8;
    table[row | 9] = 0x29;
    table[LINE_START | row | 32] = table[SPACE | row | 32] = SHORT | (32 ^ b);
    table[LINE_START | row | 9] = table[SPACE | row | 9] = SHORT | (9 ^ b);
    table[SPACE | row | 10] = TAKE_BACK | SHORT;
  }
  for (const blank of [32, 9]) {
    for (const next of [32, 9]) {
      const pair = (next << 8) | blank;
      table[pair] = SHORT | SPACE | (blank ^ 32);
      table[LINE_START | pair] = (2 * SHORT) | LINE_START;
      table[SPACE | pair] = (2 * SHORT) | SPACE;
      const lineEnd = (blank << 8) | 10;
      table[lineEnd] = table[LINE_START | lineEnd] = SHORT | LINE_START;
      table[SPACE | lineEnd] = TAKE_BACK | (2 * SHORT) | LINE_START;
    }
    const trailing = (10 << 8) | blank;
    table[trailing] = SHORT | LINE_START | (blank ^ 10);
    table[LINE_START | trailing] = SHORT | LINE_START | (blank ^ 10);
    table[SPACE | trailing] = TAKE_BACK | (2 * SHORT) | LINE_START | (blank ^ 10);
  }
  table[0x0a0a] = table[LINE_START | 0x0a0a] = LINE_START;
  table[SPACE | 0x0a0a] = TAKE_BACK | SHORT | LINE_START;

  // One lane depends on its own last lookup; two lanes side by side keep the CPU busy meanwhile.
  const lane = new Int32Array(4); // write position and state of each lane
  function squeeze(i, end) {
    let w0 = lane[0], s0 = lane[1], w1 = lane[2], s1 = lane[3];
    for (; i < end; i++) {
      let pair = pairs[i];
      let step = table[s0 | pair];
      view.setUint16(w0 - (step >>> 31), pair ^ step, true);
      w0 += 2 - ((step >>> 29) & 3);
      s0 = step & 0x30000;
      pair = pairs[i + LANE / 2];
      step = table[s1 | pair];
      view.setUint16(w1 - (step >>> 31), pair ^ step, true);
      w1 += 2 - ((step >>> 29) & 3);
      s1 = step & 0x30000;
    }
    lane[0] = w0; lane[1] = s0; lane[2] = w1; lane[3] = s1;
  }

  // A lane never sees the text before it, so a pending space stays with the caller until its next byte is known.
  const stateAfter = (byte) => (byte === 32 || byte === 9 || byte === 10 ? LINE_START : WORD);
  let before = 10;
  let pending = false;
  while (n > 0) {
    const last = bytes[BASE + n - 1];
    const filler = CHUNK - n;
    if (filler > 0) bytes.fill(0x78, BASE + n, BASE + CHUNK);

    lane[0] = BASE;
    lane[1] = stateAfter(before);
    lane[2] = BASE + LANE;
    lane[3] = stateAfter(bytes[BASE + LANE - 1]);
    const end = (BASE + LANE) / 2;
    for (let i = BASE / 2; i < end; i += SLICE) squeeze(i, Math.min(i + SLICE, end));

    let start = BASE;
    let w = BASE;
    for (let k = 0; k < 2; k++) {
      const from = BASE + k * LANE;
      if (lane[2 * k] === from) continue;
      const held = lane[2 * k + 1] === SPACE;
      const to = lane[2 * k] - (held ? 1 : 0);
      if (to > from) {
        if (pending && bytes[from] !== 10) {
          if (k === 0) bytes[--start] = 32;
          else bytes[w++] = 32;
        }
        if (w !== from) bytes.copyWithin(w, from, to);
        w += to - from;
      }
      pending = held;
    }
    if (filler > 0) {
      w -= filler;
      if ((last === 32 || last === 9) && w > start && bytes[w - 1] === 32) w--;
    }
    writeAll(start, w);
    if (filler > 0) return;
    before = last;
    n = readChunk();
  }
}

const first = readChunk();
if (first > 0) squeezeFile(first);
