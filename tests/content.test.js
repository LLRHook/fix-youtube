const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync(require("node:path").join(__dirname, "../content.js"), "utf8");

function load(pathname, options = {}) {
  const events = {}, windowEvents = {}, frames = [], redirects = [], timers = [];
  let observe, observerCallback, clicks = 0, now = 1000;
  const links = options.links || [];
  const shelves = options.shelves || [];
  const toggle = options.toggle ? { click() { clicks++; }, matches(s) { return s.startsWith('ytd-watch'); }, closest() { return null; } } : null;
  const document = {
    documentElement: options.noRoot ? null : {},
    addEventListener(name, fn) { events[name] = fn; },
    querySelectorAll(selector) {
      if (selector.startsWith("ytd-watch")) return toggle ? [toggle] : [];
      return selector.startsWith("ytd-topbar") ? links : shelves;
    },
    querySelector() { return toggle; },
  };
  const window = { addEventListener(name, fn) { windowEvents[name] = fn; } };
  window.top = options.iframe ? {} : window;
  const location = { pathname, replace(url) { redirects.push(url); } };
  vm.runInNewContext(source, {
    window, document, location, performance: { now: () => now }, Date: { now: () => now },
    requestAnimationFrame(fn) { frames.push(fn); },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    MutationObserver: class {
      constructor(fn) { observerCallback = fn; }
      observe(root, config) { observe = config; }
    },
  });
  return {events, windowEvents, frames, redirects, timers, location, document,
    mutate: () => observerCallback(), config: () => observe,
    clicks: () => clicks, advance: () => { now += 600; }};
}

test("homepage redirects immediately without starting a DOM observer", () => {
  const page = load("/");
  assert.deepEqual(page.redirects, ["https://www.youtube.com/feed/subscriptions"]);
  assert.equal(page.config(), undefined);
});

test("direct Shorts route opens the standard watch player", () => {
  const page = load("/shorts/Ab_c-D12345");
  assert.deepEqual(page.redirects, ["https://www.youtube.com/watch?v=Ab_c-D12345"]);
});

test("watch, search, subscriptions and channel routes are preserved", () => {
  for (const path of ["/watch", "/results", "/feed/subscriptions", "/@creator", "/shorts/"]) {
    assert.deepEqual(load(path).redirects, [], path);
  }
});

test("embeds and frames are untouched", () => {
  assert.equal(load("/embed/Ab_c-D12345").config(), undefined);
  assert.equal(load("/watch", {iframe: true}).config(), undefined);
});

test("SPA navigation and browser back are redirected too", () => {
  const page = load("/watch");
  page.location.pathname = "/";
  page.events["yt-navigate-finish"]();
  page.location.pathname = "/shorts/Ab_c-D12345";
  page.windowEvents.popstate();
  assert.deepEqual(page.redirects, [
    "https://www.youtube.com/feed/subscriptions",
    "https://www.youtube.com/watch?v=Ab_c-D12345",
  ]);
});

test("DOM updates are coalesced and autoplay changes are observed", () => {
  const page = load("/watch");
  page.mutate(); page.mutate(); page.mutate();
  assert.equal(page.frames.length, 1);
  assert.deepEqual(Array.from(page.config().attributeFilter), [
    "aria-checked", "href", "page-subtype", "hidden", "aria-hidden", "disabled", "aria-disabled",
  ]);
  page.frames.shift()();
  page.mutate();
  assert.equal(page.frames.length, 1);
});

test("autoplay click is rate limited while YouTube updates its state", () => {
  const page = load("/watch", {toggle: true});
  assert.equal(page.clicks(), 1);
  page.events["yt-navigate-finish"]();
  assert.equal(page.clicks(), 1);
  assert.equal(page.timers.length, 1);
  page.advance();
  page.timers.shift()();
  page.frames.shift()();
  assert.equal(page.clicks(), 2);
});

test("home links are rewritten without repeatedly mutating the same href", () => {
  let href = "/", changes = 0;
  const page = load("/watch", {links: [{
    getAttribute: () => href,
    setAttribute: (name, value) => { href = value; changes++; },
  }]});
  page.events["yt-navigate-finish"]();
  assert.equal(href, "/feed/subscriptions");
  assert.equal(changes, 1);
});

test("reused shelves are rechecked and ordinary channel titles are preserved", () => {
  let title = "For you", hidden;
  const shelf = {
    querySelector: () => ({ textContent: title }),
    classList: { toggle: (name, value) => { hidden = value; } },
  };
  const page = load("/results", {shelves: [shelf]});
  assert.equal(hidden, true);
  title = "Recommended camera settings";
  page.events["yt-navigate-finish"]();
  assert.equal(hidden, false);
});

test("document-start waits for a root when necessary", () => {
  const page = load("/watch", {noRoot: true});
  assert.equal(page.config(), undefined);
  page.document.documentElement = {};
  page.events.DOMContentLoaded();
  assert.ok(page.config());
});

test("upgrade removes the legacy dynamic redirect rules", () => {
  let installed, removed;
  vm.runInNewContext(fs.readFileSync(require("node:path").join(__dirname, "../background.js"), "utf8"), {
    chrome: {
      runtime: { onInstalled: { addListener: fn => { installed = fn; } } },
      declarativeNetRequest: { updateDynamicRules: args => { removed = args.removeRuleIds; } },
    },
  });
  installed();
  assert.deepEqual(Array.from(removed), [1, 2]);
});

// Lightweight DOM + MutationObserver harness to verify incremental scanning and bounded work.
function createDOMHarness(pathname = "/results") {
  const stats = {
    docQSA: 0, docQS: 0, elemQSA: 0, elemQS: 0,
    shelfTitleQueries: 0, rafScheduled: 0, rafExecuted: 0, rafCancelled: 0,
    timersCleared: 0, autoplayClicks: 0,
  };
  let documentElement = null;
  let now = 1000, rafSeq = 0, timerSeq = 0;
  const rafs = new Map(), timers = new Map(), observers = [];
  const docListeners = new Map(), winListeners = new Map(), redirects = [];

  const parsedCache = new Map();
  function parseSimple(part) {
    const tokens = { tag: null, id: null, classes: [], attrs: [] };
    let s = part.trim();
    s = s.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_, name, value) => {
      tokens.attrs.push({ name: name.trim(), value: value === undefined ? null : value });
      return "";
    });
    s = s.replace(/#([a-zA-Z0-9_-]+)/g, (_, id) => { tokens.id = id; return ""; });
    s = s.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls) => { tokens.classes.push(cls); return ""; });
    if (s && s !== "*") tokens.tag = s.toUpperCase();
    return tokens;
  }
  function parseSelector(selector) {
    let parsed = parsedCache.get(selector);
    if (!parsed) {
      parsed = selector.split(",").map(g => g.trim().split(/\s+/).map(parseSimple));
      parsedCache.set(selector, parsed);
    }
    return parsed;
  }
  function matchesSimple(el, spec) {
    if (!el || el.nodeType !== 1) return false;
    if (spec.tag && el.tagName !== spec.tag) return false;
    if (spec.id && el.id !== spec.id) return false;
    for (const c of spec.classes) if (!el.classList.contains(c)) return false;
    for (const a of spec.attrs) {
      if (!el.hasAttribute(a.name)) return false;
      if (a.value !== null && el.getAttribute(a.name) !== a.value) return false;
    }
    return true;
  }
  function matchesChain(el, chain) {
    let i = chain.length - 1;
    if (!matchesSimple(el, chain[i])) return false;
    let cur = el.parentElement;
    for (i--; i >= 0; i--) {
      while (cur && !matchesSimple(cur, chain[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  function matchesSelector(el, selector) {
    return parseSelector(selector).some(chain => matchesChain(el, chain));
  }
  function querySubtree(root, selector, firstOnly) {
    const groups = parseSelector(selector), out = [], stack = [];
    for (let i = root.childNodes.length - 1; i >= 0; i--) {
      if (root.childNodes[i].nodeType === 1) stack.push(root.childNodes[i]);
    }
    while (stack.length > 0) {
      const el = stack.pop();
      if (groups.some(chain => matchesChain(el, chain))) {
        out.push(el);
        if (firstOnly) return out;
      }
      for (let i = el.childNodes.length - 1; i >= 0; i--) {
        if (el.childNodes[i].nodeType === 1) stack.push(el.childNodes[i]);
      }
    }
    return out;
  }
  function emit(record) {
    for (const obs of observers) {
      if (!obs.active) continue;
      if (record.type === "attributes" && (!obs.config.attributes || (obs.config.attributeFilter && !obs.config.attributeFilter.includes(record.attributeName)))) continue;
      if (record.type === "characterData" && !obs.config.characterData) continue;
      if (record.type === "childList" && !obs.config.childList) continue;
      obs.pending.push(record);
    }
  }
  function flushObservers() {
    for (const obs of observers) {
      if (!obs.active || obs.pending.length === 0) continue;
      obs.callback(obs.pending.splice(0, obs.pending.length), obs);
    }
  }

  class TextNode {
    constructor(data) { this.nodeType = 3; this._data = String(data); this.parentNode = null; }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get isConnected() { for (let c = this.parentNode; c; c = c.parentNode) if (c === documentElement) return true; return false; }
    get data() { return this._data; }
    set data(v) { this._data = String(v); if (this.isConnected) emit({ type: "characterData", target: this }); }
    get textContent() { return this._data; }
    set textContent(v) { this.data = v; }
  }

  class ElementNode {
    constructor(tag) {
      this.nodeType = 1; this.tagName = tag.toUpperCase(); this.parentNode = null;
      this.childNodes = []; this._attrs = new Map(); this._classes = new Set(); this._onclick = null;
      this.classList = {
        contains: c => this._classes.has(c),
        toggle: (c, force) => {
          const next = force === undefined ? !this._classes.has(c) : !!force;
          if (next) this._classes.add(c); else this._classes.delete(c);
          return next;
        },
      };
    }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get isConnected() { for (let c = this; c; c = c.parentNode) if (c === documentElement) return true; return false; }
    get firstElementChild() { return this.childNodes.find(n => n.nodeType === 1) || null; }
    get firstChild() { return this.childNodes[0] || null; }
    get id() { return this._attrs.get("id") || ""; }
    set id(v) { this.setAttribute("id", v); }
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
    hasAttribute(n) { return this._attrs.has(n); }
    getAttribute(n) { return this._attrs.has(n) ? this._attrs.get(n) : null; }
    setAttribute(n, v) {
      const s = String(v);
      if (n === "class") this.className = s;
      this._attrs.set(n, s);
      if (this.isConnected) emit({ type: "attributes", target: this, attributeName: n });
    }
    removeAttribute(n) {
      if (this._attrs.delete(n) && this.isConnected) emit({ type: "attributes", target: this, attributeName: n });
    }
    contains(node) {
      for (let n = node; n; n = n.parentElement) if (n === this) return true;
      return false;
    }
    get textContent() { return this.childNodes.map(c => c.textContent).join(""); }
    set textContent(v) {
      const removed = this.childNodes.slice();
      for (const n of removed) n.parentNode = null;
      this.childNodes.length = 0;
      const added = [], s = String(v);
      if (s.length > 0) { const t = new TextNode(s); t.parentNode = this; this.childNodes.push(t); added.push(t); }
      if (this.isConnected && (removed.length || added.length)) {
        emit({ type: "childList", target: this, addedNodes: added, removedNodes: removed });
      }
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this; this.childNodes.push(child);
      if (this.isConnected) emit({ type: "childList", target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx === -1) return child;
      this.childNodes.splice(idx, 1);
      const wasConnected = this.isConnected;
      child.parentNode = null;
      if (wasConnected) emit({ type: "childList", target: this, addedNodes: [], removedNodes: [child] });
      return child;
    }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) { for (let c = this; c && c.nodeType === 1; c = c.parentElement) if (matchesSelector(c, sel)) return c; return null; }
    querySelectorAll(sel) { stats.elemQSA++; if (sel === "#title-text, #title") stats.shelfTitleQueries++; return querySubtree(this, sel, false); }
    querySelector(sel) { stats.elemQS++; if (sel === "#title-text, #title") stats.shelfTitleQueries++; return querySubtree(this, sel, true)[0] || null; }
    click() { stats.autoplayClicks++; if (this._onclick) this._onclick(this); }
  }

  documentElement = new ElementNode("html");
  const body = new ElementNode("body");
  documentElement.appendChild(body);
  const document = {
    documentElement, body,
    createElement: tag => new ElementNode(tag),
    createTextNode: text => new TextNode(text),
    addEventListener(name, fn) { if (!docListeners.has(name)) docListeners.set(name, []); docListeners.get(name).push(fn); },
    dispatchEvent(name) { for (const fn of docListeners.get(name) || []) fn(); },
    querySelectorAll(sel) { stats.docQSA++; return querySubtree(documentElement, sel, false); },
    querySelector(sel) { stats.docQS++; return querySubtree(documentElement, sel, true)[0] || null; },
  };
  const window = {
    addEventListener(name, fn) { if (!winListeners.has(name)) winListeners.set(name, []); winListeners.get(name).push(fn); },
    dispatchEvent(name) { for (const fn of winListeners.get(name) || []) fn(); },
  };
  window.top = window;
  const location = { pathname, replace(url) { redirects.push(url); } };

  function make(tag, attrs = {}, children = []) {
    const el = new ElementNode(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "text") el.textContent = v;
      else if (k === "class") el.className = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) el.appendChild(c);
    return el;
  }

  return {
    stats, document, window, location, redirects, make,
    start() {
      vm.runInNewContext(source, {
        window, document, location, performance: { now: () => now }, Date: { now: () => now },
        requestAnimationFrame(fn) { stats.rafScheduled++; const id = ++rafSeq; rafs.set(id, fn); return id; },
        cancelAnimationFrame(id) { if (rafs.delete(id)) stats.rafCancelled++; },
        setTimeout(fn, delay) { const id = ++timerSeq; timers.set(id, { fn, at: now + (delay || 0) }); return id; },
        clearTimeout(id) { if (timers.delete(id)) stats.timersCleared++; },
        MutationObserver: class {
          constructor(cb) { this.callback = cb; this.active = false; this.pending = []; observers.push(this); }
          observe(t, config) { this.target = t; this.config = config; this.active = true; }
          disconnect() { this.active = false; this.pending.length = 0; }
        },
      });
    },
    flushObservers,
    drainFrame() {
      flushObservers();
      for (let pass = 0; pass < 3 && rafs.size > 0; pass++) {
        const batch = Array.from(rafs.values());
        rafs.clear();
        for (const fn of batch) { stats.rafExecuted++; fn(); }
        flushObservers();
      }
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of Array.from(timers.entries())) {
        if (t.at <= now) { timers.delete(id); t.fn(); }
      }
    },
    pendingRafs: () => rafs.size,
    pendingTimers: () => timers.size,
  };
}

test("infinite scroll performs bounded incremental scans without full-document rescans", () => {
  const dom = createDOMHarness("/results");
  const { document: doc, make } = dom;
  const logoLink = make("a", { href: "/" });
  doc.body.appendChild(make("ytd-topbar-logo-renderer", {}, [logoLink]));
  const search = make("ytd-search");
  const contents = make("div", { id: "contents" });
  search.appendChild(contents);
  doc.body.appendChild(search);

  const initialShelf = make("ytd-shelf-renderer", {}, [make("span", { id: "title", text: "For you" })]);
  contents.appendChild(initialShelf);
  dom.start();
  dom.drainFrame();

  assert.equal(logoLink.getAttribute("href"), "/feed/subscriptions");
  assert.equal(dom.stats.docQSA, 3);
  assert.equal(dom.stats.docQS, 0);
  assert.equal(dom.stats.rafScheduled, 0, "rewriting own href should not self-trigger a rAF");

  const recShelves = [initialShelf];
  const normalShelves = [];
  for (let b = 0; b < 60; b++) {
    for (let c = 0; c < 15; c++) {
      contents.appendChild(make("ytd-video-renderer", {}, [
        make("a", { href: `/watch?v=${b}_${c}` }, [make("span", { text: "Title" })]),
      ]));
    }
    if (b % 5 === 0) {
      const isRec = (b / 5) % 2 === 0;
      const shelf = make("ytd-shelf-renderer", {}, [
        make("span", { id: "title", text: isRec ? "People also watched" : "Latest uploads" }),
      ]);
      contents.appendChild(shelf);
      (isRec ? recShelves : normalShelves).push(shelf);
    }
    dom.drainFrame();
  }

  // Zero full-document selector scans after startup; each shelf evaluated exactly once.
  assert.equal(dom.stats.docQSA, 3);
  assert.equal(dom.stats.docQS, 0);
  assert.equal(dom.stats.shelfTitleQueries, recShelves.length + normalShelves.length);
  for (const s of recShelves) assert.equal(s.classList.contains("fix-yt-recommendation"), true);
  for (const s of normalShelves) assert.equal(s.classList.contains("fix-yt-recommendation"), false);
});

test("playback clock ticks, leaf captions, and unrelated attributes schedule zero rAFs", () => {
  const dom = createDOMHarness("/watch");
  const { document: doc, make } = dom;
  const timeText = doc.createTextNode("0:00");
  const timeSpan = make("span", { class: "ytp-time-current" }, [timeText]);
  const captions = make("div", { class: "ytp-caption-window-container" });
  const menu = make("div", { class: "ytp-menuitem", "aria-checked": "false" });
  const commentLink = make("a", { href: "/watch?v=1", text: "1:00" });
  const toggle = make("button", { class: "ytp-autonav-toggle-button", "aria-checked": "true" });
  toggle._onclick = el => el.setAttribute("aria-checked", "false");
  doc.body.appendChild(make("ytd-watch-flexy", {}, [timeSpan, captions, menu, commentLink, make("div", { id: "movie_player" }, [toggle])]));

  dom.start();
  dom.drainFrame();
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(dom.stats.autoplayClicks, 1);
  assert.equal(dom.stats.rafScheduled, 0, "clicking autoplay should not self-trigger a rAF");
  // Synchronous success needs no verification timer.
  assert.equal(dom.pendingTimers(), 0);
  dom.advance(600);
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
  const rafsAfterSettle = dom.stats.rafScheduled;
  const docQSAfterSettle = dom.stats.docQS;

  for (let i = 1; i <= 200; i++) {
    timeText.data = `0:${String(i).padStart(2, "0")}`;
    const cap = make("span", { text: `Line ${i}` });
    captions.appendChild(cap);
    if (captions.childNodes.length > 2) captions.removeChild(captions.firstChild);
    menu.setAttribute("aria-checked", i % 2 === 0 ? "true" : "false");
    commentLink.setAttribute("href", `/watch?v=${i}`);
    dom.advance(1000);
    dom.drainFrame();
  }

  assert.equal(dom.stats.rafScheduled, rafsAfterSettle);
  assert.equal(dom.stats.docQSA, 3);
  assert.equal(dom.stats.docQS, docQSAfterSettle);
});

test("dynamic shelf title edits, removals, late headers, and reused browse containers stay accurate", () => {
  const dom = createDOMHarness("/results");
  const { document: doc, make } = dom;
  const search = make("ytd-search");
  const browse = make("ytd-browse", { "page-subtype": "subscriptions" });
  const subsShelf = make("ytd-rich-shelf-renderer", {}, [make("span", { id: "title", text: "For you" })]);
  browse.appendChild(subsShelf);
  doc.body.appendChild(search);
  doc.body.appendChild(browse);

  dom.start();
  dom.drainFrame();
  assert.equal(subsShelf.classList.contains("fix-yt-recommendation"), true);

  // 1. Empty shelf inserted, then header containing #title appended later.
  const lateShelf = make("ytd-shelf-renderer");
  search.appendChild(lateShelf);
  dom.drainFrame();
  assert.equal(lateShelf.classList.contains("fix-yt-recommendation"), false);

  const titleText = doc.createTextNode("For you");
  const titleSpan = make("span", { id: "title" }, [titleText]);
  const header = make("div", { id: "header" }, [titleSpan]);
  lateShelf.appendChild(header);
  dom.drainFrame();
  assert.equal(lateShelf.classList.contains("fix-yt-recommendation"), true);

  // 2. Direct Text.data (characterData) mutation restores, then hides again.
  titleText.data = "Latest uploads";
  dom.drainFrame();
  assert.equal(lateShelf.classList.contains("fix-yt-recommendation"), false);

  titleText.data = "Trending";
  dom.drainFrame();
  assert.equal(lateShelf.classList.contains("fix-yt-recommendation"), true);

  // 3. Clearing title via textContent = "" restores the shelf.
  titleSpan.textContent = "";
  dom.drainFrame();
  assert.equal(lateShelf.classList.contains("fix-yt-recommendation"), false);

  // 4. Setting recommendation via textContent then removing header restores the shelf.
  titleSpan.textContent = "Breaking news";
  dom.drainFrame();
  assert.equal(lateShelf.classList.contains("fix-yt-recommendation"), true);

  lateShelf.removeChild(header);
  dom.drainFrame();
  assert.equal(lateShelf.classList.contains("fix-yt-recommendation"), false);

  // All incremental shelf updates happened without a single full-document rescan.
  assert.equal(dom.stats.docQSA, 3);

  // 5. Reused ytd-browse changing page-subtype to "channels" clears stale hidden class on navigation.
  browse.setAttribute("page-subtype", "channels");
  dom.location.pathname = "/@creator";
  doc.dispatchEvent("yt-navigate-finish");
  dom.drainFrame();
  assert.equal(subsShelf.classList.contains("fix-yt-recommendation"), false);
});

test("dynamic navigation link insertions and href resets respect container scoping", () => {
  const dom = createDOMHarness("/watch");
  const { document: doc, make } = dom;
  const logoLink = make("a", { href: "/" });
  const logo = make("ytd-topbar-logo-renderer", {}, [logoLink]);
  const guide = make("ytd-guide-renderer");
  const description = make("div", { id: "description" });
  const descLink = make("a", { href: "/" });
  description.appendChild(descLink);
  doc.body.appendChild(logo);
  doc.body.appendChild(guide);
  doc.body.appendChild(description);

  dom.start();
  dom.drainFrame();
  assert.equal(logoLink.getAttribute("href"), "/feed/subscriptions");
  assert.equal(descLink.getAttribute("href"), "/");

  // Logo href mutated to a parameterized home URL -> rewritten incrementally.
  logoLink.setAttribute("href", "/?bp=home");
  dom.drainFrame();
  assert.equal(logoLink.getAttribute("href"), "/feed/subscriptions");

  // Dynamically inserted guide entries: only href="/" is rewritten.
  const guideHome = make("a", { href: "/" });
  const guideHistory = make("a", { href: "/feed/history" });
  guide.appendChild(make("ytd-guide-entry-renderer", {}, [guideHome]));
  guide.appendChild(make("ytd-mini-guide-entry-renderer", {}, [guideHistory]));
  dom.drainFrame();
  assert.equal(guideHome.getAttribute("href"), "/feed/subscriptions");
  assert.equal(guideHistory.getAttribute("href"), "/feed/history");

  // Description link href="/" mutation is ignored and schedules no rAF.
  const rafsBefore = dom.stats.rafScheduled;
  descLink.setAttribute("href", "/");
  dom.drainFrame();
  assert.equal(descLink.getAttribute("href"), "/");
  assert.equal(dom.stats.rafScheduled, rafsBefore);
  assert.equal(dom.stats.docQSA, 3);
});

test("dynamic autoplay re-enables and rate-limited retries avoid full-document queries", () => {
  const dom = createDOMHarness("/watch");
  const { document: doc, make } = dom;
  const toggle = make("button", { class: "ytp-autonav-toggle-button", "aria-checked": "false" });
  toggle._onclick = el => el.setAttribute("aria-checked", "false");
  doc.body.appendChild(make("ytd-watch-flexy", {}, [make("div", { id: "movie_player" }, [toggle])]));

  dom.start();
  dom.drainFrame();
  assert.equal(dom.stats.docQS, 0);
  assert.equal(dom.stats.autoplayClicks, 0);

  // First re-enable clicks immediately on rAF without extra document.querySelector.
  toggle.setAttribute("aria-checked", "true");
  dom.drainFrame();
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(dom.stats.autoplayClicks, 1);
  assert.equal(dom.stats.docQS, 0);

  // A second re-enable inside the cooldown arms a timer for this control only.
  toggle.setAttribute("aria-checked", "true");
  dom.drainFrame();
  assert.equal(dom.stats.autoplayClicks, 1);
  assert.equal(dom.pendingTimers(), 1);

  dom.advance(600);
  dom.drainFrame();
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(dom.stats.autoplayClicks, 2);
  assert.equal(dom.stats.docQSA, 3, "retries do not enumerate controls again");
  // A successful click cancels retries immediately.
  assert.equal(dom.pendingTimers(), 0);
  dom.advance(600);
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
  assert.equal(dom.stats.autoplayClicks, 2);
});

test("SPA navigation cancels pending rAF and redirects cancel pending autoplay retries", () => {
  const dom = createDOMHarness("/watch");
  const { document: doc, make } = dom;
  const toggle = make("button", { class: "ytp-autonav-toggle-button", "aria-checked": "true" });
  // Simulate YouTube keeping aria-checked="true" briefly so retry timer gets armed.
  doc.body.appendChild(make("ytd-watch-flexy", {}, [make("div", { id: "movie_player" }, [toggle])]));

  dom.start();
  dom.drainFrame();
  assert.equal(dom.stats.autoplayClicks, 1);

  // Trigger a retry timer and also enqueue a dirty subtree mutation before rAF fires.
  doc.dispatchEvent("yt-navigate-finish");
  assert.equal(dom.pendingTimers(), 1);
  doc.body.appendChild(make("div", {}, [make("span", { text: "pending" })]));
  dom.flushObservers();
  assert.equal(dom.pendingRafs(), 1);

  // yt-navigate-finish to /shorts/... cancels the queued rAF and clears the retry timer.
  dom.location.pathname = "/shorts/Ab_c-D12345";
  doc.dispatchEvent("yt-navigate-finish");
  assert.equal(dom.stats.rafCancelled, 1);
  assert.equal(dom.stats.timersCleared, 1);
  assert.deepEqual(dom.redirects, ["https://www.youtube.com/watch?v=Ab_c-D12345"]);
});

test("transient detached nodes and nested added subtrees are skipped or deduplicated", () => {
  const dom = createDOMHarness("/results");
  const { document: doc, make } = dom;
  const search = make("ytd-search");
  doc.body.appendChild(search);
  dom.start();
  dom.drainFrame();

  // Transient subtree added and removed before rAF runs -> skipped completely.
  const transient = make("div", {}, [make("ytd-shelf-renderer", {}, [make("span", { id: "title", text: "For you" })])]);
  search.appendChild(transient);
  search.removeChild(transient);
  const elemQSABefore = dom.stats.elemQSA;
  dom.drainFrame();
  assert.equal(dom.stats.elemQSA, elemQSABefore);

  // Nested addition in the same frame: parent wrapper and child shelf added -> deduplicated to 1 scan.
  const wrapper = make("div");
  const shelf = make("ytd-shelf-renderer", {}, [make("span", { id: "title", text: "For you" })]);
  wrapper.appendChild(shelf);
  search.appendChild(wrapper);
  shelf.appendChild(make("div", {}, [make("span", { text: "item" })]));
  const shelfQueriesBefore = dom.stats.shelfTitleQueries;
  dom.drainFrame();
  assert.equal(shelf.classList.contains("fix-yt-recommendation"), true);
  assert.equal(dom.stats.shelfTitleQueries - shelfQueriesBefore, 1);
});

test("autoplay is re-clicked when the player ignores the first click", () => {
  const dom = createDOMHarness("/watch");
  const toggle = dom.make("button", { class: "ytp-autonav-toggle-button", "aria-checked": "true" });
  let clicks = 0;
  toggle._onclick = el => { if (++clicks > 1) el.setAttribute("aria-checked", "false"); };
  mountPlayer(dom, [toggle]);
  dom.start();
  dom.drainFrame();
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  assert.equal(clicks, 1);
  dom.advance(600);
  dom.drainFrame();
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(clicks, 2);
  // After confirming off, the verification loop stops cleanly.
  dom.advance(600);
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
  assert.equal(clicks, 2);
});

test("every active autoplay toggle is switched off", () => {
  const dom = createDOMHarness("/watch");
  dom.start();
  const toggles = [1, 2].map(() => dom.make("button", { class: "ytp-autonav-toggle-button", "aria-checked": "true" }));
  for (const t of toggles) t._onclick = el => el.setAttribute("aria-checked", "false");
  mountPlayer(dom, toggles);
  dom.drainFrame();
  dom.advance(600);
  dom.drainFrame();
  assert.deepEqual(toggles.map(t => t.getAttribute("aria-checked")), ["false", "false"]);
  dom.advance(600);
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
});

function mountPlayer(dom, controls, attrs = {}) {
  const player = dom.make("div", { id: "movie_player" }, controls);
  dom.document.body.appendChild(dom.make("ytd-watch-flexy", attrs, [player]));
  return player;
}

function makeToggle(dom, checked = "true") {
  return dom.make("button", { class: "ytp-autonav-toggle-button", "aria-checked": checked });
}

test("unresponsive controls cannot delay a newly mounted player or bypass their own cooldown", () => {
  const dom = createDOMHarness("/watch");
  const old = [makeToggle(dom), makeToggle(dom)];
  const player = mountPlayer(dom, old);
  const current = makeToggle(dom);
  const clicks = [];
  old.forEach((toggle, i) => { toggle._onclick = () => clicks.push(i); });
  current._onclick = el => {
    clicks.push("current");
    el.setAttribute("aria-checked", "false");
  };
  dom.start();
  assert.deepEqual(clicks, [0, 1]);
  assert.equal(dom.pendingTimers(), 1);
  mountPlayer(dom, [current]);
  dom.flushObservers();
  dom.document.dispatchEvent("yt-page-data-updated");
  dom.document.dispatchEvent("yt-navigate-finish");
  dom.window.dispatchEvent("popstate");
  dom.drainFrame();
  assert.deepEqual(clicks, [0, 1, "current"]);
  assert.equal(current.getAttribute("aria-checked"), "false");
  dom.advance(500);
  dom.drainFrame();
  assert.equal(clicks.length, 3);
  dom.advance(1);
  dom.drainFrame();
  assert.deepEqual(clicks, [0, 1, "current", 0, 1]);
  for (const toggle of old) player.removeChild(toggle);
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
  dom.advance(501);
  dom.drainFrame();
  assert.equal(dom.pendingRafs(), 0);
  assert.equal(dom.stats.autoplayClicks, 5);
});

test("inline previews and hidden or disabled watch controls wait without polling", () => {
  const dom = createDOMHarness("/watch");
  const preview = makeToggle(dom);
  dom.document.body.appendChild(preview);
  const hidden = makeToggle(dom);
  const player = mountPlayer(dom, [hidden], { hidden: "" });
  const active = makeToggle(dom);
  active._onclick = el => el.setAttribute("aria-checked", "false");
  const disabled = dom.make("div", { "aria-disabled": "true" }, [active]);
  mountPlayer(dom, [disabled]);
  dom.start();
  assert.equal(dom.stats.autoplayClicks, 0);
  assert.equal(dom.pendingTimers(), 0);
  const before = dom.stats.rafScheduled;
  for (let i = 0; i < 300; i++) {
    preview.setAttribute("aria-hidden", String(i % 2 === 0));
    preview.setAttribute("aria-checked", "true");
    dom.drainFrame();
  }
  assert.equal(dom.stats.rafScheduled, before);
  disabled.removeAttribute("aria-disabled");
  dom.drainFrame();
  assert.equal(active.getAttribute("aria-checked"), "false");
  assert.equal(dom.stats.autoplayClicks, 1);
  assert.equal(dom.pendingTimers(), 0);
  hidden.setAttribute("disabled", "");
  player.parentElement.removeAttribute("hidden");
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
  hidden.removeAttribute("disabled");
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 1);
  assert.equal(dom.stats.autoplayClicks, 2);
  player.setAttribute("aria-hidden", "true");
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
  dom.advance(800);
  dom.drainFrame();
  assert.equal(dom.stats.autoplayClicks, 2);
  assert.equal(dom.stats.docQSA, 3);
  assert.equal(dom.stats.docQS, 0);
});

test("an inner button owns its checked state and a legacy wrapper takes over on removal", () => {
  const dom = createDOMHarness("/watch");
  const inner = makeToggle(dom, "false");
  const wrapper = dom.make("div", {
    class: "ytp-autonav-toggle-button-container", "aria-checked": "true",
  }, [inner]);
  const clicks = [];
  wrapper._onclick = el => { clicks.push("wrapper"); el.setAttribute("aria-checked", "false"); };
  inner._onclick = el => { clicks.push("inner"); el.setAttribute("aria-checked", "false"); };
  mountPlayer(dom, [wrapper]);
  dom.start();
  assert.deepEqual(clicks, []);
  assert.equal(dom.pendingTimers(), 0);
  inner.setAttribute("aria-checked", "true");
  dom.drainFrame();
  assert.deepEqual(clicks, ["inner"]);
  assert.equal(dom.pendingTimers(), 0);
  wrapper.removeChild(inner);
  dom.drainFrame();
  assert.deepEqual(clicks, ["inner", "wrapper"]);
  assert.equal(dom.pendingTimers(), 0);
});

test("moving a watch toggle into a preview drops retries without full rescans", () => {
  const dom = createDOMHarness("/watch");
  const toggle = makeToggle(dom);
  const player = mountPlayer(dom, [toggle]);
  dom.start();
  assert.equal(dom.pendingTimers(), 1);
  dom.document.body.appendChild(player);
  dom.drainFrame();
  assert.equal(dom.pendingTimers(), 0);
  dom.advance(2000);
  dom.drainFrame();
  assert.equal(dom.stats.autoplayClicks, 1);
  assert.equal(dom.stats.docQSA, 3);
});

test("a synchronously replaced control is discovered on the first click", () => {
  const dom = createDOMHarness("/watch");
  const first = makeToggle(dom);
  const replacement = makeToggle(dom);
  replacement._onclick = el => el.setAttribute("aria-checked", "false");
  const player = mountPlayer(dom, [first]);
  first._onclick = el => {
    player.removeChild(el);
    player.appendChild(replacement);
  };
  dom.start();
  dom.drainFrame();
  assert.equal(replacement.getAttribute("aria-checked"), "false");
  assert.equal(dom.stats.autoplayClicks, 2);
  assert.equal(dom.pendingTimers(), 0);
});

test("page hide releases pending work and page restore observes the current player once", () => {
  const dom = createDOMHarness("/watch");
  const first = makeToggle(dom);
  const player = mountPlayer(dom, [first]);
  dom.start();
  dom.document.dispatchEvent("yt-page-data-updated");
  assert.equal(dom.pendingTimers(), 1);
  dom.window.dispatchEvent("pagehide");
  assert.equal(dom.pendingRafs(), 0);
  assert.equal(dom.pendingTimers(), 0);
  player.removeChild(first);
  const next = makeToggle(dom);
  next._onclick = el => el.setAttribute("aria-checked", "false");
  player.appendChild(next);
  dom.document.dispatchEvent("yt-navigate-finish");
  dom.drainFrame();
  assert.equal(dom.stats.autoplayClicks, 1);
  dom.window.dispatchEvent("pageshow");
  dom.window.dispatchEvent("pageshow");
  dom.drainFrame();
  assert.equal(dom.stats.autoplayClicks, 2);
  assert.equal(dom.stats.docQSA, 6);
  dom.advance(501);
  next.setAttribute("aria-checked", "true");
  dom.drainFrame();
  assert.equal(dom.stats.autoplayClicks, 3);
  assert.equal(dom.pendingTimers(), 0);
});

test("repeated subtype changes scan only the reused browse subtree", () => {
  const dom = createDOMHarness("/results");
  const { document: doc, make } = dom;
  const title = () => make("span", { id: "title", text: "For you" });
  const search = make("ytd-search", {}, [make("ytd-shelf-renderer", {}, [title()])]);
  const shelf = make("ytd-rich-shelf-renderer", {}, [title()]);
  const browse = make("ytd-browse", {}, [shelf]);
  doc.body.appendChild(search);
  doc.body.appendChild(browse);
  dom.start();
  const before = { ...dom.stats };
  for (let i = 0; i < 40; i++) {
    const subscribed = i % 2 === 0;
    browse.setAttribute("page-subtype", "pending");
    browse.setAttribute("page-subtype", subscribed ? "subscriptions" : "channels");
    dom.drainFrame();
    assert.equal(shelf.classList.contains("fix-yt-recommendation"), subscribed);
  }
  assert.equal(dom.stats.docQSA, before.docQSA);
  assert.equal(dom.stats.docQS, before.docQS);
  assert.equal(dom.stats.shelfTitleQueries - before.shelfTitleQueries, 20);
  assert.equal(dom.stats.rafScheduled - before.rafScheduled, 40);
  search.setAttribute("page-subtype", "unrelated");
  dom.flushObservers();
  assert.equal(dom.pendingRafs(), 0);
});

test("page-subtype changes after navigation events re-evaluate shelves in both directions", () => {
  const dom = createDOMHarness("/feed/subscriptions");
  const shelf = dom.make("ytd-rich-shelf-renderer", {}, [dom.make("span", { id: "title", text: "For you" })]);
  const browse = dom.make("ytd-browse", { "page-subtype": "channels" }, [shelf]);
  dom.document.body.appendChild(browse);
  dom.start();
  dom.document.dispatchEvent("yt-navigate-finish");
  dom.drainFrame();
  assert.equal(shelf.classList.contains("fix-yt-recommendation"), false);

  browse.setAttribute("page-subtype", "subscriptions");
  dom.drainFrame();
  assert.equal(shelf.classList.contains("fix-yt-recommendation"), true);

  browse.setAttribute("page-subtype", "channels");
  dom.drainFrame();
  assert.equal(shelf.classList.contains("fix-yt-recommendation"), false);
});

test("detached hidden shelf reattached under channels clears stale hidden class", () => {
  const dom = createDOMHarness("/feed/subscriptions");
  const shelf = dom.make("ytd-rich-shelf-renderer", {}, [dom.make("span", { id: "title", text: "For you" })]);
  const browse = dom.make("ytd-browse", { "page-subtype": "subscriptions" }, [shelf]);
  dom.document.body.appendChild(browse);
  dom.start();
  dom.drainFrame();
  assert.equal(shelf.classList.contains("fix-yt-recommendation"), true);

  // Detach during navigation, then reattach under channels.
  dom.document.body.removeChild(browse);
  dom.document.dispatchEvent("yt-navigate-finish");
  dom.drainFrame();

  browse.setAttribute("page-subtype", "channels");
  dom.document.body.appendChild(browse);
  dom.drainFrame();
  assert.equal(shelf.classList.contains("fix-yt-recommendation"), false);
});

test("anchor with id=logo outside header is not rewritten", () => {
  const dom = createDOMHarness("/watch");
  const anchor = dom.make("a", { id: "logo", href: "/@brand", text: "Brand" });
  dom.document.body.appendChild(anchor);
  dom.start();
  dom.drainFrame();
  assert.equal(anchor.getAttribute("href"), "/@brand");

  anchor.setAttribute("href", "/@other");
  dom.drainFrame();
  assert.equal(anchor.getAttribute("href"), "/@other");
  assert.equal(dom.stats.rafScheduled, 0);
});

test("repeated external logo href resets stay bounded to one rewrite per frame with no observer loop", () => {
  const dom = createDOMHarness("/watch");
  const logoLink = dom.make("a", { href: "/" });
  dom.document.body.appendChild(dom.make("ytd-topbar-logo-renderer", {}, [logoLink]));
  dom.start();
  dom.drainFrame();
  assert.equal(logoLink.getAttribute("href"), "/feed/subscriptions");

  // Simulate a page resetting href back to "/" 10 times across separate frames.
  const rafsBefore = dom.stats.rafScheduled;
  for (let i = 0; i < 10; i++) {
    logoLink.setAttribute("href", "/");
    dom.flushObservers();
    // Rewrite is deferred to rAF, never executed synchronously inside the observer callback.
    assert.equal(logoLink.getAttribute("href"), "/");
    dom.drainFrame();
    assert.equal(logoLink.getAttribute("href"), "/feed/subscriptions");
  }
  assert.equal(dom.stats.rafScheduled - rafsBefore, 10);
  assert.equal(dom.pendingRafs(), 0);
});

test("nested captions perform scoped subtree scans without full-document rescans", () => {
  const dom = createDOMHarness("/watch");
  const captions = dom.make("div", { class: "ytp-caption-window-container" });
  dom.document.body.appendChild(captions);
  dom.start();
  dom.drainFrame();

  for (let i = 0; i < 50; i++) {
    if (captions.firstChild) captions.removeChild(captions.firstChild);
    captions.appendChild(dom.make("div", { class: "caption-window" }, [
      dom.make("span", { class: "captions-text" }, [dom.make("span", { text: "line " + i })]),
    ]));
    dom.drainFrame();
  }
  assert.equal(dom.stats.docQSA, 3);
  assert.equal(dom.stats.docQS, 0);
});
