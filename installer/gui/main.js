'use strict';

const {app, BrowserWindow, ipcMain} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {Worker} = require('worker_threads');
const {findResourcesDir, findResourcesDirForUninstall} = require('../paths.js');

// ── Constants ─────────────────────────────────────────────────────────────────

const DEV_SRC = path.join(__dirname, '..', '..', 'src');

// ── Status check ──────────────────────────────────────────────────────────────

function checkStatus() {
    try {
        const resourcesDir = findResourcesDir();
        const asarPath = path.join(resourcesDir, 'app.asar');
        const installed = fs.existsSync(asarPath + '.bak');
        return {found: true, installed, resourcesDir, error: null};
    } catch (err) {
        return {found: false, installed: false, resourcesDir: null, error: err.message};
    }
}

// ── Worker spawn ──────────────────────────────────────────────────────────────

function spawnWorker(win, op, asarPath) {
    return new Promise((resolve) => {
        const send = (type, message) => {
            if (win && !win.isDestroyed()) win.webContents.send('reflux:progress', {type, message});
        };
        const complete = (success, message) => {
            if (win && !win.isDestroyed()) win.webContents.send('reflux:complete', {success, message});
            resolve();
        };

        const worker = new Worker(path.join(__dirname, 'worker.js'), {
            workerData: {op, asarPath, isPackaged: app.isPackaged, devSrc: DEV_SRC},
        });

        worker.on('message', (msg) => {
            if (msg.event === 'progress') send(msg.type, msg.message);
            else if (msg.event === 'complete') complete(msg.success, msg.message);
        });

        worker.on('error', (err) => {
            send('error', err.message);
            complete(false, err.message);
        });
    });
}

// ── Window ────────────────────────────────────────────────────────────────────

let win;
let operating = false;

app.whenReady().then(() => {
    win = new BrowserWindow({
        width: 480,
        height: 620,
        frame: false,
        transparent: true,
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        center: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
        },
    });

    win.loadFile(path.join(__dirname, 'index.html'));

    win.on('close', (e) => {
        if (operating) e.preventDefault();
    });

    ipcMain.handle('reflux:check-status', () => checkStatus());
    ipcMain.handle('reflux:version', () => app.getVersion());

    ipcMain.on('reflux:install', async () => {
        operating = true;
        try {
            const resourcesDir = findResourcesDir();
            const asarPath = path.join(resourcesDir, 'app.asar');
            await spawnWorker(win, 'install', asarPath);
        } catch (err) {
            if (win && !win.isDestroyed()) {
                win.webContents.send('reflux:progress', {type: 'error', message: err.message});
                win.webContents.send('reflux:complete', {success: false, message: err.message});
            }
        } finally {
            operating = false;
        }
    });

    ipcMain.on('reflux:uninstall', async () => {
        operating = true;
        try {
            const resourcesDir = findResourcesDirForUninstall();
            const asarPath = path.join(resourcesDir, 'app.asar');
            await spawnWorker(win, 'uninstall', asarPath);
        } catch (err) {
            if (win && !win.isDestroyed()) {
                win.webContents.send('reflux:progress', {type: 'error', message: err.message});
                win.webContents.send('reflux:complete', {success: false, message: err.message});
            }
        } finally {
            operating = false;
        }
    });

    ipcMain.on('reflux:update', async () => {
        operating = true;
        try {
            await spawnWorker(win, 'update', null);
        } catch (err) {
            if (win && !win.isDestroyed()) {
                win.webContents.send('reflux:progress', {type: 'error', message: err.message});
                win.webContents.send('reflux:complete', {success: false, message: err.message});
            }
        } finally {
            operating = false;
        }
    });

    ipcMain.on('reflux:minimize', () => win.minimize());
    ipcMain.on('reflux:close', () => app.quit());
});

app.on('window-all-closed', () => app.quit());