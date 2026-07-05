# Chat Recorder — Task Markdown Logger  BETA... still has a few bugs.

Records chats from the middle chat window and appends them, in real time, to one Markdown file per task (the conversation selected in the left menu), inside a folder you choose.

Supported out of the box: **SuperNinja (super.myninja.ai), Claude.ai, ChatGPT, Gemini** (plus a generic fallback and custom CSS selectors for anything else).

## Using with SuperNinja
SuperNinja's left rail lists your **Tasks**; the middle pane is the task/chat transcript. The extension maps each task to its own file, e.g. `Build landing page.md`, and appends every new exchange (yours and the agent's) as it streams in. It also captures agent-mode step output that renders as messages in the middle pane.

SuperNinja's DOM isn't publicly documented and changes with updates, so the adapter uses layered best-guess selectors plus a generic fallback. If you notice missed or misattributed messages, pin exact selectors in ~2 minutes:

1. On super.myninja.ai, right-click a chat message → **Inspect**
2. Find the outermost element that wraps one full message; note a stable class or attribute (e.g. `[class*="chat-message"]` or `[data-role]`)
3. Do the same for the highlighted task in the left rail
4. Open the extension panel → **Advanced: custom selectors** → paste them → Save

The "User-role test" field is a regex checked against each message element's class/attributes to decide which side wrote it (default: `user|human`).

## Install (unpacked)
1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and select this folder

## Use
1. Click the extension icon — the side panel opens
2. **Choose folder…** → pick (or create) the directory where `.md` files should live
3. **Start recording**
4. Open your chat site and talk normally. Every task in the left menu gets its own file, e.g. `Marketing plan.md`, and new messages are appended live. Switching tasks switches files automatically.

## How it works
- `content.js` runs a MutationObserver on the page, waits ~1.5 s for streaming replies to settle, fingerprints each message, and sends only **new** messages tagged with the active task name.
- `background.js` relays deltas to the side panel, buffering them if the panel is closed.
- `panel.js` holds the folder handle (File System Access API), appends Markdown, and keeps a written-message ledger in `chrome.storage.local` so restarts and refreshes never duplicate content.

## Notes & limits
- The side panel must be **open** for files to be written (Chrome only allows folder access from an extension page). Deltas that arrive while it's closed are buffered and flushed when you reopen it.
- After a full browser restart, Chrome may ask you to re-confirm folder access once — just click **Choose folder…** or approve the prompt.
- If a site redesign breaks capture, open **Advanced: custom selectors** in the panel and supply the task/message CSS selectors — no code changes needed.
