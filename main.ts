const fs = require("node:fs");

const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";

const files = fs.readdirSync(inDir);
let inName = "";
for (let i = 0; i < files.length; i++) {
  if (files[i].endsWith(".in")) {
    inName = files[i];
    break;
  }
}

const inFd = fs.openSync(inDir + "/" + inName, "r");
const outFd = fs.openSync(outDir + "/" + inName.slice(0, -3) + ".out", "w");

const CHUNK = 131072;
const buf = Buffer.allocUnsafeSlow(CHUNK + 2);
const firstN = fs.readSync(inFd, buf, 1, CHUNK, null);

function writeAll(fd, data, offset, length) {
  let off = offset;
  let rem = length;
  while (rem > 0) {
    const written = fs.writeSync(fd, data, off, rem);
    off += written;
    rem -= written;
  }
}

if (firstN > 0) {
  // Power-of-2 table (1024 entries = 2 KiB) enables V8 bounds-check elimination on (state + byte).
  // States (pre-scaled by 256): 0 = start of line, 256 = inside word, 512 = speculative space emitted.
  // Entry bits: [0..7]=outByte, [8..9]=nextState, [10]=deltaW (0|1), [11]=preDec (0|1).
  const table = new Uint16Array(1024);
  for (let b = 0; b < 256; b++) {
    const ord = b | 256 | 1024;
    table[b] = ord;
    table[256 + b] = ord;
    table[512 + b] = ord;
  }

  // Blanks: ASCII space (0x20) and tab (0x09) only.
  const spcFromWord = 32 | 512 | 1024;
  table[32] = 0;
  table[9] = 0;
  table[256 + 32] = spcFromWord;
  table[256 + 9] = spcFromWord;
  table[512 + 32] = 512;
  table[512 + 9] = 512;

  // Line feed (0x0A): if preceded by a speculative space, overwrite it in place via preDec=1.
  table[10] = 10 | 1024;
  table[256 + 10] = 10 | 1024;
  table[512 + 10] = 10 | 1024 | 2048;

  const patSpSp = Buffer.from("  ");
  const patSpNl = Buffer.from(" \n");
  const patNlSp = Buffer.from("\n ");

  function squeezeChunk(u8, end, state, tbl) {
    let w = 1;
    for (let i = 1; i < end; i++) {
      const e = tbl[state + u8[i]];
      w -= e >>> 11;
      u8[w] = e;
      w += (e >>> 10) & 1;
      state = e & 0x300;
    }
    return (w << 2) | (state >>> 8);
  }

  let state = 0;
  let n = firstN;
  for (;;) {
    // Fast path for already-normalized chunks using native C++ Buffer.indexOf.
    const firstB = buf[1];
    if (
      state !== 512 &&
      !(state === 0 && (firstB === 32 || firstB === 9))
    ) {
      const slice = buf.subarray(1, 1 + n);
      if (
        slice.indexOf(9) === -1 &&
        slice.indexOf(patSpSp) === -1 &&
        slice.indexOf(patSpNl) === -1 &&
        slice.indexOf(patNlSp) === -1
      ) {
        const lastB = buf[n];
        if (lastB === 32) {
          if (n > 1) writeAll(outFd, buf, 1, n - 1);
          state = 512;
        } else {
          writeAll(outFd, buf, 1, n);
          state = lastB === 10 ? 0 : 256;
        }
        n = fs.readSync(inFd, buf, 1, CHUNK, null);
        if (n === 0) break;
        continue;
      }
    }

    // Branchless speculative in-place DFA pass with 1-byte carryover slot at buf[0].
    let writeStart = 1;
    if (state === 512) {
      buf[0] = 32;
      writeStart = 0;
    }
    const res = squeezeChunk(buf, 1 + n, state, table);
    const w = res >>> 2;
    state = (res & 3) << 8;
    const flushEnd = state === 512 ? w - 1 : w;
    if (flushEnd > writeStart) {
      writeAll(outFd, buf, writeStart, flushEnd - writeStart);
    }

    n = fs.readSync(inFd, buf, 1, CHUNK, null);
    if (n === 0) break;
  }
}

fs.closeSync(inFd);
fs.closeSync(outFd);

