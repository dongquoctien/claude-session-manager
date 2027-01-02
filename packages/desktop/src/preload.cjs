// Preload for the desktop app's windows (the widget's button, panel and peek).
// Exposes only the widget controls — no Node, no Electron objects.
// The page code (packages/ui/public) checks for `window.csmDesktop`; in a
// browser it doesn't exist and nothing changes.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('csmDesktop', {
  widget: {
    // button
    press: () => ipcRenderer.send('widget:press'),
    release: () => ipcRenderer.send('widget:release'),
    menu: () => ipcRenderer.send('widget:menu'),
    hover: (on) => ipcRenderer.send('widget:hover', !!on),
    onState: (fn) => { ipcRenderer.on('widget:state', (_e, s) => fn(s)); },
    // panel
    toggle: () => ipcRenderer.send('widget:toggle'),
    collapse: () => ipcRenderer.send('widget:collapse'),
    // a session was opened from the list: the app folds it back if the user chose that
    opened: () => ipcRenderer.send('widget:opened'),
    onPrefs: (fn) => { ipcRenderer.on('widget:prefs', (_e, s) => fn(s)); },
    placeRect: () => ipcRenderer.invoke('widget:place-rect'),
    onPanel: (fn) => { ipcRenderer.on('widget:panel', (_e, s) => fn(s)); },
    onTheme: (fn) => { ipcRenderer.on('widget:theme', () => fn()); },
    // the button's menu / the reminder: Today's plan
    onPlan: (fn) => { ipcRenderer.on('widget:plan', () => fn()); },
    // the button's menu: Auto…
    onAuto: (fn) => { ipcRenderer.on('widget:auto', () => fn()); },
    // the button's menu: Quiet mode on / off
    onQuiet: (fn) => { ipcRenderer.on('widget:quiet', (_e, on) => fn(!!on)); },
    // a GitHub notification / the menu: the activity popup (at one event), or its settings
    onActivity: (fn) => { ipcRenderer.on('widget:activity', (_e, d) => fn(d && typeof d === 'object' ? d : {})); },
    // the button's menu: "New session…" / a routine with no session yet
    onNewSession: (fn) => { ipcRenderer.on('widget:new-session', (_e, preset) => fn(preset || {})); },
    // peek (hover preview)
    peekHover: (on) => ipcRenderer.send('widget:peek-hover', !!on),
    peekSize: (height) => ipcRenderer.send('widget:peek-size', Number(height) || 0),
    peekDone: () => ipcRenderer.send('widget:peek-done'),
  },
});
