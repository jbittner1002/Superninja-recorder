// background.js (service worker)
// 1. Clicking the toolbar icon opens the side panel.
// 2. Buffers CHAT_DELTA messages while the panel is closed, and flushes
//    them when the panel connects, so nothing is lost.

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

// Chrome kills content scripts in open tabs when the extension reloads.
// Re-inject into any already-open matching tabs so no refresh is needed.
const HOSTS = [
  "*://super.myninja.ai/*",
  "*://*.myninja.ai/*",
  "*://claude.ai/*",
  "*://chatgpt.com/*",
  "*://chat.openai.com/*",
  "*://gemini.google.com/*"
];

async function reinjectAll() {
  try {
    const tabs = await chrome.tabs.query({ url: HOSTS });
    for (const tab of tabs) {
      chrome.scripting
        .executeScript({
          target: { tabId: tab.id, allFrames: true },
          files: ["adapters.js", "content.js"]
        })
        .catch(() => {});
    }
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(reinjectAll);
chrome.runtime.onStartup.addListener(reinjectAll);

let panelPort = null;
const buffer = [];
const BUFFER_CAP = 400;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "panel") return;
  panelPort = port;

  // Flush anything captured while the panel was closed.
  while (buffer.length) {
    try {
      panelPort.postMessage(buffer.shift());
    } catch (_) {
      break;
    }
  }

  port.onDisconnect.addListener(() => {
    if (panelPort === port) panelPort = null;
  });
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type !== "CHAT_DELTA") return;
  const enriched = { ...msg, tabId: sender.tab ? sender.tab.id : null };

  if (panelPort) {
    try {
      panelPort.postMessage(enriched);
      return;
    } catch (_) {
      panelPort = null;
    }
  }
  buffer.push(enriched);
  if (buffer.length > BUFFER_CAP) buffer.shift();
});
