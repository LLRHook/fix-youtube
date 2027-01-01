// A fixed, local cleanup of desktop YouTube. No settings or watch tracking.
(() => {
  "use strict";
  if (window.top !== window || location.pathname.startsWith("/embed/")) return;

  const recommendationTitles = new Set([
    "people also watched", "for you", "recommended", "breaking news",
    "channels new to you", "popular near you", "trending", "watch it again",
    "previously watched", "you might also like", "people also search for",
  ]);
  const NAV_LINKS =
    'ytd-topbar-logo-renderer a[href], #logo a[href], ' +
    'ytd-guide-entry-renderer a[href="/"], ytd-mini-guide-entry-renderer a[href="/"]';
  // Limit title matching to search/feed shelves, preserving channel pages.
  const SHELVES =
    'ytd-search ytd-shelf-renderer, ' +
    'ytd-browse[page-subtype="subscriptions"] ytd-rich-shelf-renderer';
  // Include hidden shelves that a reused container has moved out of scope.
  const SHELVES_TO_CHECK = SHELVES + ", .fix-yt-recommendation";
  // aria-checked is normally on the inner button, not its container.
  const AUTOPLAY_ON =
    '.ytp-autonav-toggle-button[aria-checked="true"], ' +
    '.ytp-autonav-toggle-button-container[aria-checked="true"]';
  const ANY = [NAV_LINKS, SHELVES_TO_CHECK, AUTOPLAY_ON].join(", ");
  const HOME = "/feed/subscriptions";
  const SHORTS_RE = /^\/shorts\/([a-zA-Z0-9_-]+)(?:\/|$)/;

  let scheduled = false;
  let rafId = null;
  let fullClean = false;
  let checkAutoplay = false;
  let autoplayHint = null;
  let autoplayTimer = null;
  let attempted = new WeakSet();
  const dirtyRoots = new Set();
  const changedShelves = new Set();

  function redirectTarget() {
    const path = location.pathname;
    if (path === "/") return "https://www.youtube.com/feed/subscriptions";
    if (path.startsWith("/shorts/")) {
      const shorts = path.match(SHORTS_RE);
      if (shorts) return "https://www.youtube.com/watch?v=" + shorts[1];
    }
    return null;
  }

  function redirect() {
    const url = redirectTarget();
    if (url) location.replace(url);
    return url !== null;
  }

  // Change navigation links, never links inside descriptions or comments.
  function cleanLink(link) {
    if (link.isConnected === false) return;
    if (link.getAttribute("href") !== HOME) link.setAttribute("href", HOME);
  }

  function cleanShelf(shelf) {
    if (shelf.isConnected === false) return;
    const inScope = typeof shelf.matches === "function" ? shelf.matches(SHELVES) : true;
    const title = inScope ? shelf.querySelector("#title-text, #title") : null;
    const raw = title ? title.textContent : "";
    const hidden = raw ? recommendationTitles.has(raw.trim().toLowerCase()) : false;
    // Re-evaluate renderers reused by YouTube after navigation.
    shelf.classList.toggle("fix-yt-recommendation", hidden);
  }

  function noteAutoplay(toggle) {
    checkAutoplay = true;
    if (!autoplayHint) autoplayHint = toggle;
  }

  // Selectors match against the whole document, so ancestors outside root count.
  function scan(root) {
    if (root === document) {
      document.querySelectorAll(NAV_LINKS).forEach(cleanLink);
      document.querySelectorAll(SHELVES_TO_CHECK).forEach((shelf) => changedShelves.add(shelf));
      if (!checkAutoplay) {
        const toggle = document.querySelector(AUTOPLAY_ON);
        if (toggle) noteAutoplay(toggle);
      }
      return;
    }
    if (root.matches(NAV_LINKS)) cleanLink(root);
    if (root.matches(SHELVES_TO_CHECK)) changedShelves.add(root);
    if (!checkAutoplay && root.matches(AUTOPLAY_ON)) noteAutoplay(root);
    if (root.firstElementChild) {
      const matches = root.querySelectorAll(ANY);
      for (let i = 0; i < matches.length; i++) {
        const el = matches[i];
        if (el.matches(NAV_LINKS)) cleanLink(el);
        if (el.matches(SHELVES_TO_CHECK)) changedShelves.add(el);
        if (!checkAutoplay && el.matches(AUTOPLAY_ON)) noteAutoplay(el);
      }
    }
  }

  // A cached player can stay checked and ignore every click. Try the
  // other active controls before retrying it, without retaining old players.
  function nextControl(first) {
    if (attempted.has(first)) {
      for (const toggle of document.querySelectorAll(AUTOPLAY_ON)) {
        if (!attempted.has(toggle)) return toggle;
      }
      attempted = new WeakSet();
    }
    return first;
  }

  // Click, then re-check every 501 ms until YouTube reports autoplay off.
  function disableAutoplay() {
    checkAutoplay = false;
    const hint = autoplayHint;
    autoplayHint = null;
    if (autoplayTimer !== null) return;
    const first =
      hint &&
      hint.isConnected !== false &&
      (typeof hint.matches !== "function" || hint.matches(AUTOPLAY_ON))
        ? hint
        : document.querySelector(AUTOPLAY_ON);
    if (!first) {
      attempted = new WeakSet();
      return;
    }
    const toggle = nextControl(first);
    autoplayTimer = setTimeout(() => {
      autoplayTimer = null;
      checkAutoplay = true;
      schedule();
    }, 501);
    toggle.click();
    // A successful synchronous click needs no extra search on re-enable.
    if (toggle.matches?.(AUTOPLAY_ON)) attempted.add(toggle);
  }

  function hasDirtyAncestor(node) {
    for (let p = node.parentElement; p; p = p.parentElement) if (dirtyRoots.has(p)) return true;
    return false;
  }

  function clean() {
    scheduled = false;
    rafId = null;
    if (redirect()) {
      fullClean = false;
      checkAutoplay = false;
      autoplayHint = null;
      dirtyRoots.clear();
      changedShelves.clear();
      if (autoplayTimer !== null) {
        if (typeof clearTimeout === "function") clearTimeout(autoplayTimer);
        autoplayTimer = null;
      }
      return;
    }
    if (fullClean) {
      scan(document);
    } else {
      for (const root of dirtyRoots) {
        if (root.isConnected !== false && !hasDirtyAncestor(root)) scan(root);
      }
    }
    changedShelves.forEach(cleanShelf);
    fullClean = false;
    dirtyRoots.clear();
    changedShelves.clear();
    if (checkAutoplay) disableAutoplay();
  }

  function cleanPage() {
    if (scheduled) {
      scheduled = false;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
    }
    fullClean = true;
    clean();
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    rafId = requestAnimationFrame(clean);
  }

  function scheduleFull() {
    fullClean = true;
    schedule();
  }

  function onMutations(records) {
    if (!Array.isArray(records) || redirectTarget()) return scheduleFull();
    if (fullClean && scheduled) return;
    for (let i = 0; i < records.length; i++) {
      const { type, target, attributeName, addedNodes } = records[i];
      if (attributeName === "page-subtype") {
        // Only descendants of this browse view can enter or leave shelf scope.
        if (target.matches("ytd-browse")) dirtyRoots.add(target);
      } else if (attributeName === "href") {
        // Defer to the next frame: writing here could loop with a page observer.
        if (target.getAttribute("href") !== HOME && target.matches(NAV_LINKS)) {
          dirtyRoots.add(target);
        }
      } else if (attributeName === "aria-checked") {
        if (target.matches(AUTOPLAY_ON)) noteAutoplay(target);
      } else {
        const element = type === "characterData" ? target.parentElement : target;
        if (element && typeof element.closest === "function") {
          for (
            let shelf = element.closest(SHELVES_TO_CHECK);
            shelf;
            shelf = shelf.parentElement ? shelf.parentElement.closest(SHELVES_TO_CHECK) : null
          ) {
            changedShelves.add(shelf);
          }
        }
        if (type === "childList" && addedNodes) {
          for (let j = 0; j < addedNodes.length; j++) {
            const node = addedNodes[j];
            if (node.nodeType === 1 && (node.firstElementChild || node.matches(ANY))) {
              dirtyRoots.add(node);
            }
          }
        }
      }
    }
    if (checkAutoplay || dirtyRoots.size || changedShelves.size) schedule();
  }

  function start() {
    cleanPage();
    new MutationObserver(onMutations).observe(document.documentElement, {
      childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ["aria-checked", "href", "page-subtype"],
    });
    document.addEventListener("yt-navigate-finish", cleanPage);
    document.addEventListener("yt-page-data-updated", scheduleFull);
    window.addEventListener("popstate", cleanPage);
  }

  if (redirect()) return;
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})();
