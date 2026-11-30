const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const profile = process.env.BD_PREVIEW_HOME;
if (!profile) throw new Error('Launch with run-preview.cmd.');
const status = path.join(profile, 'preview-status.json');
app.setPath('home', profile);
app.setPath('appData', path.join(profile, 'AppData', 'Roaming'));
app.on('browser-window-created', (_, win) => {
  win.webContents.once('did-finish-load', () => {
    const check = async (attempt = 0) => {
      if (win.isDestroyed()) return;
      const state = await win.webContents.executeJavaScript('({ title: document.title, content: (document.querySelector("#root")?.innerText || "").slice(0, 500), hasBridge: Boolean(window.deskKernel) })');
      if (!state.content.trim() && attempt < 30) { setTimeout(() => void check(attempt + 1), 500); return; }
      fs.writeFileSync(status, JSON.stringify({ ...state, title: win.getTitle(), url: win.webContents.getURL(), pid: process.pid }, null, 2));
      try { const image = await win.webContents.capturePage(); if (!image.isEmpty()) fs.writeFileSync(path.join(profile, 'preview.png'), image.toPNG()); } catch {}
    };
    setTimeout(() => void check().catch(err => console.error(err)), 700);
  });
});
require(path.join(__dirname, 'preview', 'dist-electron', 'main.cjs'));
