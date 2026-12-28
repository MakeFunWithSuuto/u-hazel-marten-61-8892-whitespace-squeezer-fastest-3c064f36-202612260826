"use strict";
// Plain JavaScript on purpose: main.ts goes through Node's type stripper at every start,
// and that costs more CPU time the longer the file is.
const fs = require("node:fs");

const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
const inName = fs.readdirSync(inDir).find((name) => name.endsWith(".in"));
const inFd = fs.openSync(inDir + "/" + inName, "r");
const outFd = fs.openSync(outDir + "/" + inName.slice(0, -3) + ".out", "w");

const CHUNK = 131072;
const BASE = 64; // the chunk starts here, so a space held back from the last one fits before it
const SLICE = 512; // words per squeeze() call: short calls get the loop compiled once, with no OSR compile first
const bytes = new Uint8Array(BASE + CHUNK + 8);

// What the output ends with. A newline takes a SPACE back.
const WORD = 0;
const LINE_START = 1;
const SPACE = 2;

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

// Byte classes: 0 text, 1 space, 2 newline, 3 tab. A pair's class is low | high << 2.
function pairClasses() {
  const classes = new Uint8Array(65536);
  classes.fill(1 << 2, 0x2000, 0x2100);
  classes.fill(2 << 2, 0x0a00, 0x0b00);
  classes.fill(3 << 2, 0x0900, 0x0a00);
  for (let row = 0; row < 65536; row += 256) {
    const high = classes[row];
    classes[row | 32] = high | 1;
    classes[row | 10] = high | 2;
    classes[row | 9] = high | 3;
  }
  return classes;
}

// One pair from one state: which two bytes to write, how far back, and how far to advance.
// A dropped first byte writes the byte already before it once more, one place back,
// so every pair becomes the input pair xor a constant.
function pairStep(state, pairClass) {
  const byteOf = [0, 32, 10, 9];
  const out = [];
  let back = 0;
  for (const c of [pairClass & 3, pairClass >> 2]) {
    if (c === 0) {
      out.push(0);
      state = WORD;
    } else if (c === 2) {
      if (state === SPACE) {
        if (out.length > 0) out.pop();
        else back = 1;
      }
      out.push(10);
      state = LINE_START;
    } else if (state === WORD) {
      out.push(32);
      state = SPACE;
    } else if (out.length === 0) {
      out.push(state === SPACE ? 32 : 10);
      back = 1;
    }
  }
  const low = out[0] ^ byteOf[pairClass & 3];
  const high = out.length > 1 ? out[1] ^ byteOf[pairClass >> 2] : 0;
  return { fix: low | (high << 8), back, advance: out.length - back, state };
}

function squeezeFile(n) {
  const words = new Int32Array(bytes.buffer);
  const view = new DataView(bytes.buffer);
  const classes = pairClasses();

  // Two pairs at once, by state << 8 | class of the second pair << 4 | class of the first.
  // move: bit 0 how far back the first pair goes, 8-9 the next state,
  // 25-27 where the second pair goes (signed), 28-31 how far to advance (signed).
  const fix = new Int32Array(768);
  const move = new Int32Array(768);
  const steps = [];
  for (let k = 0; k < 48; k++) steps.push(pairStep(k >> 4, k & 15));
  for (let key = 0; key < 768; key++) {
    const first = steps[((key >> 8) << 4) | (key & 15)];
    const second = steps[(first.state << 4) | ((key >> 4) & 15)];
    fix[key] = (second.fix << 16) | first.fix;
    move[key] =
      ((first.advance + second.advance) << 28) |
      (((first.advance - second.back) & 7) << 25) |
      (second.state << 8) |
      first.back;
  }

  // Squeezing in place is safe: the output never passes the word being read.
  // Both pairs are always written whole. A byte that does not belong to the output
  // lies at or after w, so the next write or the end of the chunk covers it.
  // Branches on the text were slower on everything but clean prose.
  let at = BASE;
  let state = LINE_START << 8;
  function squeeze(from, to, w, s) {
    const end = to | 0;
    for (let i = from | 0; i < end; i = (i + 1) | 0) {
      const word = words[i];
      const key = classes[word & 0xffff] | (classes[word >>> 16] << 4) | s;
      const m = move[key];
      const out = word ^ fix[key];
      view.setUint16((w - (m & 1)) | 0, out, true);
      view.setUint16((w + ((m << 4) >> 29)) | 0, out >>> 16, true);
      w = (w + (m >> 28)) | 0;
      s = m & 0x300;
    }
    at = w;
    state = s;
  }

  let held = 0;
  for (;;) {
    // The last chunk is filled up to a whole word with newlines, which also trim its last line.
    const isLast = n < CHUNK;
    let added = 0;
    if (isLast) {
      do {
        bytes[BASE + n++] = 10;
        added++;
      } while (n & 3);
    }

    const end = (BASE + n) >> 2;
    for (let i = BASE >> 2; i < end; i += SLICE) squeeze(i, Math.min(i + SLICE, end), at, state);

    const start = BASE - held;
    if (isLast) {
      writeAll(start, at - added);
      return;
    }
    held = state === SPACE << 8 ? 1 : 0;
    writeAll(start, at - held);
    bytes[BASE - 1] = 32;
    at = BASE;
    n = readChunk();
  }
}

const first = readChunk();
if (first > 0) squeezeFile(first);
