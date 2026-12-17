const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  send: (channel, ...args) => ipcRenderer.send(channel, ...args),
  receive: (channel, func) => ipcRenderer.on(channel, (event, ...args) => func(...args)),
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args)
});

// Font Awesome Pro icons
const PRO_ICONS = ['box-arrow-down', 'box-arrow-up', 'timer', 'cloud-slash', 'folder-arrow-right', 'folders', 'laptop-arrow-down'];

window.addEventListener('DOMContentLoaded', async () => {
  const svgs = await ipcRenderer.invoke('get-svgs', PRO_ICONS, { pro: true });
  const style = document.createElement('style');
  style.textContent = Object.entries(svgs).filter(([, svg]) => svg).map(([name, svg]) => {
    // Sized and aligned like the font's glyphs
    const [, width, height] = /viewBox="0 0 (\d+) (\d+)"/.exec(svg) || [null, 1, 1];
    const image = `url("data:image/svg+xml,${encodeURIComponent(svg)}") center / contain no-repeat`;
    return `.pro-${name}::before { content: "" !important; display: inline-block; width: ${width / height}em; height: 1em; vertical-align: -0.125em; background-color: currentColor; -webkit-mask: ${image}; mask: ${image}; }`;
  }).join('\n');
  document.head.appendChild(style);
});

contextBridge.exposeInMainWorld('i18n', {
  changeLanguage: (lng) => ipcRenderer.invoke('change-language', lng),
  translate: (key, options) => ipcRenderer.invoke('translate', key, options)
});
