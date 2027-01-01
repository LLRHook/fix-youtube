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
  // Inline previews share the toggle classes with the full player.
  const WRAPPER = ".ytp-autonav-toggle-button-container";
  const INNER_STATE = ".ytp-autonav-toggle-button[aria-checked]";
  const AUTOPLAY_ON =
    'ytd-watch-flexy #movie_player .ytp-autonav-toggle-button[aria-checked="true"], ' +
    'ytd-watch-flexy #movie_player .ytp-autonav-toggle-button-container[aria-checked="true"]';
  const INACTIVE = '[hidden], [aria-hidden="true"], [disabled], [aria-disabled="true"]';
  const RETRY_MS = 501;
  const ANY = [NAV_LINKS, SHELVES_TO_CHECK, AUTOPLAY_ON].join(", ");
  const HOME = "/feed/subscriptions";
  const SHORTS_RE = /^\/shorts\/([a-zA-Z0-9_-]+)(?:\/|$)/;

  let scheduled = false;
  let rafId = null;
  let fullClean = false;
  let checkAutoplay = false;
  let suspended = false;
  let autoplayTimer = null;
  let retryAt = Infinity;
  const nextClick = new WeakMap();
  const checked = new Set();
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
    checked.add(toggle);
  }

  // Selectors match against the whole document, so ancestors outside root count.
  function scan(root) {
    if (root === document) {
      document.querySelectorAll(NAV_LINKS).forEach(cleanLink);
      document.querySelectorAll(SHELVES_TO_CHECK).forEach((shelf) => changedShelves.add(shelf));
      checked.clear();
      checkAutoplay = true;
      document.querySelectorAll(AUTOPLAY_ON).forEach(noteAutoplay);
      return;
    }
    if (root.matches(NAV_LINKS)) cleanLink(root);
    if (root.matches(SHELVES_TO_CHECK)) changedShelves.add(root);
    if (root.matches(AUTOPLAY_ON)) noteAutoplay(root);
    if (root.firstElementChild) {
      const matches = root.querySelectorAll(ANY);
      for (let i = 0; i < matches.length; i++) {
        const el = matches[i];
        if (el.matches(NAV_LINKS)) cleanLink(el);
        if (el.matches(SHELVES_TO_CHECK)) changedShelves.add(el);
        if (el.matches(AUTOPLAY_ON)) noteAutoplay(el);
      }
    }
  }

  function setRetry(when) {
    if (retryAt === when) return;
    if (autoplayTimer !== null) clearTimeout(autoplayTimer);
    autoplayTimer = null;
    retryAt = when;
    if (when === Infinity) return;
    autoplayTimer = setTimeout(() => {
      autoplayTimer = null;
      retryAt = Infinity;
      checkAutoplay = true;
      schedule();
    }, Math.max(0, when - performance.now()));
  }

  // Each player has its own cooldown. One timer wakes up only when a
  // still-active control was left on. Disabled players wait for a mutation.
  function disableAutoplay() {
    checkAutoplay = false;
    let retry = Infinity;
    for (const toggle of checked) {
      if (toggle.isConnected === false || !toggle.matches(AUTOPLAY_ON)) {
        checked.delete(toggle);
        continue;
      }
      if (toggle.closest(INACTIVE)) continue;
      // A stale container can still say "on" when its button is off.
      if (toggle.matches(WRAPPER) && toggle.querySelector(INNER_STATE)) continue;
      const now = performance.now();
      let due = nextClick.get(toggle) ?? 0;
      if (now >= due) {
        due = now + RETRY_MS;
        nextClick.set(toggle, due);
        toggle.click();
        if (toggle.isConnected === false || !toggle.matches(AUTOPLAY_ON)) {
          checked.delete(toggle);
          continue;
        }
        if (toggle.closest(INACTIVE)) continue;
      }
      retry = Math.min(retry, due);
    }
    setRetry(retry);
  }

  function hasDirtyAncestor(node) {
    for (let p = node.parentElement; p; p = p.parentElement) if (dirtyRoots.has(p)) return true;
    return false;
  }

  function discardWork() {
    fullClean = false;
    checkAutoplay = false;
    checked.clear();
    setRetry(Infinity);
    dirtyRoots.clear();
    changedShelves.clear();
  }

  function clean() {
    scheduled = false;
    rafId = null;
    if (redirect()) return discardWork();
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

  function cancelFrame() {
    if (scheduled) {
      scheduled = false;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
    }
  }

  function cleanPage() {
    if (suspended) return;
    cancelFrame();
    fullClean = true;
    clean();
  }

  function schedule() {
    if (scheduled || suspended) return;
    scheduled = true;
    rafId = requestAnimationFrame(clean);
  }

  function scheduleFull() {
    fullClean = true;
    schedule();
  }

  // A removed player can also have been moved into a preview in this batch.
  // Text changes (including the playback clock) cannot move a control.
  function removedControl(target, removedNodes) {
    for (let i = 0; i < removedNodes.length; i++) {
      const node = removedNodes[i];
      if (node.nodeType !== 1) continue;
      for (const toggle of checked) {
        if (!toggle.isConnected || node.contains(toggle) || toggle.contains(target)) return true;
      }
    }
    return false;
  }

  function onMutations(records) {
    if (!Array.isArray(records) || redirectTarget()) return scheduleFull();
    if (fullClean && scheduled) return;
    for (let i = 0; i < records.length; i++) {
      const { type, target, attributeName, addedNodes, removedNodes } = records[i];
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
        else if (checked.delete(target)) checkAutoplay = true;
        // If the inner state was removed, a legacy wrapper can take over.
        if (target.matches(".ytp-autonav-toggle-button") && !target.hasAttribute("aria-checked")) {
          const wrapper = target.closest(WRAPPER);
          if (checked.has(wrapper)) checkAutoplay = true;
        }
      } else if (type === "attributes") {
        // Readiness changes elsewhere (menus, captions, etc.) do no work.
        for (const toggle of checked) {
          if (target.contains(toggle)) {
            checkAutoplay = true;
            break;
          }
        }
      } else {
        if (!checkAutoplay && checked.size && removedNodes?.length && removedControl(target, removedNodes)) {
          checkAutoplay = true;
        }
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
    const observer = new MutationObserver(onMutations);
    function attach() {
      // The initial click can synchronously replace its player.
      observer.observe(document.documentElement, {
        childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: [
          "aria-checked", "href", "page-subtype", "hidden", "aria-hidden", "disabled", "aria-disabled",
        ],
      });
      cleanPage();
    }
    attach();
    window.addEventListener("pagehide", () => {
      suspended = true;
      observer.disconnect();
      cancelFrame();
      discardWork();
    });
    window.addEventListener("pageshow", () => {
      if (!suspended) return;
      suspended = false;
      attach();
    });
    document.addEventListener("yt-navigate-finish", cleanPage);
    document.addEventListener("yt-page-data-updated", scheduleFull);
    window.addEventListener("popstate", cleanPage);
  }

  if (redirect()) return;
  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
})();
