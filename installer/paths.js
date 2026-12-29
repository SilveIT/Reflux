'use strict';

/**
 * installer/paths.js
 *
 * Shared Fluxer install-location logic for CLI, GUI and worker.
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || 'C:\\Users\\Default', 'AppData', 'Local');
const DATA_HOME = process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share');
const CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');

/** Resolves resources directories derived from Linux binary locations/symlinks. */
function getLinuxExecutableResourceDirs() {
    if (process.platform !== 'linux') return [];
    const potentialExecutables = [
        '/usr/bin/fluxer',
        '/usr/local/bin/fluxer',
        '/usr/bin/fluxer-canary',
        path.join(HOME, '.local', 'bin', 'fluxer'),
    ];
    const dirs = [];
    for (const execPath of potentialExecutables) {
        try {
            if (fs.existsSync(execPath)) {
                const realPath = fs.realpathSync(execPath);
                const resourcesDir = path.join(path.dirname(realPath), 'resources');
                if (fs.existsSync(resourcesDir)) dirs.push(resourcesDir);
            }
        } catch { /* skip unresolvable paths */ }
    }
    return dirs;
}

/** Platform-specific product search directories. */
function getProductDirs() {
    if (process.platform === 'win32') {
        return [
            path.join(LOCALAPPDATA, 'fluxer_desktop'),
            path.join(LOCALAPPDATA, 'fluxer_app'),
            path.join(LOCALAPPDATA, 'fluxer_app_canary'),
            path.join(LOCALAPPDATA, 'Fluxer'),
            path.join(LOCALAPPDATA, 'Fluxer Canary'),
            path.join('C:\\', 'Program Files', 'Fluxer', 'resources'),
            path.join('C:\\', 'Program Files (x86)', 'Fluxer', 'resources'),
        ];
    }
    if (process.platform === 'linux') {
        return [
            ...getLinuxExecutableResourceDirs(),
            '/opt/Fluxer/resources',
            '/opt/fluxer/resources',
            '/opt/fluxer-bin/resources',
            '/opt/fluxer_app/resources',
            '/opt/fluxer_desktop/resources',
            '/usr/lib/Fluxer/resources',
            '/usr/lib/fluxer/resources',
            '/usr/share/Fluxer/resources',
            '/usr/share/fluxer/resources',
            path.join(DATA_HOME, 'fluxer', 'resources'),
            path.join(DATA_HOME, 'fluxer_desktop', 'resources'),
            path.join(CONFIG_HOME, 'fluxer', 'resources'),
            path.join(CONFIG_HOME, 'fluxer_desktop', 'resources'),
        ];
    }
    return [];
}

/** Subdirectory names to look for inside a product dir (Squirrel app-*, Velopack current). */
const VERSION_DIRS = (e) => e.isDirectory() && (e.name.startsWith('app-') || e.name === 'current');

/** Find the resources dir inside a product dir (checks app.asar presence). */
function findLatestResourcesDir(productDir) {
    if (!fs.existsSync(productDir)) return null;
    try {
        const appDirs = fs.readdirSync(productDir, {withFileTypes: true})
            .filter(VERSION_DIRS)
            .map((e) => e.name)
            .sort()
            .reverse();
        for (const dir of appDirs) {
            const resources = path.join(productDir, dir, 'resources');
            if (fs.existsSync(path.join(resources, 'app.asar'))) return resources;
        }
    } catch { /* skip unreadable dirs */ }
    return null;
}

/** Find the resources dir for uninstall (checks app.asar.bak presence). */
function findLatestResourcesDirForUninstall(productDir) {
    if (!fs.existsSync(productDir)) return null;
    try {
        const appDirs = fs.readdirSync(productDir, {withFileTypes: true})
            .filter(VERSION_DIRS)
            .map((e) => e.name)
            .sort()
            .reverse();
        for (const dir of appDirs) {
            const resources = path.join(productDir, dir, 'resources');
            if (fs.existsSync(path.join(resources, 'app.asar.bak'))) return resources;
        }
    } catch { /* skip unreadable dirs */ }
    return null;
}

/** Locate Fluxer's resources directory (install path). */
function findResourcesDir() {
    if (process.env.FLUXER_ASAR) return path.dirname(process.env.FLUXER_ASAR);
    for (const dir of getProductDirs()) {
        if (fs.existsSync(path.join(dir, 'app.asar'))) return dir;
        const resources = findLatestResourcesDir(dir);
        if (resources) return resources;
    }
    throw new Error("Could not locate Fluxer's resources directory.");
}

/** Locate Fluxer's resources directory (uninstall path — needs .bak). */
function findResourcesDirForUninstall() {
    if (process.env.FLUXER_ASAR) return path.dirname(process.env.FLUXER_ASAR);
    for (const dir of getProductDirs()) {
        if (fs.existsSync(path.join(dir, 'app.asar.bak'))) return dir;
        const resources = findLatestResourcesDirForUninstall(dir);
        if (resources) return resources;
    }
    throw new Error('Could not find app.asar.bak — Reflux may not be installed.');
}

module.exports = {HOME, LOCALAPPDATA, DATA_HOME, CONFIG_HOME, getProductDirs, findLatestResourcesDir, findLatestResourcesDirForUninstall, findResourcesDir, findResourcesDirForUninstall};