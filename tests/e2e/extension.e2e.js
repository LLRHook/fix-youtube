// Installed-extension smoke tests for the built packages. Run `python build.py` first.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const h = require("./harness");

const BROWSERS = (process.env.E2E_BROWSERS || "chrome,firefox").split(",");
const SUBSCRIPTIONS = "https://www.youtube.com/feed/subscriptions";
const WATCH = "https://www.youtube.com/watch?v=Ab_c-D12345";
const SHARED_SHORT = "https://www.youtube.com/shorts/Ab_c-D12345?feature=share";
const CLEAN = { logo: "/feed/subscriptions", ordinary: true, short: false, navShorts: false, related: false, autoplay: "false" };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function session(t, browser) {
  const site = await h.startYouTube();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fix-yt-profile-"));
  const extension = fs.mkdtempSync(path.join(os.tmpdir(), "fix-yt-extension-"));
  const s = { site, profile, extension, browser: await h.launch(browser, site.port, profile) };
  t.after(async () => {
    await s.browser.close();
    site.close();
    for (const dir of [profile, extension]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return s;
}

for (const name of BROWSERS) {
  test(name + ": installed extension", async t => {
    const { site, browser } = await session(t, name);
    const { id } = await browser.installExtension(path.join(h.root, "dist-" + name));
    const page = await browser.newPage();

    for (const fixture of ["browser.html", "replay.html"]) {
      await t.test("DOM/CSS regression fixture passes: " + fixture, async () => {
        await page.goto(pathToFileURL(path.join(h.root, "tests", fixture)).href);
        await page.waitForFunction(() => window.testResults, { timeout: 10000 });
        const results = await page.evaluate(() => window.testResults);
        assert.ok(results.length > 0);
        assert.deepEqual(results.filter(result => !result.pass).map(result => result.name), []);
      });
    }

    await t.test("Home opens Subscriptions before YouTube is requested", async () => {
      for (const url of ["https://www.youtube.com/", "https://www.youtube.com/?app=desktop", "https://youtube.com/"]) {
        assert.deepEqual(await h.visit(site, page, url), [SUBSCRIPTIONS], url);
      }
    });

    await t.test("Shorts links open the standard player with the complete video ID", async () => {
      for (const url of [
        "https://www.youtube.com/shorts/Ab_c-D12345",
        "https://www.youtube.com/shorts/Ab_c-D12345?feature=share",
        "https://youtube.com/shorts/Ab_c-D12345/?si=example",
        "https://www.youtube.com/shorts/Ab_c-D12345#details",
      ]) {
        assert.deepEqual(await h.visit(site, page, url), [WATCH], url);
      }
    });

    await t.test("styles and content script are injected", async () => {
      await page.goto("https://www.youtube.com/results?search_query=nasa");
      await h.cleaned(page);
      assert.deepEqual(await h.state(page), CLEAN);
    });

    await t.test("inactive watch players, previews and disabled replacements wait for readiness", async () => {
      await page.goto(WATCH);
      await h.cleaned(page);
      await page.evaluate(() => {
        const old = document.querySelector("ytd-watch-flexy");
        old.hidden = true;
        old.id = "retained";
        const button = old.querySelector("button");
        button.setAttribute("aria-checked", "true");
        const preview = button.cloneNode(true);
        preview.id = "preview";
        const next = old.cloneNode(true);
        next.id = "next-watch";
        next.hidden = false;
        next.querySelector("#movie_player").setAttribute("aria-disabled", "true");
        window.taps = [];
        for (const [node, label] of [[button, "old"], [preview, "preview"], [next.querySelector("button"), "next"]]) {
          node.onclick = () => {
            window.taps.push(label);
            node.setAttribute("aria-checked", "false");
          };
        }
        document.body.append(preview, next);
        history.pushState({}, "", "/watch?v=next");
        document.dispatchEvent(new Event("yt-navigate-finish"));
      });
      await pause(650);
      assert.deepEqual(await page.evaluate(() => window.taps), []);
      await page.$eval("#next-watch #movie_player", node => node.removeAttribute("aria-disabled"));
      await page.waitForFunction(() => window.taps.length > 0, { timeout: 3000 });
      assert.deepEqual(await page.evaluate(() => window.taps), ["next"]);
      await page.$eval("#retained", node => { node.hidden = false; });
      await page.waitForFunction(() => window.taps.length > 1, { timeout: 3000 });
      assert.deepEqual(await page.evaluate(() => window.taps), ["next", "old"]);
    });

    await t.test("client-side navigation to Shorts uses the standard player", async () => {
      await page.goto(SUBSCRIPTIONS);
      site.requests.length = 0;
      await page.evaluate(() => {
        history.pushState({}, "", "/shorts/Ab_c-D12345");
        document.dispatchEvent(new CustomEvent("yt-navigate-finish"));
      });
      await h.until(() => site.requests.length > 0);
      assert.deepEqual([...new Set(site.requests)], [WATCH]);
    });

    await t.test("embedded players are untouched", async () => {
      await page.goto("https://www.youtube.com/embed/Ab_c-D12345");
      await pause(500);
      const embed = await h.state(page);
      assert.equal(embed.logo, "/");
      assert.equal(embed.short, true);
    });

    // WebDriver BiDi refuses moz-extension navigation; tests/package.test.js covers the markup.
    await t.test("popup offers one link to Subscriptions", { skip: name === "firefox" }, async () => {
      await page.goto(h.extensionPage(name, id, "popup.html"));
      assert.deepEqual(await page.$$eval("a", links => links.map(link => link.href)), [SUBSCRIPTIONS]);
    });

    await t.test("uninstall restores ordinary YouTube", async () => {
      await page.close();
      await browser.uninstallExtension(id);
      const ordinary = await browser.newPage();
      assert.deepEqual(await h.visit(site, ordinary, "https://www.youtube.com/"), ["https://www.youtube.com/"]);
      await pause(500);
      assert.equal((await h.state(ordinary)).short, true);
    });
  });

  test(name + ": upgrade from the configurable 0.2.0 release", async t => {
    const { site, browser, extension } = await session(t, name);
    h.legacyExtension(name, extension);
    const { id } = await browser.installExtension(extension);
    const page = await browser.newPage();
    // 0.2.0 writes its dynamic rules after reading settings on install.
    if (name === "chrome") await h.until(async () => (await h.dynamicRules(name, page, id)).length === 2);
    else await pause(1000);
    const existing = await browser.newPage();
    await existing.goto("https://www.youtube.com/results?search_query=nasa");

    await page.goto("about:blank");
    h.copyBuild(name, extension);
    assert.equal((await browser.installExtension(extension)).id, id);
    await pause(1000);

    // Firefox cannot open extension pages here, and its 0.2.0 rules redirect like the fixed rules.
    await t.test("legacy dynamic rules are removed", { skip: name === "firefox" }, async () => {
      assert.deepEqual(await h.dynamicRules(name, page, id), []);
    });

    await t.test("fixed redirects apply after the update", async () => {
      assert.deepEqual(await h.visit(site, page, SHARED_SHORT), [WATCH]);
      assert.deepEqual(await h.visit(site, page, "https://www.youtube.com/"), [SUBSCRIPTIONS]);
    });

    await t.test("an existing tab recovers after reload", async () => {
      await existing.reload({ waitUntil: "load" });
      await h.cleaned(existing);
      assert.deepEqual(await h.state(existing), CLEAN);
    });
  });
}

if (BROWSERS.includes("chrome")) {
  test("chrome: browser restart, disable and re-enable", async t => {
    const site = await h.startYouTube();
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fix-yt-profile-"));
    const load = [path.join(h.root, "dist-chrome")];
    let browser = await h.launch("chrome", site.port, profile, load);
    t.after(async () => {
      await browser.close();
      site.close();
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    });
    const worker = await browser.waitForTarget(target =>
      target.type() === "service_worker" && target.url().endsWith("/background.js"));
    const id = new URL(worker.url()).host;
    await browser.close();
    browser = await h.launch("chrome", site.port, profile, load);

    // Launch can resolve before Chrome has restored unpacked extensions.
    // Navigating to the popup early blocks and detaches the test frame.
    const settings = await browser.newPage();
    await settings.goto("chrome://extensions");
    async function waitForState(enabled) {
      // Include disabled installations, which are absent from the active set.
      await settings.waitForFunction((extensionId, value) => new Promise(resolve => {
        chrome.management.getAll(entries => resolve(entries.some(entry =>
          entry.id === extensionId && entry.enabled === value)));
      }), { timeout: 5000, polling: 50 }, id, enabled);
    }
    await waitForState(true);
    const page = await browser.newPage();

    await t.test("rules apply after a restart and no legacy rules return", async () => {
      assert.deepEqual(await h.dynamicRules("chrome", page, id), []);
      assert.deepEqual(await h.visit(site, page, "https://www.youtube.com/"), [SUBSCRIPTIONS]);
      await h.cleaned(page);
    });

    const setEnabled = async enabled => {
      await settings.evaluate((extensionId, value) => chrome.management.setEnabled(extensionId, value), id, enabled);
      await waitForState(enabled);
    };

    await t.test("disabling restores ordinary YouTube", async () => {
      await setEnabled(false);
      assert.deepEqual(await h.visit(site, page, "https://www.youtube.com/"), ["https://www.youtube.com/"]);
      await pause(500);
      assert.equal((await h.state(page)).short, true);
    });

    await t.test("re-enabling restores the cleanup", async () => {
      await setEnabled(true);
      assert.deepEqual(await h.visit(site, page, SHARED_SHORT), [WATCH]);
      await h.cleaned(page);
      assert.deepEqual(await h.state(page), CLEAN);
    });
  });
}
