// panel.js
// The panel owns the output directory (File System Access API) and does the
// actual Markdown writing. Content scripts send deltas -> background relays
// (or buffers) -> here we append to "<Task Name>.md" in the chosen folder.
//
// Order of operations matters: we restore the saved folder handle FIRST,
// and only then connect to the background (which immediately flushes its
// buffer). Any delta that arrives before the folder is usable is queued in
// `pending` and written the moment access is (re)granted — nothing is dropped.

// ---------- IndexedDB: persist the directory handle across sessions ----------
const DB = "chat-recorder";
const STORE = "handles";

function idb() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}
async function saveHandle(handle) {
  const db = await idb();
  await new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(handle, "dir");
    tx.oncomplete = res;
    tx.onerror = () => rej(tx.error);
  });
}
async function loadHandle() {
  const db = await idb();
  return new Promise((res) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get("dir");
    req.onsuccess = () => res(req.result || null);
    req.onerror = () => res(null);
  });
}

// ---------- State ----------
let dirHandle = null;
let dirReady = false;          // handle exists AND readwrite permission granted
let recording = false;
let pending = [];              // deltas waiting for folder access
const PENDING_CAP = 500;
let written = {};              // { taskName: [fp, ...] } — fingerprints on disk
let outFormat = "md";          // "md" | "html" | "both"
let lastLogMsg = "";           // collapse repeated log lines

const $ = (id) => document.getElementById(id);
const logEl = $("log");

function log(text, cls = "", taskName = "") {
  const key = cls + "|" + taskName + "|" + text;
  if (key === lastLogMsg) return; // don't spam identical lines
  lastLogMsg = key;

  const div = document.createElement("div");
  div.className = "entry " + cls;
  const time = new Date().toLocaleTimeString();
  div.innerHTML = taskName
    ? `<span class="task"></span> <span class="meta">— ${time}</span><br><span class="meta"></span>`
    : `<span class="meta">${time}</span> <span class="msg"></span>`;
  if (taskName) {
    div.querySelector(".task").textContent = taskName;
    div.querySelectorAll(".meta")[1].textContent = text;
  } else {
    div.querySelector(".msg").textContent = text;
  }
  logEl.prepend(div);
  while (logEl.children.length > 60) logEl.lastChild.remove();
}

// ---------- Markdown writing ----------
function safeFileName(task) {
  return (
    task
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "Untitled task"
  );
}

function toMarkdown(delta) {
  const lines = [];
  for (const m of delta.messages) {
    if (m.continued) {
      lines.push(`*…continued — ${new Date(m.ts).toLocaleString()}*\n`);
      lines.push(m.text + "\n");
      continue;
    }
    const who = m.role === "user" ? "🧑 You" : "🤖 Assistant";
    lines.push(`### ${who} — ${new Date(m.ts).toLocaleString()}\n`);
    lines.push(m.text + "\n");
  }
  return lines.join("\n") + "\n---\n\n";
}

function escapeHtml(s) {
  return (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// Standalone chat-log stylesheet. The file is append-only, so we never write
// closing </body></html> tags — browsers render it fine regardless.
function htmlHeader(task, delta) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<title>${escapeHtml(task)}</title>
<style>
  body { max-width: 880px; margin: 24px auto; padding: 0 16px;
         font: 15px/1.6 -apple-system, "Segoe UI", Roboto, sans-serif;
         color: #1c2321; background: #f7f5f0; }
  .src { color: #6b7069; font-size: 13px; margin-bottom: 20px; }
  .msg { background: #fff; border: 1px solid #d8d4c8; border-radius: 10px;
         padding: 14px 18px; margin: 14px 0; overflow-wrap: break-word; }
  .msg.user { background: #eef3f8; border-color: #c4d4e4; }
  .who { font-weight: 600; font-size: 13px; margin-bottom: 8px; color: #444; }
  .who time { font-weight: 400; color: #8a8f88; }
  .cont { border-left: 3px solid #d8d4c8; margin-top: 10px; padding: 6px 12px;
          color: #333; white-space: pre-wrap; }
  .cont-label { font-size: 12px; color: #8a8f88; font-style: italic; }
  pre { background: #f2f0ea; border: 1px solid #e3dfd4; border-radius: 6px;
        padding: 10px 12px; overflow-x: auto; font-size: 13px; }
  code { font-family: "SF Mono", Consolas, monospace; font-size: 0.92em; }
  table { border-collapse: collapse; margin: 8px 0; }
  th, td { border: 1px solid #d8d4c8; padding: 5px 10px; text-align: left; }
  img { max-width: 100%; height: auto; border-radius: 6px; }
  a { color: #2c5f8a; }
  blockquote { border-left: 3px solid #d8d4c8; margin: 8px 0; padding: 2px 12px; color: #555; }
</style></head><body>
<h1>${escapeHtml(task)}</h1>
<p class="src">Source: ${escapeHtml(delta.site)} — <a href="${escapeHtml(delta.url)}">${escapeHtml(delta.url)}</a><br>
Recording started: ${new Date().toLocaleString()}</p>
`;
}

function toHtml(delta) {
  let out = "";
  for (const m of delta.messages) {
    const when = new Date(m.ts).toLocaleString();
    if (m.continued) {
      out += `<div class="msg ${m.role === "user" ? "user" : ""}">` +
             `<div class="cont-label">…continued — ${when}</div>` +
             `<div class="cont">${escapeHtml(m.text)}</div></div>\n`;
      continue;
    }
    const who = m.role === "user" ? "\u{1F9D1} You" : "\u{1F916} Assistant";
    const body = m.html
      ? m.html
      : `<div style="white-space:pre-wrap">${escapeHtml(m.text)}</div>`;
    out += `<div class="msg ${m.role === "user" ? "user" : ""}">` +
           `<div class="who">${who} <time>— ${when}</time></div>${body}</div>\n`;
  }
  return out;
}

async function checkPermission() {
  if (!dirHandle) return "none";
  try {
    return await dirHandle.queryPermission({ mode: "readwrite" });
  } catch (_) {
    return "none";
  }
}

// Must be called from a user gesture (button click) when state is "prompt".
async function grantPermission() {
  if (!dirHandle) return false;
  try {
    const r = await dirHandle.requestPermission({ mode: "readwrite" });
    dirReady = r === "granted";
  } catch (_) {
    dirReady = false;
  }
  return dirReady;
}

async function appendToTaskFile(delta) {
  const task = delta.task || "Untitled task";

  // Filter out anything already written (survives page reloads / restarts).
  const seen = new Set(written[task] || []);
  const fresh = delta.messages.filter((m) => !seen.has(m.fp));
  if (!fresh.length) return;

  async function appendFile(fileName, headerFn, bodyFn) {
    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    const file = await fileHandle.getFile();
    const writable = await fileHandle.createWritable({ keepExistingData: true });
    await writable.seek(file.size);
    let out = file.size === 0 ? headerFn() : "";
    out += bodyFn();
    await writable.write(out);
    await writable.close();
  }

  const base = safeFileName(task);
  const wroteTo = [];
  if (outFormat === "md" || outFormat === "both") {
    await appendFile(
      base + ".md",
      () => `# ${task}\n\n> Source: ${delta.site} — ${delta.url}\n> Recording started: ${new Date().toLocaleString()}\n\n---\n\n`,
      () => toMarkdown({ ...delta, messages: fresh })
    );
    wroteTo.push(base + ".md");
  }
  if (outFormat === "html" || outFormat === "both") {
    await appendFile(
      base + ".html",
      () => htmlHeader(task, delta),
      () => toHtml({ ...delta, messages: fresh })
    );
    wroteTo.push(base + ".html");
  }

  fresh.forEach((m) => seen.add(m.fp));
  written[task] = Array.from(seen).slice(-800);
  chrome.storage.local.set({ written });

  log(`${fresh.length} new message${fresh.length > 1 ? "s" : ""} → ${wroteTo.join(", ")}`, "ok", task);
}

async function handleDelta(msg) {
  if (!recording) return;

  if (!dirReady) {
    pending.push(msg);
    if (pending.length > PENDING_CAP) pending.shift();
    if (!dirHandle) {
      log("Chat captured — choose an output folder to start writing.", "err", msg.task);
    } else {
      log("Chat captured — click “Re-grant access” to resume writing.", "err", msg.task);
    }
    refreshUI();
    return;
  }

  try {
    await appendToTaskFile(msg);
  } catch (e) {
    // Permission can be revoked mid-session; requeue instead of losing data.
    if (e && (e.name === "NotAllowedError" || e.name === "SecurityError")) {
      dirReady = false;
      pending.push(msg);
      log("Folder access was revoked — click “Re-grant access”.", "err", msg.task);
      refreshUI();
    } else {
      log("Write failed: " + e.message, "err", msg.task);
    }
  }
}

async function flushPending() {
  if (!dirReady || !pending.length) return;
  const queue = pending;
  pending = [];
  log(`Writing ${queue.length} queued capture${queue.length > 1 ? "s" : ""}…`, "ok");
  for (const d of queue) await handleDelta(d);
}

// ---------- UI wiring ----------
function refreshUI() {
  const nameEl = $("folderName");
  const grantBtn = $("grantAccess");

  if (dirHandle) {
    nameEl.textContent = (dirReady ? "📁 " : "🔒 ") + dirHandle.name;
    nameEl.classList.toggle("unset", !dirReady);
    nameEl.style.display = "inline-block";
  } else {
    nameEl.textContent = "no folder selected";
    nameEl.classList.add("unset");
    nameEl.style.display = "inline-block";
  }

  grantBtn.style.display = dirHandle && !dirReady ? "inline-block" : "none";
  if (pending.length && dirHandle && !dirReady) {
    grantBtn.textContent = `Re-grant access (${pending.length} queued)`;
  } else {
    grantBtn.textContent = "Re-grant access";
  }

  $("toggleRec").textContent = recording ? "Stop recording" : "Start recording";
  $("toggleRec").dataset.on = recording;
  $("statusDot").classList.toggle("live", recording && dirReady);
}

$("pickFolder").addEventListener("click", async () => {
  try {
    dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
    dirReady = true;
    await saveHandle(dirHandle);
    log("Output folder set to “" + dirHandle.name + "”.", "ok");
    await flushPending();
  } catch (e) {
    if (e.name !== "AbortError") log("Could not open folder: " + e.message, "err");
  }
  refreshUI();
});

$("grantAccess").addEventListener("click", async () => {
  if (await grantPermission()) {
    log("Folder access restored — “" + dirHandle.name + "”.", "ok");
    await flushPending();
  } else {
    log("Chrome denied access — use “Choose folder…” to re-select it.", "err");
  }
  refreshUI();
});

$("toggleRec").addEventListener("click", () => {
  recording = !recording;
  chrome.storage.sync.set({ recording });
  broadcast({ type: "SET_RECORDING", value: recording });
  log(recording ? "Recording started." : "Recording paused.");
  refreshUI();
});

$("rescan").addEventListener("click", () => {
  broadcast({ type: "FORCE_SCAN" });
  log("Requested a fresh capture of the open chat.");
});

$("diagnose").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return log("No active tab found.", "err");

  let resp = null;
  try {
    resp = await chrome.tabs.sendMessage(tab.id, { type: "DIAGNOSE" });
  } catch (_) {
    // Content script not running (common after extension reload) — inject now.
    log("Recorder not loaded in this tab — injecting it now…");
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ["adapters.js", "content.js"]
      });
      await new Promise((r) => setTimeout(r, 800));
      resp = await chrome.tabs.sendMessage(tab.id, { type: "DIAGNOSE" });
    } catch (e) {
      return log(
        "Can't reach this page (" + e.message + "). Is it a supported site? Try refreshing the tab.",
        "err"
      );
    }
  }

  if (!resp || !resp.ok) return log("Diagnosis failed: " + (resp?.error || "no response"), "err");
  const i = resp.info;
  log(`Adapter: ${i.adapterId} | Task: “${i.task}” | Messages seen: ${i.messageCount}` +
      (i.usedScrollFallback ? " (via transcript fallback)" : "") +
      (i.shadowRoots ? ` | Shadow roots: ${i.shadowRoots}` : ""),
      i.messageCount ? "ok" : "err");
  if (i.sample) log("Last message starts: “" + i.sample + "…”");
  if (!i.messageCount)
    log("Nothing matched — set custom selectors below (right-click a message → Inspect).", "err");
});

function broadcast(msg) {
  chrome.tabs.query({}, (tabs) => {
    for (const t of tabs) {
      chrome.tabs.sendMessage(t.id, msg).catch(() => {});
    }
  });
}

// Output format
document.querySelectorAll('input[name="fmt"]').forEach((r) =>
  r.addEventListener("change", () => {
    outFormat = r.value;
    chrome.storage.sync.set({ outFormat });
    log("Output format: " + { md: "Markdown", html: "HTML", both: "Markdown + HTML" }[outFormat] + ".");
  })
);

// Custom selectors
$("saveSel").addEventListener("click", () => {
  const overrides = {
    taskSelector: $("taskSel").value.trim() || null,
    messageSelector: $("msgSel").value.trim() || null,
    userRoleTest: $("roleRe").value.trim() || null
  };
  chrome.storage.sync.set({ overrides });
  log("Custom selectors saved.", "ok");
});
$("clearSel").addEventListener("click", () => {
  chrome.storage.sync.remove("overrides");
  $("taskSel").value = $("msgSel").value = $("roleRe").value = "";
  log("Selectors reset to built-in defaults.");
});

// ---------- Init: restore folder BEFORE connecting to background ----------
(async function init() {
  const data = await chrome.storage.sync.get(["recording", "overrides", "outFormat"]);
  recording = !!data.recording;
  outFormat = data.outFormat || "md";
  const fmtRadio = document.querySelector(`input[name="fmt"][value="${outFormat}"]`);
  if (fmtRadio) fmtRadio.checked = true;
  if (data.overrides) {
    $("taskSel").value = data.overrides.taskSelector || "";
    $("msgSel").value = data.overrides.messageSelector || "";
    $("roleRe").value = data.overrides.userRoleTest || "";
  }

  const local = await chrome.storage.local.get("written");
  written = local.written || {};

  dirHandle = await loadHandle();
  if (dirHandle) {
    const perm = await checkPermission();
    dirReady = perm === "granted";
    if (dirReady) {
      log(`Resumed folder “${dirHandle.name}”.`, "ok");
    } else {
      log(`Folder “${dirHandle.name}” remembered — click “Re-grant access” to resume writing.`, "err");
    }
  }
  refreshUI();

  // Connect only now: the background's buffered deltas will flush into a
  // panel that already knows its folder state, and anything still blocked
  // lands in the pending queue instead of being dropped.
  const port = chrome.runtime.connect({ name: "panel" });
  port.onMessage.addListener((msg) => {
    if (msg.type === "CHAT_DELTA") handleDelta(msg);
  });
})();
