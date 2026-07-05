// content.js
// Watches the middle chat window and streams NEW, STABLE content to the
// extension, tagged with the task selected in the left menu.
//
// v1.3 — stream-aware capture:
//  * A message is only emitted after its text stops changing for 2 scans
//    (so a streaming agent reply is written once, complete — not 8 times).
//  * Fingerprints use normalized text (digits collapsed), so ticking
//    timestamps like "Today, 03:00 AM" / "2 minutes ago" don't create dupes.
//  * If an already-written block later GROWS (long agent runs), only the
//    new tail is appended, marked "(continued)".

(function () {
  if (window.__chatRecorderLoaded) return;
  window.__chatRecorderLoaded = true;

  let adapter = null;
  let overrides = null;
  let observer = null;
  let debounceTimer = null;
  let intervalTimer = null;
  let recording = true;

  // key -> raw text already emitted (page lifetime)
  const emitted = new Map();
  // key -> { norm, stable } stability tracker for not-yet-emitted content
  const candidates = new Map();

  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h.toString(36) + ":" + str.length;
  }

  // Normalization used ONLY for fingerprinting/comparison:
  // collapse digits so clocks and counters don't change the identity of text.
  function normalize(s) {
    return s.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  }

  // Identity of a message = role + the START of its normalized text.
  // Stays constant while a streaming reply grows at the end.
  function keyOf(role, norm) {
    return hash(role + "|" + norm.slice(0, 160));
  }

  // Locate where `prevRaw` ends inside grown `newRaw` to slice the tail.
  // Search anchored near the expected boundary so repeated phrases elsewhere
  // in the text can't hijack the match.
  function tailOf(prevRaw, newRaw) {
    const marker = prevRaw.slice(-60);
    if (marker) {
      const anchor = Math.max(0, prevRaw.length - marker.length - 300);
      const idx = newRaw.indexOf(marker, anchor);
      if (idx >= 0) return newRaw.slice(idx + marker.length);
    }
    return newRaw.slice(prevRaw.length); // fallback: length-based slice
  }

  function scan() {
    if (!recording || !adapter) return;

    let task, msgs;
    try {
      task = adapter.taskName() || "Untitled task";
      msgs = adapter.messages();
    } catch (e) {
      return;
    }
    if (!msgs || !msgs.length) return;

    const fresh = [];

    for (const m of msgs) {
      const norm = normalize(m.text);
      if (!norm) continue;
      const key = keyOf(m.role, norm);
      const prevRaw = emitted.get(key);

      if (prevRaw !== undefined) {
        const prevNorm = normalize(prevRaw);
        if (norm === prevNorm) continue; // unchanged — already on disk

        if (norm.startsWith(prevNorm)) {
          // Grew after being written: wait for the growth to stabilize too.
          const cand = candidates.get(key);
          if (cand && cand.norm === norm) {
            const tail = tailOf(prevRaw, m.text).trim();
            if (tail) {
              fresh.push({
                role: m.role,
                text: tail,
                html: null, // tails are text-only; panel renders line breaks
                continued: true,
                fp: hash("cont|" + m.role + "|" + normalize(tail)),
                ts: new Date().toISOString()
              });
            }
            emitted.set(key, m.text);
            candidates.delete(key);
          } else {
            candidates.set(key, { norm });
          }
          continue;
        }
        // Diverged (edited/re-rendered differently): fall through as new below.
      }

      // New (or diverged) content: require 2 consecutive identical scans.
      const cand = candidates.get(key);
      if (cand && cand.norm === norm) {
        fresh.push({
          role: m.role,
          text: m.text,
          html: m.html || null,
          fp: hash(m.role + "|" + norm),
          ts: new Date().toISOString()
        });
        emitted.set(key, m.text);
        candidates.delete(key);
      } else {
        candidates.set(key, { norm });
      }
    }

    if (fresh.length) {
      chrome.runtime.sendMessage({
        type: "CHAT_DELTA",
        site: location.hostname,
        url: location.href,
        task,
        messages: fresh
      }).catch(() => {});
    }
  }

  const debouncedScan = () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(scan, 1500);
  };

  function start() {
    const { pickAdapter, withOverrides } = window.__chatRecorderAdapters;
    adapter = withOverrides(pickAdapter(), overrides);

    if (observer) observer.disconnect();
    observer = new MutationObserver(debouncedScan);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });

    // Heartbeat scan: lets "unchanged for 2 scans" resolve even after the
    // page goes quiet (the final scan that confirms stability).
    clearInterval(intervalTimer);
    intervalTimer = setInterval(scan, 4000);

    window.addEventListener("popstate", debouncedScan);
    const origPush = history.pushState;
    history.pushState = function (...args) {
      origPush.apply(this, args);
      debouncedScan();
    };

    setTimeout(scan, 2500);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "SET_RECORDING") {
      recording = !!msg.value;
      sendResponse({ ok: true });
    } else if (msg.type === "FORCE_SCAN") {
      scan();
      setTimeout(scan, 500); // second pass so stability can resolve immediately
      sendResponse({ ok: true });
    } else if (msg.type === "DIAGNOSE") {
      try {
        sendResponse({ ok: true, info: window.__chatRecorderAdapters.diagnose(adapter) });
      } catch (e) {
        sendResponse({ ok: false, error: e.message });
      }
    } else if (msg.type === "PING") {
      sendResponse({ ok: true, site: location.hostname });
    }
    return true;
  });

  chrome.storage.sync.get(["overrides", "recording"], (data) => {
    overrides = data.overrides || null;
    if (typeof data.recording === "boolean") recording = data.recording;
    start();
  });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.overrides) {
      overrides = changes.overrides.newValue || null;
      start();
    }
    if (changes.recording) recording = !!changes.recording.newValue;
  });
})();
