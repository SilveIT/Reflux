/**
 * installer/cli/index.js
 *
 * CLI patcher: injects Reflux into Fluxer's installed app.asar by prepending an
 * `await import(...)` line to the main-process entry.  Shared asar machinery
 * (pickle format, header walking, entry discovery, streaming rewrite) lives in
 * ../asar-patch.js and is reused by the GUI installer worker too.
 *
 * Run with: node installer/cli/index.js
 * Override asar path: FLUXER_ASAR=/opt/fluxer-bin/resources/app.asar node installer/cli/index.js
 */

'use strict';

const path = require('path');
const fs   = require('fs');
const {findResourcesDir} = require('../paths.js');
const {findMainEntryInAsar, buildMainInjectLine, patchAsarEntry, stripMainInject} = require('../asar-patch.js');

// When compiled with pkg, __dirname is a virtual snapshot path.
// Use the exe's actual directory and navigate up to the repo root instead.
const _BASE         = process.pkg ? path.dirname(process.execPath) : path.resolve(__dirname, '..');
const REFLUX_ROOT   = path.resolve(_BASE, '..');
const REFLUX_MAIN   = path.join(REFLUX_ROOT, 'src', 'main-inject.mjs');
const REFLUX_PRELOAD = path.join(REFLUX_ROOT, 'src', 'preload.js');

/** Old preload path used by previous Reflux versions (cleanup only). */
const ASAR_PRELOAD_ENTRY = 'dist/preload/index.cjs';

async function main() {
  const resourcesDir = findResourcesDir();
  const asarPath     = path.join(resourcesDir, 'app.asar');
  const bakPath      = asarPath + '.bak';
  const unpackedDir  = asarPath + '.unpacked'; // Electron's standard name

  console.log(`[Reflux] Resources dir: ${resourcesDir}`);

  try {
    fs.accessSync(resourcesDir, fs.constants.W_OK);
  } catch {
    throw new Error(
      `No write permission for ${resourcesDir}.\n` +
      'Run the installer with sudo (or use the GUI installer, which can request elevation).'
    );
  }

  // ── Step 1: Backup ──────────────────────────────────────────────────────
  if (!fs.existsSync(bakPath)) {
    fs.copyFileSync(asarPath, bakPath);
    // Keep the backup pristine: strip any Reflux import line so uninstalling
    // restores a Reflux-free app even if the source asar was already patched.
    stripMainInject(bakPath);
    console.log(`[Reflux] Backup created: ${bakPath}`);
  } else {
    console.log(`[Reflux] Backup already present: ${bakPath}`);
  }

  // ── Step 2: Clean up any old preload injection (from a previous approach) ──
  // Sandboxed preloads cannot require() arbitrary files outside the asar.
  // Reflux's preload is now loaded via session.setPreloads() in main-inject.mjs,
  // so any previously injected require() line must be removed.
  const unpackedPreload = path.join(unpackedDir, ASAR_PRELOAD_ENTRY);
  if (fs.existsSync(unpackedPreload)) {
    const oldInjectLine = `require(${JSON.stringify(REFLUX_PRELOAD.replace(/\\/g, '/'))});\n`;
    const contents = fs.readFileSync(unpackedPreload, 'utf8');
    if (contents.startsWith(oldInjectLine)) {
      fs.writeFileSync(unpackedPreload, contents.slice(oldInjectLine.length), 'utf8');
      console.log('[Reflux] Removed old preload injection line.');
    }
  }

  // ── Step 3: Patch the main-process entry inside the asar ────────────────
  // The main entry is ESM (type: "module"), so we prepend a top-level await
  // dynamic import.  On Windows import() requires a file:// URL.
  console.log('[Reflux] Patching main entry in place…');
  const mainInjectLine = buildMainInjectLine(REFLUX_MAIN);
  const mainEntry = findMainEntryInAsar(asarPath);
  const patched = patchAsarEntry(asarPath, mainEntry, mainInjectLine);

  if (patched) {
    console.log(`[Reflux] Main entry patched: ${mainEntry}`);
  } else {
    console.log('[Reflux] Main entry already patched — no changes made.');
  }

  console.log('\n[Reflux] Installation complete! Restart Fluxer to activate Reflux.');
}

main().catch(err => {
  console.error('[Reflux] Installation failed:', err.message);
  process.exit(1);
});