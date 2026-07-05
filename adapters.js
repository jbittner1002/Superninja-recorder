// adapters.js
// Per-site knowledge of WHERE things live:
//   - taskName(): the currently selected conversation/task in the LEFT sidebar
//   - messages(): ordered list of { role, text } from the MIDDLE chat window
//
// All queries pierce open shadow DOM. If no known selector matches, a
// scroll-container heuristic captures the transcript anyway. Custom selector
// overrides (panel -> Advanced) win over everything.

(function () {
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim();

  // ---------- HTML capture (formatting-preserving) ----------
  // Clones a message node and strips anything executable, interactive, or
  // site-specific, keeping the semantic markup: headings, lists, tables,
  // <pre>/<code>, bold/italic, links (absolutized), and images.
  const DROP_TAGS = new Set([
    "SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "LINK", "META", "NOSCRIPT",
    "BUTTON", "INPUT", "TEXTAREA", "SELECT", "FORM", "SVG", "CANVAS",
    "VIDEO", "AUDIO", "TEMPLATE", "DIALOG"
  ]);
  const KEEP_ATTRS = new Set(["href", "src", "alt", "title", "colspan", "rowspan"]);

  function sanitizeNode(el) {
    const copy = el.cloneNode(true);
    const walk = (node) => {
      const kids = Array.from(node.children || []);
      for (const child of kids) {
        if (DROP_TAGS.has(child.tagName)) { child.remove(); continue; }
        for (const attr of Array.from(child.attributes)) {
          const name = attr.name.toLowerCase();
          if (!KEEP_ATTRS.has(name)) { child.removeAttribute(attr.name); continue; }
          if (name === "href" || name === "src") {
            try { child.setAttribute(name, new URL(attr.value, location.href).href); }
            catch (_) { child.removeAttribute(attr.name); }
          }
        }
        walk(child);
      }
    };
    walk(copy);
    return copy.innerHTML;
  }

  const msgOf = (node, role) => ({
    role,
    text: clean(node.innerText),
    html: sanitizeNode(node)
  });

  // ---------- Shadow-DOM-piercing query helpers ----------
  function collectRoots(root, out) {
    out.push(root);
    const walker = (root.ownerDocument || document).createTreeWalker(
      root === document ? document.documentElement : root,
      NodeFilter.SHOW_ELEMENT
    );
    let node = walker.currentNode;
    while (node) {
      if (node.shadowRoot) collectRoots(node.shadowRoot, out);
      node = walker.nextNode();
    }
    return out;
  }

  function deepQueryAll(selector, scope = document) {
    const results = [];
    for (const root of collectRoots(scope, [])) {
      try {
        root.querySelectorAll(selector).forEach((el) => results.push(el));
      } catch (_) { /* invalid selector */ }
    }
    return results;
  }

  function firstMatch(selectors, scope = document) {
    for (const sel of selectors) {
      const els = deepQueryAll(sel, scope);
      for (const el of els) if (clean(el.textContent)) return { el, sel };
    }
    return null;
  }

  function allMatches(selectors, scope = document) {
    for (const sel of selectors) {
      const els = deepQueryAll(sel, scope);
      if (els.length) return { els, sel };
    }
    return { els: [], sel: null };
  }

  // ---------- Scroll-container heuristic (last-resort transcript capture) ----
  // Finds the tallest scrollable region (the chat transcript) and treats its
  // top-level block children as messages. Role defaults to assistant unless
  // the block smells like a user bubble.
  function scrollContainerMessages() {
    let best = null;
    for (const el of deepQueryAll("div, section, main, ol, ul")) {
      const cs = getComputedStyle(el);
      const scrolly = /(auto|scroll)/.test(cs.overflowY);
      if (!scrolly) continue;
      if (el.scrollHeight - el.clientHeight < 200) continue;
      if (el.clientWidth < window.innerWidth * 0.3) continue; // skip sidebars
      const score = el.scrollHeight * el.clientWidth;
      if (!best || score > best.score) best = { el, score };
    }
    if (!best) return [];

    // Walk down through single-child wrappers to the real message list.
    let list = best.el;
    while (list.children.length === 1) list = list.children[0];

    // Split oversized blocks (whole-conversation containers) into children,
    // so a user prompt isn't swallowed inside one giant agent block.
    let blocks = Array.from(list.children);
    for (let depth = 0; depth < 4; depth++) {
      let changed = false;
      const next = [];
      for (const b of blocks) {
        const len = (b.innerText || "").length;
        if (len > 2500 && b.children.length > 1) {
          next.push(...b.children);
          changed = true;
        } else {
          next.push(b);
        }
      }
      blocks = next;
      if (!changed) break;
    }

    const out = [];
    for (const child of blocks) {
      const text = clean(child.innerText);
      if (!text || text.length < 2) continue;
      const sig = child.className + " " + (child.getAttribute("data-role") || "");
      const userish =
        /user|human|self|outgoing|right/i.test(sig) ||
        getComputedStyle(child).justifyContent === "flex-end";
      out.push({ role: userish ? "user" : "assistant", text, html: sanitizeNode(child) });
    }
    return out;
  }

  // ---------- Generic fallback ----------
  const generic = {
    id: "generic",
    taskName() {
      const m = firstMatch([
        'nav [aria-current="page"]',
        'aside [aria-current="page"]',
        '[aria-selected="true"]',
        'nav a[class*="active" i]',
        'aside a[class*="active" i]',
        '[data-active="true"]',
        'nav a[class*="selected" i]'
      ]);
      if (m) return clean(m.el.textContent);
      return clean(document.title.replace(/ [-|–|•] .*$/, "")) || "Untitled task";
    },
    messages() {
      const { els } = allMatches(['[data-message-author-role]', '[class*="message" i]']);
      if (!els.length) return scrollContainerMessages();
      return els
        .map((n) =>
          msgOf(
            n,
            n.getAttribute("data-message-author-role") ||
              (/user|human/i.test(n.className) ? "user" : "assistant")
          )
        )
        .filter((m) => m.text);
    }
  };

  // ---------- SuperNinja (super.myninja.ai) ----------
  // Layout (confirmed from user screenshot): left rail has "Projects" and
  // "All tasks" — the active task row is highlighted; the task title is also
  // repeated in the center of the top header bar. Middle pane is the agent
  // transcript with a composer ("Ask Ninja to create...") at the bottom.
  const superninja = {
    id: "superninja",
    hosts: ["myninja.ai"],
    taskName() {
      // 1. Highlighted row in the task list (most specific)
      const active = firstMatch([
        '[aria-selected="true"]',
        '[aria-current="page"]',
        'aside [class*="active" i]',
        'nav [class*="active" i]',
        '[class*="sidebar" i] [class*="selected" i]',
        '[class*="task" i][class*="active" i]',
        '[data-active="true"]'
      ]);
      if (active) {
        const t = clean(active.el.textContent);
        // Guard against matching a huge container: task names are short lines.
        if (t && t.length <= 80 && !t.includes("\n")) return t;
      }
      // 2. Title in the top header bar (center)
      const header = firstMatch(['header h1', 'header h2', 'header [class*="title" i]']);
      if (header) {
        const t = clean(header.el.textContent);
        if (t && t.length <= 120) return t;
      }
      // 3. Document title
      return generic.taskName();
    },
    messages() {
      const { els } = allMatches([
        '[data-message-author-role]',
        '[data-role][class*="message" i]',
        '[class*="chat-message" i]',
        '[class*="message-bubble" i]',
        '[class*="user-message" i], [class*="assistant-message" i], [class*="agent-message" i], [class*="bot-message" i]'
      ]);
      if (els.length) {
        const outer = els.filter((n) => !els.some((o) => o !== n && o.contains(n)));
        return outer
          .map((n) => {
            const sig =
              n.className + " " +
              (n.getAttribute("data-role") || "") + " " +
              (n.getAttribute("data-message-author-role") || "");
            return msgOf(n, /user|human|self|outgoing/i.test(sig) ? "user" : "assistant");
          })
          .filter((m) => m.text);
      }
      // No recognizable message markup -> capture the transcript container.
      return scrollContainerMessages();
    }
  };

  // ---------- Claude.ai ----------
  const claude = {
    id: "claude",
    hosts: ["claude.ai"],
    taskName() {
      const m = firstMatch([
        'header [data-testid="chat-title"]',
        'button[data-testid="chat-menu-trigger"]',
        'nav a[aria-current="page"]',
        'a[data-active="true"]'
      ]);
      return m ? clean(m.el.textContent) : generic.taskName();
    },
    messages() {
      const { els } = allMatches([
        '[data-testid="user-message"], [data-is-streaming], .font-claude-message',
        'div[data-test-render-count] > div'
      ]);
      if (!els.length) return generic.messages();
      return els
        .map((n) => {
          const isUser =
            n.matches('[data-testid="user-message"]') ||
            !!n.querySelector('[data-testid="user-message"]');
          return msgOf(n, isUser ? "user" : "assistant");
        })
        .filter((m) => m.text);
    }
  };

  // ---------- ChatGPT ----------
  const chatgpt = {
    id: "chatgpt",
    hosts: ["chatgpt.com", "chat.openai.com"],
    taskName() {
      const m = firstMatch([
        'nav a[data-active]',
        'nav a[class*="bg-token-sidebar-surface-secondary"]',
        'nav [aria-current="page"]'
      ]);
      return m ? clean(m.el.textContent) : generic.taskName();
    },
    messages() {
      const { els } = allMatches(['[data-message-author-role]']);
      if (!els.length) return generic.messages();
      return els
        .map((n) => msgOf(n, n.getAttribute("data-message-author-role") || "assistant"))
        .filter((m) => m.text);
    }
  };

  // ---------- Gemini ----------
  const gemini = {
    id: "gemini",
    hosts: ["gemini.google.com"],
    taskName() {
      const m = firstMatch([
        '.conversation.selected .conversation-title',
        '[data-test-id="conversation"].selected',
        'nav [aria-current="page"]'
      ]);
      return m ? clean(m.el.textContent) : generic.taskName();
    },
    messages() {
      const { els } = allMatches(["user-query, model-response"]);
      if (!els.length) return generic.messages();
      return els
        .map((n) => msgOf(n, n.tagName.toLowerCase() === "user-query" ? "user" : "assistant"))
        .filter((m) => m.text);
    }
  };

  const registry = [superninja, claude, chatgpt, gemini];

  function pickAdapter() {
    const host = location.hostname;
    return registry.find((a) => a.hosts.some((h) => host.includes(h))) || generic;
  }

  function withOverrides(adapter, ov) {
    if (!ov || (!ov.taskSelector && !ov.messageSelector)) return adapter;
    return {
      id: adapter.id + "+custom",
      taskName() {
        if (ov.taskSelector) {
          const m = firstMatch([ov.taskSelector]);
          if (m) return clean(m.el.textContent);
        }
        return adapter.taskName();
      },
      messages() {
        if (ov.messageSelector) {
          const { els } = allMatches([ov.messageSelector]);
          if (els.length) {
            const userRe = ov.userRoleTest ? new RegExp(ov.userRoleTest, "i") : /user|human/i;
            return els
              .map((n) =>
                msgOf(
                  n,
                  userRe.test(
                    n.className + " " + (n.getAttribute("data-message-author-role") || "")
                  )
                    ? "user"
                    : "assistant"
                )
              )
              .filter((m) => m.text);
          }
        }
        return adapter.messages();
      }
    };
  }

  // Diagnostics for the panel's "Diagnose" button.
  function diagnose(adapter) {
    const info = {
      adapterId: adapter.id,
      url: location.href,
      task: null,
      messageCount: 0,
      usedScrollFallback: false,
      shadowRoots: collectRoots(document, []).length - 1,
      error: null
    };
    try {
      info.task = adapter.taskName();
      const msgs = adapter.messages();
      info.messageCount = msgs.length;
      info.sample = msgs.length ? msgs[msgs.length - 1].text.slice(0, 80) : null;
      // crude check: did selectors match or did we fall back?
      const { els } = allMatches(['[data-message-author-role]', '[class*="message" i]']);
      info.usedScrollFallback = els.length === 0 && msgs.length > 0;
    } catch (e) {
      info.error = e.message;
    }
    return info;
  }

  window.__chatRecorderAdapters = { pickAdapter, withOverrides, diagnose };
})();
