/**
 * src/main-inject.mjs
 *
 * Reflux main-process bootstrap.  Injected via a prepended
 * `await import(...)` line into Fluxer's dist/main/index.js.
 *
 * Responsibilities:
 *   1. Wire IPC handlers for settings + plugin management.
 *   2. Strip Content-Security-Policy headers so renderer.js can run.
 *   3. On every new Fluxer renderer dom-ready, inject renderer.js into the
 *      web context (fluxer-app://app/ or https://web.fluxer.app) AND any
 *      enabled plugin renderer scripts.
 *   4. Start main-process-side plugin logic.
 *
 * This file is ESM because Fluxer's main process uses `"type":"module"`.
 */

import {createRequire}  from 'node:module';
import {fileURLToPath}  from 'node:url';
import * as nodePath    from 'node:path';
import * as nodeFs      from 'node:fs';
import {spawn}          from 'node:child_process';
import {app, ipcMain, session, webContents} from 'electron';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = nodePath.dirname(__filename);

// CJS require for our own CommonJS modules.
const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const REFLUX_ROOT    = nodePath.resolve(__dirname, '..');
const RENDERER_PATH  = nodePath.join(REFLUX_ROOT, 'src', 'renderer.js');
const PRELOAD_PATH   = nodePath.join(REFLUX_ROOT, 'src', 'preload.js');
const PLUGIN_SCHEMA_PATH = nodePath.join(REFLUX_ROOT, 'src', 'core', 'pluginSchema.js');
const SAFE_HTML_PATH = nodePath.join(REFLUX_ROOT, 'src', 'core', 'safeHtml.js');
const PLUGIN_METADATA_PATH = nodePath.join(REFLUX_ROOT, 'src', 'core', 'pluginMetadata.js');
const MESSAGE_HISTORY_PATH = nodePath.join(REFLUX_ROOT, 'src', 'core', 'messageHistory.js');

// Shared renderer-side helpers, injected before renderer.js.  Everything in
// this list must be a self-contained script that installs its own window
// global.
const RENDERER_HELPER_PATHS = [
  PLUGIN_SCHEMA_PATH,
  SAFE_HTML_PATH,
  PLUGIN_METADATA_PATH,
  MESSAGE_HISTORY_PATH,
];

// ---------------------------------------------------------------------------
// Bootstrap core modules
// ---------------------------------------------------------------------------

const settings      = require('./core/settings.js');
const pluginData    = require('./core/pluginData.js');
const pluginManager = require('./core/pluginManager.js');
const pluginIpc     = require('./core/pluginIpc.js');
const pluginWatcher = require('./core/pluginWatcher.js');
const log           = require('./core/log.js');

// Register IPC handlers immediately (before app.whenReady so handlers are in
// place by the time any renderer tries to call them).
log.registerIpc(ipcMain);
settings.registerIpc(ipcMain);
pluginData.registerIpc(ipcMain);
pluginIpc.registerIpc(ipcMain);
// Unregister a plugin from all live Fluxer tabs, calling its stop() in the renderer.
async function unregisterRendererPlugin(name) {
  // No `void`: executeJavaScript must receive the unregister promise so an
  // async stop() is awaited before the plugin is reported as disabled.
  const script = `window.__reflux?.pluginManager.unregister(${JSON.stringify(name)})`;
  for (const wc of getFluxerWebContents()) {
    await wc.executeJavaScript(script).catch(e =>
      console.error(`[Reflux:Main] Live-disable "${name}" failed:`, e.message));
  }
}

pluginManager.registerIpc(ipcMain, {
  // Inject (or re-inject) a plugin's renderer script into all live Fluxer tabs.
  // The plugin's renderer-side IIFE must reset its own guard flag in stop() for
  // re-injection to take effect after a disable → re-enable cycle.
  async onRendererEnable(plugin) {
    await injectRendererPlugin(plugin, {unregisterFirst: false});
  },

  // Unregister a plugin from all live Fluxer tabs, calling its stop() in the renderer.
  async onRendererDisable(name) {
    await unregisterRendererPlugin(name);
  },

  // Hot reload: stop the old renderer instance, then execute the new bundle.
  async onRendererReload(plugin) {
    await injectRendererPlugin(plugin, {unregisterFirst: true});
  },
});

// Plugins are started after app.whenReady() — some (notably invisibleTyping)
// need Electron's session APIs, which cannot be used before the app is ready.

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Is this WebContents one of Fluxer's app renderers?
 *
 * Fluxer's packaged desktop app serves the renderer from `fluxer-app://app/`;
 * the browser build uses `https://web.fluxer.app`. Several hosts serve this app — web.fluxer.app,
 * web.canary.fluxer.app, fluxer.com and canary.fluxer.com — so one literal misses live toggles on
 * the others. Registrable-suffix matching keeps every app host while excluding status/static/media/gift
 * hosts, which are separate domains rather than subdomains of these two.
 * The updater/splash window uses `file://` and must not receive the renderer bootstrap or plugins.
 *
 * @param {Electron.WebContents} wc
 * @returns {boolean}
 */
function isFluxerRenderer(wc) {
  try {
    const url = wc.getURL();
    if (url.startsWith('fluxer-app://app')) return true;
    const host = new URL(url).hostname;
    return host === 'fluxer.app' || host.endsWith('.fluxer.app') ||
           host === 'fluxer.com' || host.endsWith('.fluxer.com');
  } catch { return false; }
}

/**
 * Return all live Fluxer renderer web contents.
 * Used to push live enable/disable changes without requiring a restart.
 * @returns {Electron.WebContents[]}
 */
function getFluxerWebContents() {
  return webContents.getAllWebContents().filter(wc => {
    try { return !wc.isDestroyed() && isFluxerRenderer(wc); }
    catch { return false; }
  });
}

/** Cache renderer bootstrap contents to avoid re-reading on every new window. */
let _rendererScript = null;
function getRendererScript() {
  if (_rendererScript !== null) return _rendererScript;
  try {
    // Helpers install window.__refluxPluginSchema, window.__refluxSafeHtml,
    // window.__refluxPluginMetadata and window.__refluxMessageHistory before
    // renderer.js runs.
    const helpers = RENDERER_HELPER_PATHS.map((helperPath) => nodeFs.readFileSync(helperPath, 'utf8'));
    const rendererScript = nodeFs.readFileSync(RENDERER_PATH, 'utf8');
    _rendererScript = `${helpers.join('\n')}\n${rendererScript}`;
    return _rendererScript;
  } catch (err) {
    console.error('[Reflux:Main] Cannot read renderer bootstrap/helpers:', err.message);
    return null;
  }
}

/**
 * Read and inject one plugin's renderer-side script into every live Fluxer tab.
 * @param {object} plugin
 * @param {{unregisterFirst?: boolean}} [options]
 */
async function injectRendererPlugin(plugin, {unregisterFirst = false} = {}) {
  if (!plugin?.rendererSrc) return;
  let src;
  try { src = nodeFs.readFileSync(plugin.rendererSrc, 'utf8'); }
  catch (err) {
    console.error(`[Reflux:Main] Cannot read renderer src for "${plugin.name}":`, err.message);
    return;
  }

  for (const wc of getFluxerWebContents()) {
    if (unregisterFirst) {
      const unregister = `window.__reflux?.pluginManager.unregister(${JSON.stringify(plugin.name)})`;
      await wc.executeJavaScript(unregister).catch(e =>
        console.error(`[Reflux:Main] Live-unload "${plugin.name}" failed:`, e.message));
    }
    await wc.executeJavaScript(src).catch(e =>
      console.error(`[Reflux:Main] Live-inject "${plugin.name}" failed:`, e.message));
  }
}

/**
 * Inject renderer.js plus all enabled plugin renderer scripts into a WebContents.
 * @param {Electron.WebContents} wc
 */
async function injectAll(wc) {
  if (wc.isDestroyed() || !isFluxerRenderer(wc)) return;

  // 1. Core renderer bootstrap (webpack patcher + plugin manager).
  const core = getRendererScript();
  if (core) {
    await wc.executeJavaScript(core).catch(e =>
      console.error('[Reflux:Main] renderer.js injection failed:', e.message));
  }

  // 2. Per-plugin renderer scripts (if the plugin provides one).
  for (const plugin of pluginManager.list()) {
    if (!plugin.enabled || !plugin.rendererSrc) continue;
    try {
      const src = nodeFs.readFileSync(plugin.rendererSrc, 'utf8');
      await wc.executeJavaScript(src).catch(e =>
        console.error(`[Reflux:Main] Plugin "${plugin.name}" renderer injection failed:`, e.message));
    } catch (err) {
      console.error(`[Reflux:Main] Cannot read renderer src for "${plugin.name}":`, err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// CSP stripping
// ---------------------------------------------------------------------------

/**
 * Remove Content-Security-Policy and X-Frame-Options headers from all
 * responses in the given session.  Required for executeJavaScript to work
 * against Fluxer's production web app without CSP violations.
 *
 * @param {Electron.Session} targetSession
 */
function stripCsp(targetSession) {
  targetSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = {...details.responseHeaders};
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === 'content-security-policy' ||
          lower === 'content-security-policy-report-only' ||
          lower === 'x-frame-options') {
        delete headers[key];
      }
    }
    callback({responseHeaders: headers});
  });
}

// ---------------------------------------------------------------------------
// Update survival
// ---------------------------------------------------------------------------

const isWin = process.platform === 'win32';
const PACKAGES_DIR = isWin
  ? nodePath.join(process.env.LOCALAPPDATA || '', 'fluxer_desktop', 'packages')
  : nodePath.join(process.env.XDG_DATA_HOME || nodePath.join(process.env.HOME || '', '.local', 'share'), 'fluxer_desktop', 'packages');
const PATCH_SCRIPT = nodePath.join(REFLUX_ROOT, 'installer', isWin ? 'patch-nupkg.ps1' : 'patch-nupkg.sh');
const patchedPackages = new Set();

/** Patch one nupkg out-of-process; resolves when the patcher exits. */
function patchNupkg(full) {
	const key = `${nodePath.basename(full)}:${nodeFs.statSync(full).size}`;
	if (patchedPackages.has(key)) return Promise.resolve();
	patchedPackages.add(key);
	return new Promise((resolve) => {
		const child = isWin
			? spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-File', PATCH_SCRIPT, '-Nupkg', full], {stdio: 'ignore'})
			: spawn('bash', [PATCH_SCRIPT, full], {stdio: 'ignore'});
		child.on('close', () => resolve());
		child.on('error', () => resolve());
	});
}

/** Patch every unpatched nupkg in packages\ and await completion. */
async function patchPendingPackages() {
	let names;
	try { names = nodeFs.readdirSync(PACKAGES_DIR); } catch { return; }
	for (const name of names) {
		if (!name.endsWith('.nupkg')) continue;
		try { await patchNupkg(nodePath.join(PACKAGES_DIR, name)); } catch { /* stat/read race */ }
	}
}

/**
 * Velopack downloads update nupkgs into packages\ and applies them on quit via
 * UpdateManager.waitExitThenApplyUpdate.  velopack is a CJS module inside
 * app.asar, loaded lazily by Fluxer's shell-self-update code (not at startup),
 * and our ESM module lives outside the asar so createRequire(import.meta.url)
 * can't resolve it.  We grab the loaded module from the CJS require cache and
 * wrap waitExitThenApplyUpdate so every unpatched nupkg is patched before apply.
 *
 * Hooked at will-quit (registered early, so it runs before Fluxer's own
 * will-quit apply handler): by then velopack is guaranteed loaded, and the wrap
 * happens before the apply call proceeds.  No watcher, no race.
 */
function startNupkgSurvival() {
	app.on('will-quit', () => {
		try {
			const cache = require('module')._cache;
			let UpdateManager = null;
			for (const key of Object.keys(cache)) {
				const mod = cache[key];
				if (mod && mod.exports && mod.exports.UpdateManager && key.includes('velopack')) {
					UpdateManager = mod.exports.UpdateManager;
					break;
				}
			}
			if (!UpdateManager) {
				console.warn('[Reflux:Main] velopack UpdateManager not in require cache; update may not survive');
				return;
			}
			const origApply = UpdateManager.prototype.waitExitThenApplyUpdate;
			UpdateManager.prototype.waitExitThenApplyUpdate = function (...args) {
				return patchPendingPackages().then(() => origApply.apply(this, args));
			};
		} catch (err) {
			console.warn('[Reflux:Main] velopack apply hook unavailable:', err.message);
		}
	});
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

let hotReloadWatcher = null;

app.on('web-contents-created', (_event, wc) => {
  wc.on('dom-ready', () => {
    if (!settings.get('reflux.enabled', true)) return;
    injectAll(wc);
  });
});

app.whenReady().then(async () => {
  // Register our preload via setPreloads() so it runs in the sandboxed preload
  // context without touching Fluxer's preload file.  This is the correct way
  // to inject into a sandboxed Electron preload — require() of arbitrary paths
  // is blocked by the sandbox bundle's restricted module loader.
  session.defaultSession.setPreloads([PRELOAD_PATH]);

  stripCsp(session.defaultSession);

  startNupkgSurvival();

  // Load and start all enabled plugins (main-process side).  This must happen
  // after app ready because plugins may touch Electron session APIs.
  await pluginManager.loadAll();

  if (settings.get('reflux.hotReload', true)) {
    hotReloadWatcher = pluginWatcher.start({
      getDirectories: () => pluginManager.directories(),
      async onChange(dir) {
        if (!settings.get('reflux.hotReload', true)) return;
        const name = pluginManager.nameForDirectory(dir);
        if (name) {
          const result = await pluginManager.reload(name);
          if (result?.enabled && !result.error && result.plugin) {
            await injectRendererPlugin(result.plugin, {unregisterFirst: true});
          }
          return;
        }

        // New plugin directory: load it and inject its renderer if enabled.
        const plugin = await pluginManager.loadDirectory(dir);
        if (!plugin) return;
        const info = pluginManager.list().find((entry) => entry.name === plugin.name);
        if (info?.enabled) await injectRendererPlugin(plugin, {unregisterFirst: true});
      },
    });
  }

  console.log(
    `[Reflux:Main] Ready. Settings: ${settings.SETTINGS_FILE}\n` +
    `[Reflux:Main] Active plugins: ${pluginManager.list().filter(p => p.started).map(p => p.name).join(', ') || '(none)'}`
  );
}).catch(err => {
  console.error('[Reflux:Main] app.whenReady() error:', err);
});

let quitAfterStop = false;

app.on('before-quit', (event) => {
  hotReloadWatcher?.stop();
  hotReloadWatcher = null;
  if (quitAfterStop) return;
  quitAfterStop = true;
  // Give async stop() implementations a chance to flush persistence before
  // the process exits.
  event.preventDefault();
  (async () => {
    const rendererPlugins = pluginManager.list().filter((plugin) => plugin.rendererSrc && plugin.enabled);
    await Promise.allSettled(rendererPlugins.map((plugin) => unregisterRendererPlugin(plugin.name)));
    await pluginManager.stopAll();
  })()
    .catch((err) => console.error('[Reflux:Main] Shutdown failed:', err))
    .finally(() => app.quit());
});

console.log('[Reflux:Main] Bootstrap loaded.');
