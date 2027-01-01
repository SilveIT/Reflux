/**
 * installer/asar-patch.js
 *
 * Shared asar patching machinery used by both the CLI (installer/cli/index.js)
 * and the GUI installer worker (installer/gui/worker.js).  Keeps the Electron
 * asar pickle format, header walking, main-entry discovery, and the in-place
 * streaming rewrite in one place so the two installers can't drift.
 */

'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const asar = require('@electron/asar');
const {pathToFileURL} = require('url');

/** Candidate main-entry paths inside app.asar, tried in order after package.json "main". */
const MAIN_ENTRY_CANDIDATES = [
  'dist/main/index.js',
  'app/dist/main/index.js',
  'main/index.js',
  'main.js',
  'index.js',
];

/** Matches a Reflux main-inject import line (any install location) for de-duplication. */
const REFLUX_IMPORT_RE = /await import\("[^"]*main-inject\.mjs"\);\n?/g;

// ---------------------------------------------------------------------------
// Electron asar pickle format
// ---------------------------------------------------------------------------

/** Serialize a uint32 in Electron's pickle format (8-byte outer length + value). */
function pickleUInt32(value) {
  const buf = Buffer.allocUnsafe(8);
  buf.writeUInt32LE(4, 0);
  buf.writeUInt32LE(value, 4);
  return buf;
}

/** Serialize a string in Electron's pickle format (4-byte length + aligned payload). */
function pickleString(str) {
  const strBuf  = Buffer.from(str, 'utf8');
  const aligned = (strBuf.length + 3) & ~3;
  const buf     = Buffer.allocUnsafe(4 + 4 + aligned);
  buf.writeUInt32LE(4 + aligned, 0);
  buf.writeUInt32LE(strBuf.length, 4);
  strBuf.copy(buf, 8);
  if (aligned > strBuf.length) buf.fill(0, 8 + strBuf.length);
  return buf;
}

// ---------------------------------------------------------------------------
// Header walking
// ---------------------------------------------------------------------------

/** Walk the asar header tree to an entry by slash-separated path. */
function getAsarEntry(files, entryPath) {
  const parts = entryPath.split('/');
  let node = files;
  for (let i = 0; i < parts.length; i++) {
    const child = node[parts[i]];
    if (!child) return null;
    if (i === parts.length - 1) return child;
    if (!child.files) return null;
    node = child.files;
  }
  return null;
}

/**
 * Find Fluxer's main-process entry inside app.asar.  Prefers package.json "main",
 * then falls back to known layouts.
 * @returns {string} entry path inside the asar
 */
function findMainEntryInAsar(asarPath) {
  const {header} = asar.getRawHeader(asarPath);

  try {
    const pkg = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
    if (pkg.main) {
      const candidate = pkg.main.replace(/^\.\//, '');
      if (getAsarEntry(header.files, candidate)) return candidate;
    }
  } catch {
    /* no package.json or unreadable */
  }

  for (const candidate of MAIN_ENTRY_CANDIDATES) {
    if (getAsarEntry(header.files, candidate)) return candidate;
  }

  throw new Error(`Main entry not found in asar. Tried: ${MAIN_ENTRY_CANDIDATES.join(', ')}`);
}

// ---------------------------------------------------------------------------
// Inject line helpers
// ---------------------------------------------------------------------------

/** Build the `await import("<file url>");` line that bootstraps Reflux from main. */
function buildMainInjectLine(mainInjectPath) {
  return `await import(${JSON.stringify(pathToFileURL(mainInjectPath).href)});`;
}

/** Remove every existing Reflux main-inject import line from an entry's source. */
function stripRefluxImports(source) {
  return source.replace(REFLUX_IMPORT_RE, '');
}

// ---------------------------------------------------------------------------
// Streaming in-place patch
// ---------------------------------------------------------------------------

/**
 * Rewrite one file inside app.asar in place without repacking the whole archive.
 * Only the header and the target entry are rewritten; every other file keeps its
 * original bytes and offset.  `transform(originalContent)` produces the new
 * content; if it equals the original, nothing is written.
 *
 * @param {string}   asarPath
 * @param {string}   entryPath          entry inside the asar
 * @param {Function} transform          (originalStr) => newStr
 * @param {object}  [hooks]             {replace(src,dest), unlink(p)} — defaults to fs
 * @returns {boolean} true if rewritten, false if unchanged
 */
function rewriteAsarEntry(asarPath, entryPath, transform, hooks = {}) {
  const replace = hooks.replace || ((src, dest) => fs.copyFileSync(src, dest));
  const unlink  = hooks.unlink  || ((p) => { if (fs.existsSync(p)) fs.unlinkSync(p); });

  const {header, headerSize} = asar.getRawHeader(asarPath);
  const dataStart = 8 + headerSize;

  const entry = getAsarEntry(header.files, entryPath);
  if (!entry || entry.files) throw new Error(`Entry '${entryPath}' not found in asar.`);

  const oldOffset = Number(entry.offset);
  const oldSize   = entry.size;

  const rfd = fs.openSync(asarPath, 'r');
  const originalBuf = Buffer.alloc(oldSize);
  try {
    fs.readSync(rfd, originalBuf, 0, oldSize, dataStart + oldOffset);
  } finally {
    fs.closeSync(rfd);
  }

  const originalStr = originalBuf.toString('utf8');
  const newStr      = transform(originalStr);
  if (newStr === originalStr) return false;

  const patchedBuf = Buffer.from(newStr, 'utf8');
  const sizeDelta  = patchedBuf.length - oldSize;

  entry.size = patchedBuf.length;
  delete entry.integrity;

  if (sizeDelta !== 0) {
    (function adjustOffsets(files) {
      for (const child of Object.values(files)) {
        if (child.files) adjustOffsets(child.files);
        else if (Number(child.offset) > oldOffset) {
          child.offset = String(Number(child.offset) + sizeDelta);
        }
      }
    })(header.files);
  }

  const newHeaderBuf = pickleString(JSON.stringify(header));
  const newSizeBuf   = pickleUInt32(newHeaderBuf.length);

  const tmpPath = path.join(os.tmpdir(), `reflux-patch-${process.pid}-${Date.now()}.asar`);
  const wfd = fs.openSync(tmpPath, 'w');
  const rfd2 = fs.openSync(asarPath, 'r');
  try {
    fs.writeSync(wfd, newSizeBuf);
    fs.writeSync(wfd, newHeaderBuf);

    const CHUNK = 4 * 1024 * 1024;
    const asarTotalSize = fs.fstatSync(rfd2).size;
    const entryAbsStart = dataStart + oldOffset;

    for (let pos = dataStart; pos < entryAbsStart; ) {
      const len = Math.min(CHUNK, entryAbsStart - pos);
      const chunk = Buffer.allocUnsafe(len);
      fs.readSync(rfd2, chunk, 0, len, pos);
      fs.writeSync(wfd, chunk);
      pos += len;
    }

    fs.writeSync(wfd, patchedBuf);

    for (let pos = entryAbsStart + oldSize; pos < asarTotalSize; ) {
      const len = Math.min(CHUNK, asarTotalSize - pos);
      const chunk = Buffer.allocUnsafe(len);
      fs.readSync(rfd2, chunk, 0, len, pos);
      fs.writeSync(wfd, chunk);
      pos += len;
    }
  } finally {
    fs.closeSync(rfd2);
    fs.closeSync(wfd);
  }

  replace(tmpPath, asarPath);
  unlink(tmpPath);
  return true;
}

/**
 * Prepend the Reflux main-inject import line to the asar's main entry.  Existing
 * Reflux import lines are stripped first so re-patching from a different install
 * location replaces (not stacks) — two imports would evaluate main-inject.mjs
 * twice and double-register IPC.
 */
function patchAsarEntry(asarPath, entryPath, patchLine, hooks = {}) {
  return rewriteAsarEntry(asarPath, entryPath,
    (s) => `${patchLine}\n${stripRefluxImports(s)}`, hooks);
}

/**
 * Strip the Reflux main-inject import line from an asar's main entry, leaving the
 * pristine original.  Used to make app.asar.bak a true original even when the
 * source asar was already patched, so uninstalling restores a Reflux-free app.
 * No-op if the asar has no Reflux line.
 */
function stripMainInject(asarPath, hooks = {}) {
  return rewriteAsarEntry(asarPath, findMainEntryInAsar(asarPath), stripRefluxImports, hooks);
}

module.exports = {
  MAIN_ENTRY_CANDIDATES,
  pickleUInt32,
  pickleString,
  getAsarEntry,
  findMainEntryInAsar,
  buildMainInjectLine,
  stripRefluxImports,
  rewriteAsarEntry,
  patchAsarEntry,
  stripMainInject,
};