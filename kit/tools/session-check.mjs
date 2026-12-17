#!/usr/bin/env node
/**
 * session-check.mjs - sanity checker for a live DSH session log.
 *
 * A DSH session log ("session.v4.jsonl.zstd") is a *concatenation of zstd
 * frames* whose decompressed bytes are UTF-8 JSON Lines (one JSON object per
 * line, each line terminated by '\n'). DSH appends new frames while the file
 * is being written, so:
 *   - the file is expected to grow while we read it;
 *   - the decompressed content must be append-only for a backup to be trusted.
 *
 * IMPORTANT RUNTIME NOTE (observed, not assumed):
 *   Node/Electron `zlib.zstdDecompressSync(buf)` decodes only the FIRST frame
 *   of a concatenated stream. It does not walk the remaining frames. This tool
 *   therefore decodes frame by frame and uses `{ info: true }` to obtain
 *   `engine.bytesWritten`, i.e. the number of input bytes each frame consumed.
 *
 * Usage (run through Electron-as-node; there is no `node` on PATH):
 *   set ELECTRON_RUN_AS_NODE=1
 *   "<...>\DeepSeek Harness.exe" session-check.mjs --file <live.zstd> [--backup <backup.zstd>]
 *   "<...>\DeepSeek Harness.exe" session-check.mjs --file <live.zstd> --dump <n> --out <path>
 *
 * stdout contract: exactly ONE JSON object (plus a trailing newline). Raw log
 * lines are NEVER printed to stdout; --dump writes them to --out only.
 *
 * Exit codes: 0 whenever a JSON report was produced (missing/unreadable/empty
 * files and decompression failures are reported *inside* that JSON), 2 for
 * usage errors. An unexpected internal error still emits a JSON report (with
 * the error in `notes`) and exits 0, so callers never have to parse stderr.
 *
 * Line indexing: complete lines are 0-based, in file order. A trailing
 * fragment without '\n' (a torn tail, e.g. a write in progress) is NOT a
 * complete line and is reported with index === lineCount.
 *
 * Dependency-free: only Node built-ins (fs, path, crypto, zlib). No npm/pnpm,
 * no network, no external zstd executable.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

// `require` is only used to probe for an *already installed* pure-JS zstd
// fallback. We never install anything and never touch the network.
const require = createRequire(import.meta.url);

// On Windows, Electron's executable is a GUI-subsystem program. A caller that
// captures stdout but does not wait for the process (e.g. PowerShell `$x = & exe ...`
// or plain `>` redirection) can close the pipe before the JSON is written and the
// OS reports EPIPE. Never crash on that: there is no usable stdout left to report
// to, and the caller's bad capture pattern is documented in session-check.test.txt.
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
  throw err;
});

const NEWLINE = 0x0a;
const NEWLINE_BUF = Buffer.from([NEWLINE]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const USAGE = [
  'Usage: session-check.mjs --file <live.zstd> [--backup <backup.zstd>]',
  '       session-check.mjs --file <live.zstd> --dump <n> --out <path>',
  '       session-check.mjs --merge --backup <backup.zstd> --live <live.zstd> --out <merged.zstd>',
  '',
  '  --file <path>    zstd-compressed JSONL session log to inspect (required unless --merge)',
  '  --backup <path>  older copy to compare against --file, or the trusted prefix for --merge',
  '  --dump <n>       write the last n complete decompressed lines to --out',
  '  --out <path>     dump destination, or the merged output file in --merge mode',
  '  --merge          repair mode: write backup bytes plus parseable live extra lines',
  '  --live <path>    live log to repair in --merge mode',
  '  -h, --help       show this help on stderr',
].join('\n');

/** Usage-only failure: the one class of error that yields a non-zero exit. */
class UsageError extends Error {}

/** Truncate long strings so notes stay readable (and bounded). */
function clip(text, max = 200) {
  const s = String(text);
  return s.length <= max ? s : `${s.slice(0, max)}... (${s.length} chars total)`;
}

/** 0-based offset of the first byte where a and b differ, or -1 if one is a prefix of the other. */
function firstDifference(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return -1;
}

/**
 * Best-effort probe for a *locally available* pure-JS zstd decoder.
 * Only used if Node's built-in zstd API is missing. No installs, no network.
 * Returns { impl, buffer } or null, and appends the exact probe result to `notes`.
 */
function tryLocalFallback(input, notes) {
  const candidates = ['fzstd', 'zstd-codec', 'zstddec', '@mongodb-js/zstd', '@bokuweb/zstd-wasm'];
  const attempted = [];
  for (const name of candidates) {
    let mod;
    try {
      mod = require(name);
    } catch (err) {
      attempted.push(`${name} (${err && err.code ? err.code : 'unavailable'})`);
      continue;
    }
    try {
      // fzstd exposes a synchronous `decompress(Uint8Array) -> Uint8Array`.
      if (mod && typeof mod.decompress === 'function') {
        const out = mod.decompress(new Uint8Array(input));
        notes.push(
          `fallback decoder used: ${name}.decompress(); NOTE it does not report per-frame input ` +
            'consumption, so a multi-frame log may decode incompletely. Verify lineCount before trusting it.',
        );
        return { impl: `${name}.decompress`, buffer: Buffer.from(out), frames: 1 };
      }
      attempted.push(`${name} (found, but no synchronous decompress() API)`);
    } catch (err) {
      attempted.push(`${name} (${clip(err && err.message ? err.message : err)} ; ${err && err.code ? err.code : 'error'})`);
    }
  }
  notes.push(`no safe local zstd fallback was usable; probes: ${attempted.join('; ')}`);
  return null;
}

/**
 * Decompress a (possibly concatenated) zstd buffer frame by frame.
 *
 * Returns { ok, buffer, frames, impl, notes }. On failure `ok` is false and
 * `buffer` holds whatever complete frames decoded before the error, so the
 * caller can still report a partial, explicitly-untrusted view.
 */
function decompressZstd(input, notes) {
  const out = { ok: false, buffer: Buffer.alloc(0), frames: 0, impl: null, notes };
  const hasSync = zlib && typeof zlib.zstdDecompressSync === 'function';

  if (hasSync) {
    out.impl = 'zlib.zstdDecompressSync (frame-by-frame)';
    const chunks = [];
    let offset = 0;
    let frames = 0;
    try {
      while (offset < input.length) {
        // Decode the first frame in the remaining slice. `info: true` gives us
        // the engine, whose `bytesWritten` is the input consumed by this frame
        // (observed to equal the exact frame length, not the whole input).
        const remaining = input.subarray(offset);
        const res = zlib.zstdDecompressSync(remaining, { info: true });
        const decoded = res && res.buffer ? res.buffer : null;
        const consumed = res && res.engine && typeof res.engine.bytesWritten === 'number' ? res.engine.bytesWritten : 0;
        if (!decoded) throw new Error('zstd decoder returned no buffer');
        if (decoded.length > 0) chunks.push(decoded);
        frames += 1;
        if (!(consumed > 0 && consumed <= remaining.length)) {
          throw new Error(`zstd frame #${frames} consumed ${consumed} of ${remaining.length} available input bytes; cannot safely advance`);
        }
        offset += consumed;
        // A frame boundary should be a frame magic or the end of the buffer.
        if (offset < input.length && !input.subarray(offset, offset + 4).equals(ZSTD_MAGIC)) {
          throw new Error(`no zstd frame magic at input offset ${offset} after frame #${frames}; concatenation is not parseable`);
        }
      }
      out.frames = frames;
      out.buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      out.ok = true;
      notes.push(`decompressed with ${out.impl}: ${frames} zstd frame(s), ${input.length} compressed bytes -> ${out.buffer.length} bytes`);
      if (frames > 1) {
        notes.push(`multi-frame log: one-shot zstdDecompressSync decodes only the first frame, so frame-by-frame decoding was required`);
      }
    } catch (err) {
      out.frames = frames;
      out.buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      out.ok = false;
      notes.push(`decompress error after ${frames} complete zstd frame(s) (input offset ${offset}, partially decoded ${out.buffer.length} bytes): ${clip(err && err.message ? err.message : err, 300)}`);
      // A short trailing frame is the normal shape of a live file caught
      // mid-write; call that out explicitly instead of a bare error.
      if (/unexpected end|ZSTD_error|truncated|EOF/i.test(String(err && err.message))) {
        notes.push('decoded prefix came from complete frames only; a truncated final frame is consistent with reading a live file during a write');
      }
    }
    return out;
  }

  // Built-in zstd API is absent (Node < 22.15-ish). Report the exact failure,
  // then try an already-installed fallback only, as required.
  const exact = `${'zlib.zstdDecompressSync'} is not a function in Node ${process.versions.node} (typeof=${typeof (zlib && zlib.zstdDecompressSync)})`;
  notes.push(`zstd error: ${exact}`);
  const fallback = tryLocalFallback(input, notes);
  if (fallback) {
    out.impl = fallback.impl;
    out.buffer = fallback.buffer;
    out.frames = fallback.frames;
    out.ok = true;
  }
  return out;
}

/** Split decompressed bytes into complete lines (no '\n') plus the torn tail. */
function splitCompleteLines(buf) {
  const lines = [];
  let start = 0;
  for (;;) {
    const nl = buf.indexOf(NEWLINE, start);
    if (nl === -1) break;
    lines.push(buf.subarray(start, nl));
    start = nl + 1;
  }
  return { lines, tail: buf.subarray(start) };
}

/**
 * Parse one complete line. Success means exactly one JSON *object*: arrays,
 * scalars and JSON `null` are not session records and count as unparseable.
 */
function parseJsonObjectLine(lineBuf, stripBom) {
  let text = lineBuf.toString('utf8');
  if (stripBom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.length === 0) return { ok: false, reason: 'empty line (0 bytes): not a JSON object' };
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `JSON.parse failed: ${clip(err && err.message ? err.message : err, 180)}` };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    return { ok: false, reason: `JSON value is not an object (got ${kind})` };
  }
  return { ok: true };
}

/**
 * Read and analyze one compressed log file.
 * Returns { desc, decompressed, lines, parseOk } where `desc` is the public
 * JSON-facing descriptor and the rest is internal compare data.
 */
function analyzeFile(file) {
  const desc = {
    file,
    exists: false,
    bytes: 0,
    decompressOk: false,
    lineCount: 0,
    parseableLines: 0,
    unparseableLines: [],
    lastLine: null,
    notes: [],
  };
  const internal = { desc, decompressed: null, lines: [], parseOk: [], tailLength: 0 };

  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    const code = err && err.code ? err.code : 'error';
    desc.notes.push(code === 'ENOENT' ? `file does not exist: ${file}` : `cannot stat file (${code}): ${clip(err && err.message ? err.message : err)}`);
    return internal;
  }
  desc.exists = true;

  if (!stat.isFile()) {
    desc.notes.push('path exists but is not a regular file; refusing to read it');
    return internal;
  }

  let compressed;
  try {
    compressed = fs.readFileSync(file);
  } catch (err) {
    const code = err && err.code ? err.code : 'error';
    desc.notes.push(`cannot read file (${code}): ${clip(err && err.message ? err.message : err)}`);
    return internal;
  }
  desc.bytes = compressed.length;

  if (compressed.length === 0) {
    // No bytes means no frames and no JSON lines; nothing to decompress. This
    // is reported as OK (with a note) rather than as a decoder failure.
    desc.decompressOk = true;
    desc.notes.push('file is empty (0 bytes): zero decompressed lines, nothing to check');
    return internal;
  }

  const dec = decompressZstd(compressed, desc.notes);
  desc.decompressOk = dec.ok;
  desc.decompressed = dec.buffer; // internal, stripped before JSON output
  internal.decompressed = dec.buffer;

  const { lines, tail } = splitCompleteLines(dec.buffer);
  internal.lines = lines;
  internal.tailLength = tail.length;
  desc.lineCount = lines.length;

  const hasBom = dec.buffer.length >= 3 && dec.buffer.subarray(0, 3).equals(UTF8_BOM);
  if (hasBom) desc.notes.push('UTF-8 BOM detected at start of decompressed content; ignored for JSON parsing of line 0');

  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseJsonObjectLine(lines[i], i === 0 && hasBom);
    internal.parseOk.push(parsed.ok);
    if (parsed.ok) {
      desc.parseableLines += 1;
    } else {
      desc.unparseableLines.push({ index: i, reason: parsed.reason });
    }
  }

  // Torn tail: bytes after the last '\n'. Never a complete line, always
  // reported at index === lineCount (0-based), even if it happens to be valid
  // JSON -- a missing newline means the record may still be mid-write.
  if (tail.length > 0) {
    desc.unparseableLines.push({
      index: lines.length,
      reason: `torn tail: ${tail.length} trailing byte(s) after the last newline; not counted as a complete line`,
    });
    desc.notes.push(`file ends without a newline: ${tail.length} trailing byte(s) treated as a torn tail (index ${lines.length})`);
  }

  if (lines.length > 0) {
    const last = lines[lines.length - 1];
    desc.lastLine = {
      sha256: crypto.createHash('sha256').update(last).digest('hex'),
      bytes: last.length,
      parseOk: internal.parseOk[internal.parseOk.length - 1],
    };
  } else {
    desc.notes.push('decompressed content has zero complete lines (no newline-terminated records)');
  }

  return internal;
}

/** Build the `compare` object for live vs backup, plus human-readable notes. */
function buildCompare(live, backup, notes) {
  const liveLines = live.lines.length;
  const backupLines = backup.lines.length;
  const extraLines = Math.max(0, liveLines - backupLines);

  if (liveLines < backupLines) {
    notes.push(`backup has more complete lines (${backupLines}) than live (${liveLines}); live may have been truncated, rewritten, or the files are from different sessions`);
  }

  // The only safe append proof: decompressed backup bytes are an exact prefix
  // of decompressed live bytes. Compressed bytes are not comparable because
  // zstd frames/parameters can differ even for identical content.
  const lb = live.decompressed;
  const bb = backup.decompressed;
  const appendedOnly = Boolean(lb && bb && lb.length >= bb.length && lb.subarray(0, bb.length).equals(bb));
  if (appendedOnly) {
    notes.push(`decompressed backup (${bb.length} bytes) is a byte-exact prefix of decompressed live (${lb.length} bytes): append-only proven`);
  } else if (lb && bb) {
    const diff = firstDifference(lb, bb);
    const where = diff === -1 ? 'only the length differs (shorter prefix is identical)' : `first differing byte at offset ${diff}`;
    notes.push(`decompressed backup is NOT a prefix of decompressed live (${where}; live ${lb.length} bytes, backup ${bb.length} bytes)`);
  } else {
    notes.push('prefix proof unavailable because at least one decompressed buffer is empty/absent');
  }

  // Independent, line-level cross-check: the backup's last complete line must
  // equal the live complete line at the same index.
  let backupLastMatchesLivePrefix = true;
  if (backupLines === 0) {
    notes.push('backup has zero complete lines: backupLastMatchesLivePrefix is vacuously true');
  } else if (liveLines < backupLines) {
    backupLastMatchesLivePrefix = false;
  } else {
    backupLastMatchesLivePrefix = live.lines[backupLines - 1].equals(backup.lines[backupLines - 1]);
  }

  // Every complete line that exists only in live must be parseable.
  const extraParseOk = live.parseOk.slice(backupLines);
  const extraAllParseable = extraParseOk.every(Boolean);
  if (!extraAllParseable) {
    const bad = [];
    for (let i = 0; i < extraParseOk.length; i += 1) {
      if (!extraParseOk[i]) bad.push(backupLines + i);
    }
    notes.push(`unparseable line(s) among the ${extraLines} extra live line(s): indexes ${bad.slice(0, 20).join(', ')}${bad.length > 20 ? ', ...' : ''}`);
  }

  return {
    compare: { backupLines, liveLines, extraLines, extraAllParseable, appendedOnly, backupLastMatchesLivePrefix },
    notes,
  };
}

/** Write the last n complete lines to `out`; returns a note describing what happened. */
function dumpTail(live, n, out, protectedPaths = []) {
  const lines = live && live.lines ? live.lines : [];
  if (lines.length === 0) return 'dump skipped: no complete decompressed lines are available';

  // Refuse to overwrite an input log: a dump is diagnostic output, never a
  // mutation of the live or backup session file. Windows paths are
  // case-insensitive, so compare normalized lowercase absolute paths.
  const outAbs = path.resolve(out).toLowerCase();
  for (const candidate of protectedPaths) {
    if (path.resolve(candidate).toLowerCase() === outAbs) {
      return `dump skipped: --out resolves to an input file (${out}); refusing to overwrite a session log`;
    }
  }

  const count = Math.min(n, lines.length);
  const selected = count === 0 ? [] : lines.slice(lines.length - count);
  const text = selected.map((b) => b.toString('utf8')).join('\n') + (count > 0 ? '\n' : '');
  const bytes = Buffer.byteLength(text, 'utf8');
  try {
    fs.writeFileSync(out, text, 'utf8');
  } catch (err) {
    const code = err && err.code ? err.code : 'error';
    return `dump FAILED (${code}): ${clip(err && err.message ? err.message : err)}`;
  }
  const short = n > lines.length ? ` (only ${lines.length} complete line(s) exist)` : '';
  return `dump: wrote last ${count} complete decompressed line(s) (${bytes} bytes, ${path.basename(out)}) to ${out}${short}`;
}

/** Path identity check that is case-insensitive on Windows. */
function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/** Compress bytes into one zstd frame using the runtime's native API. */
async function compressZstd(buffer) {
  if (zlib && typeof zlib.zstdCompressSync === 'function') {
    return zlib.zstdCompressSync(buffer);
  }
  // Older/newer runtimes might expose only the async name. The sync form is
  // present in this Electron runtime, but support both without extra deps.
  if (zlib && typeof zlib.zstdCompress === 'function') {
    return await new Promise((resolve, reject) => {
      zlib.zstdCompress(buffer, {}, (err, result) => (err ? reject(err) : resolve(result)));
    });
  }
  throw new Error(`no native zstd compression API in Node ${process.versions.node}`);
}

/** Merge-mode failure contract: exit 2 and exactly { merged:false, reason }. */
function writeMergeFailure(reason) {
  process.stdout.write(`${JSON.stringify({ merged: false, reason })}\n`);
  process.exitCode = 2;
}

/**
 * --merge: repair a live log by rebuilding it from a trusted backup prefix.
 *
 *   output = backup's decompressed bytes verbatim
 *          + every COMPLETE live line at index >= backupLines that parses as a
 *            JSON object, with its original bytes and its '\n' restored
 *          (unparseable extra complete lines are dropped and counted, and the
 *           torn live tail after the last '\n' is dropped and counted)
 *
 * The backup must decompress AND end on a line boundary. The live side is
 * allowed to fail or be torn: whatever complete lines were decoded are used.
 * The result is a fresh single-frame zstd stream, internally re-read and
 * verified, then atomically renamed over --out. Backup/live are only read.
 */
async function runMerge(opts) {
  try {
    if (samePath(opts.out, opts.backup) || samePath(opts.out, opts.live)) {
      writeMergeFailure('--out must not be the same path as --backup or --live; refusing to overwrite an input log');
      return;
    }

    // --- backup: mandatory, must decompress cleanly and end on a line boundary.
    const backup = analyzeFile(opts.backup);
    if (!backup.desc.exists) {
      writeMergeFailure(`backup file does not exist: ${opts.backup}`);
      return;
    }
    if (!backup.desc.decompressOk) {
      const detail = backup.desc.notes.filter((n) => /decompress error|zstd error|cannot read/.test(n)).join(' | ');
      writeMergeFailure(`backup decompression failed: ${detail || backup.desc.notes.join(' | ') || 'unknown zstd error'}`);
      return;
    }
    const backupBuf = backup.decompressed || Buffer.alloc(0);
    if (backupBuf.length > 0 && backupBuf[backupBuf.length - 1] !== NEWLINE) {
      writeMergeFailure('backup decompressed content does not end with a newline; refusing to append at a partial line boundary');
      return;
    }
    const backupLines = backup.desc.lineCount;

    // --- live: best effort. A missing/corrupt live file means zero extra lines.
    const live = analyzeFile(opts.live);
    const liveLines = live.desc.lineCount;
    const kept = [];
    let droppedIncompleteLines = 0;
    for (let i = backupLines; i < live.lines.length; i += 1) {
      // Same predicate as --file's "parseable": exactly one JSON object.
      // Line bytes are copied verbatim; they are never re-serialized.
      if (live.parseOk[i]) kept.push(live.lines[i]);
      else droppedIncompleteLines += 1;
    }
    const droppedTornTailBytes = live.tailLength || 0;

    const chunks = [];
    if (backupBuf.length > 0) chunks.push(backupBuf);
    for (const line of kept) {
      chunks.push(line);
      chunks.push(NEWLINE_BUF);
    }
    const mergedContent = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
    const outLineCount = backupLines + kept.length;
    // The kept extras are objects by construction, so output parseability is
    // fully determined by the backup's complete lines.
    const outParseable = backup.desc.parseableLines === backup.desc.lineCount;

    const compressed = await compressZstd(mergedContent);

    // --- atomic publish: temp file in the destination directory, fsync,
    // self-verify with the same reader as --file, then rename over --out.
    const outResolved = path.resolve(opts.out);
    const tmp = path.join(
      path.dirname(outResolved),
      `.${path.basename(outResolved)}.tmp-${process.pid}-${Date.now()}`,
    );
    let fd = -1;
    try {
      fd = fs.openSync(tmp, 'wx');
      fs.writeSync(fd, compressed);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = -1;

      const check = analyzeFile(tmp);
      const checkAllParseable = check.desc.parseableLines === check.desc.lineCount;
      if (!check.desc.decompressOk || check.desc.lineCount !== outLineCount || checkAllParseable !== outParseable) {
        throw new Error(
          `internal verification failed: decompressOk=${check.desc.decompressOk}, lineCount=${check.desc.lineCount}, allParseable=${checkAllParseable}`,
        );
      }
      fs.renameSync(tmp, outResolved);
    } catch (err) {
      if (fd !== -1) {
        try { fs.closeSync(fd); } catch { /* ignore cleanup failure */ }
      }
      try { fs.unlinkSync(tmp); } catch { /* ignore cleanup failure */ }
      writeMergeFailure(`cannot write merged output (${err.code || 'error'}): ${clip(err.message || String(err), 400)}`);
      return;
    }

    let outBytes = compressed.length;
    try { outBytes = fs.statSync(outResolved).size; } catch { /* keep compressed length */ }

    process.stdout.write(`${JSON.stringify({
      merged: true,
      out: opts.out,
      backupLines,
      liveLines,
      keptExtra: kept.length,
      droppedIncompleteLines,
      droppedTornTailBytes,
      outBytes,
      outLineCount,
      outParseable,
    })}\n`);
  } catch (err) {
    writeMergeFailure(`merge failed: ${clip(err && err.message ? err.message : err, 400)}`);
  }
}

function parseArgs(argv) {
  const opts = { file: undefined, backup: undefined, dump: undefined, out: undefined, live: undefined, merge: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    let key = arg;
    let value;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq !== -1) {
      key = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }
    // Boolean flag: must be handled before the generic "consume next token" path.
    if (key === '--merge') {
      if (value !== undefined) throw new UsageError('--merge does not take a value');
      opts.merge = true;
      continue;
    }
    if (!['--file', '--backup', '--dump', '--out', '--live'].includes(key)) {
      throw new UsageError(`unknown argument: ${arg}`);
    }
    if (value === undefined) {
      i += 1;
      value = argv[i];
    }
    if (value === undefined || value === '') throw new UsageError(`missing value for ${key}`);
    if (key === '--file') opts.file = value;
    else if (key === '--backup') opts.backup = value;
    else if (key === '--dump') opts.dump = value;
    else if (key === '--live') opts.live = value;
    else opts.out = value;
  }

  if (opts.merge) {
    if (opts.file !== undefined) throw new UsageError('--merge uses --live, not --file');
    if (opts.dump !== undefined) throw new UsageError('--dump is not valid with --merge');
    if (!opts.live) throw new UsageError('--merge requires --live <live.zstd>');
    if (!opts.backup) throw new UsageError('--merge requires --backup <backup.zstd>');
    if (!opts.out) throw new UsageError('--merge requires --out <merged.zstd>');
    return opts;
  }

  if (opts.live !== undefined) throw new UsageError('--live is only valid with --merge');
  if (!opts.file) throw new UsageError('--file <path> is required');
  if (opts.dump !== undefined) {
    const n = Number(opts.dump);
    if (!Number.isInteger(n) || n < 0) throw new UsageError(`--dump must be a non-negative integer, got: ${opts.dump}`);
    opts.dump = n;
    if (!opts.out) throw new UsageError('--out <path> is required with --dump');
  } else if (opts.out !== undefined) {
    throw new UsageError('--out <path> is only valid together with --dump');
  }
  return opts;
}

let mergeModeActive = false;

async function main() {
  const rawArgs = process.argv.slice(2);
  // Detect merge intent before parsing so even a usage error in merge mode can
  // honor the { merged:false, reason } / exit 2 contract instead of stderr text.
  const mergeRequested = rawArgs.some((arg) => arg === '--merge' || arg.startsWith('--merge='));
  let opts;
  try {
    opts = parseArgs(rawArgs);
  } catch (err) {
    if (err instanceof UsageError) {
      if (mergeRequested) {
        mergeModeActive = true;
        writeMergeFailure(err.message);
        return;
      }
      process.stderr.write(`session-check: ${err.message}\n\n${USAGE}\n`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (opts.help) {
    process.stderr.write(`${USAGE}\n`);
    return;
  }
  if (opts.merge) {
    mergeModeActive = true;
    await runMerge(opts);
    return;
  }

  const live = analyzeFile(opts.file);
  const topNotes = live.desc.notes;
  topNotes.unshift(`runtime: Node ${process.versions.node}${process.versions.electron ? `, Electron ${process.versions.electron} (ELECTRON_RUN_AS_NODE)` : ''}; line indexes are 0-based`);

  let backup = null;
  let compare = null;

  if (opts.backup !== undefined) {
    const b = analyzeFile(opts.backup);
    // Public backup shape mirrors the live file's measurement fields. Its
    // diagnostics are folded into the top-level notes with a "backup:" prefix.
    backup = {
      file: b.desc.file,
      exists: b.desc.exists,
      bytes: b.desc.bytes,
      decompressOk: b.desc.decompressOk,
      lineCount: b.desc.lineCount,
      parseableLines: b.desc.parseableLines,
      unparseableLines: b.desc.unparseableLines,
      lastLine: b.desc.lastLine,
    };
    for (const note of b.desc.notes) topNotes.push(`backup: ${note}`);

    if (!live.desc.decompressOk || !backup.decompressOk) {
      topNotes.push('compare skipped: both files must decompress successfully before any append proof is meaningful');
    } else {
      const result = buildCompare(live, b, []);
      compare = result.compare;
      for (const note of result.notes) topNotes.push(`compare: ${note}`);
    }
  }

  if (opts.dump !== undefined) {
    topNotes.push(dumpTail(live, opts.dump, opts.out, [opts.file, opts.backup].filter((p) => typeof p === 'string')));
  }

  // Strip internal fields; the JSON shape is part of the tool's contract.
  delete live.desc.decompressed;

  const output = {
    file: live.desc.file,
    exists: live.desc.exists,
    bytes: live.desc.bytes,
    decompressOk: live.desc.decompressOk,
    lineCount: live.desc.lineCount,
    parseableLines: live.desc.parseableLines,
    unparseableLines: live.desc.unparseableLines,
    lastLine: live.desc.lastLine,
    backup,
    compare,
    notes: topNotes,
  };

  process.stdout.write(`${JSON.stringify(output)}\n`);
}

// Usage errors exit 2. Anything unexpected still emits a single JSON object so
// the caller (a restart script) never has to scrape stderr; the error is in
// notes and no success is claimed.
main().catch((err) => {
  const message = err && err.stack ? err.stack : String(err);
  if (mergeModeActive) {
    writeMergeFailure(`internal merge error: ${clip(message, 800)}`);
    return;
  }
  const fallback = {
    file: null,
    exists: false,
    bytes: 0,
    decompressOk: false,
    lineCount: 0,
    parseableLines: 0,
    unparseableLines: [],
    lastLine: null,
    backup: null,
    compare: null,
    notes: [`internal error: ${clip(message, 800)}`],
  };
  process.stdout.write(`${JSON.stringify(fallback)}\n`);
});
