// Предзагрузка для <webview partition="persist:lite-quorum"> внутри окна модуля Quorum.
// Предоставляет строгий белый список каналов моста window.quorumHost без доступа к Node/window.lite.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const OUTGOING_CHANNELS = new Set([
  'quorum:ready',
  'quorum:openFile',
  'quorum:runsChanged',
  'quorum:activity',
  'quorum:copy',
  'quorum:repoChanged',
  'quorum:applySelfUpdate',
]);

const INCOMING_CHANNELS = new Set([
  'quorum:theme',
  'quorum:switchProject',
  'quorum:projectsList',
  'quorum:draft',
]);

/** @type {Set<(msg: { source: string, type: string, payload: any }) => void>} */
const anyListeners = new Set();

for (const ch of INCOMING_CHANNELS) {
  ipcRenderer.on(ch, (_event, payload) => {
    const msg = { source: 'liteeditor', type: ch, payload };
    for (const fn of anyListeners) {
      try { fn(msg); } catch (_) {}
    }
  });
}

contextBridge.exposeInMainWorld('quorumHost', {
  post(channel, payload = {}) {
    if (!OUTGOING_CHANNELS.has(channel)) return false;
    try {
      ipcRenderer.sendToHost(channel, payload && typeof payload === 'object' ? payload : {});
      return true;
    } catch (_) {
      return false;
    }
  },
  on(channelOrCb, maybeCb) {
    if (typeof channelOrCb === 'function') {
      anyListeners.add(channelOrCb);
      return () => anyListeners.delete(channelOrCb);
    }
    if (!INCOMING_CHANNELS.has(channelOrCb) || typeof maybeCb !== 'function') {
      return () => {};
    }
    const handler = (_event, payload) => {
      try { maybeCb(payload); } catch (_) {}
    };
    ipcRenderer.on(channelOrCb, handler);
    return () => ipcRenderer.removeListener(channelOrCb, handler);
  },
});
