'use strict'

import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

// `zig build test-server` in the browser repo
const serverRoot = 'http://127.0.0.1:9582';
// Unset: launch the installed Chrome stable (or CHROME_PATH) with a fixed
// environment, so results only change with the Chrome version.
const browserAddress = process.env.BROWSER_ADDRESS;
const browserRepo = process.env.BROWSER_REPO ?? path.resolve(import.meta.dirname, '../../browser');
const timeoutMs = 2000;

const TESTS_DIR = 'src/browser/tests';
const TEST_MARKER = /<meta\s+name=["']?lp-mode["']?\s+content=["']?test["']?\s*\/?>/i;
// <meta name=lp-mode content="skipped: reason">: a file Chrome can't pass for
// a known reason. Never run, even when a filter matches it.
const SKIP_MARKER = /<meta\s+name=["']?lp-mode["']?\s+content=(["'])skipped:\s*(.*?)\1\s*\/?>/i;

// Without a filter, only files tagged with the lp-mode meta run. With one,
// every matching file runs, tagged or not, so a file can be tried before
// it's tagged.
function findTests(filter) {
  const root = path.join(browserRepo, TESTS_DIR);
  const files = fs.readdirSync(root, { recursive: true })
    .filter((rel) => rel.endsWith('.html'))
    .filter((rel) => !filter || rel.includes(filter))
    .map((rel) => {
      const html = fs.readFileSync(path.join(root, rel), 'utf8');
      return {
        rel,
        hint: html.includes('testing.js'),
        tagged: TEST_MARKER.test(html),
        skipped: html.match(SKIP_MARKER)?.[2],
        uses_onload: html.includes('testing.onload'),
      };
    });

  if (!filter) {
    const untagged = files.filter((t) => t.hint && !t.tagged && t.skipped === undefined);
    if (untagged.length !== 0) {
      for (const t of untagged) {
        console.error(`untagged test: ${t.rel}`);
      }
      console.error('add <meta name=lp-mode content=test>, or content="skipped: reason"');
      process.exit(1);
    }
  }

  return files.filter((t) => filter || t.tagged).sort((a, b) => a.rel.localeCompare(b.rel));
}

async function connect() {
  if (browserAddress) {
    return puppeteer.connect({ browserWSEndpoint: browserAddress });
  }

  const browser = await puppeteer.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    // puppeteer's defaults change behavior (cookie_store.html times out)
    ignoreDefaultArgs: true,
    args: [
      '--headless',
      '--disable-gpu',
      '--disable-popup-blocking',
      '--autoplay-policy=no-user-gesture-required',
      // Finch field trials can change web-facing behavior between two
      // profiles of the same version.
      '--enable-benchmarking',
      // Unbranded builds (Chrome for Testing, Chromium) otherwise apply the
      // built-in fieldtrial_testing_config, enabling features branded Chrome
      // ships off (navigator.globalPrivacyControl in 158).
      '--disable-field-trial-config',
      '--lang=en-US',
    ],
    env: {
      ...process.env,
      // UI strings (validationMessage, ...) follow LANG on Linux, --lang elsewhere
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      LANGUAGE: 'en_US',
      TZ: 'UTC',
      // No audio device, as on CI: the default AudioContext rate otherwise
      // follows the hardware (Linux only)
      PULSE_SERVER: 'unix:/nonexistent',
      ALSA_CONFIG_PATH: '/dev/null',
    },
  });
  console.log(await browser.version());
  return browser;
}

// One tab for the whole run: a fresh context per test costs Chrome ~100ms
// each. Storage, cookies and cache carry over from one test to the next.
async function runTest(page, rel, uses_onload) {
  await fetch(`${serverRoot}/reset`);

  const logs = [];
  const onConsole = (msg) => {
    // Chrome's own /favicon.ico request, which the server 404s
    if (msg.location()?.url?.endsWith('/favicon.ico')) {
      return;
    }
    if (msg.type() === 'error' || msg.type() === 'warn') {
      logs.push(`console.${msg.type()}: ${msg.text()}`);
    }
  };
  const onPageError = (err) => logs.push(`pageerror: ${err.message}`);
  page.on('console', onConsole);
  page.on('pageerror', onPageError);

  try {
    await page.goto(`${serverRoot}/${TESTS_DIR}/${rel}`, { waitUntil: 'load', timeout: timeoutMs });

    // Chrome fires some events with the next animation frame (a dialog's
    // close, input.select()'s select), which can come after load, so wait a
    // frame or a testing.onload check sees 0 events. Only for files that
    // use it: a frame per test costs ~10ms.
    if (uses_onload) {
      await withTimeout(page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve))), 'animation frame');
    }

    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        // testing is undefined until testing.js is run
        const ok = await page.evaluate(() => typeof testing === 'undefined' ? false : testing.assertOk());
        if (ok) {
          return { ok: true, logs };
        }
      } catch (err) {
        return { ok: false, error: err.message, logs };
      }

      if (Date.now() >= deadline) {
        await page.evaluate(() => testing.printTimeoutState()).catch(() => {});
        return { ok: false, error: 'timed out', logs };
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } catch (err) {
    return { ok: false, error: err.message, logs };
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
  }
}

// page.evaluate has no timeout of its own: a promise that never settles (e.g.
// requestAnimationFrame in a background tab) would hang the whole run.
function withTimeout(promise, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A test that opens windows (target=_blank, window.open) leaves them behind and
// pushes our tab to the background, where Chrome stops running animation
// frames: close them and bring the tab back.
async function closeOtherPages(context, page) {
  for (const p of await context.pages()) {
    if (p !== page) {
      await p.close().catch(() => {});
    }
  }
  await page.bringToFront();
}

const tests = findTests(process.argv[2]);
if (tests.length === 0) {
  console.log('no tests found');
  process.exit(1);
}

const browser = await connect();
const context = await browser.createBrowserContext();
const page = await context.newPage();

const browserSession = await browser.target().createCDPSession();
const pageSession = await page.createCDPSession();
// Chrome fires no focus/blur events in a page whose window lost focus
await pageSession.send('Emulation.setFocusEmulationEnabled', { enabled: true });
const FIXTURE_ORIGINS = ['http://127.0.0.1:9582', 'http://localhost:9582'];
// alert/confirm/prompt block until answered. Dismissing returns what
// Lightpanda does headless: undefined, false, null. A dismissed beforeunload
// would cancel the next fixture's navigation, so accept that one.
page.on('dialog', (dialog) => dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss());
// testing.js otherwise calls assertOk on load itself, which would run
// the testing.onload callbacks a second time.
await page.evaluateOnNewDocument(() => { window.__lp_external_runner = true; });

let failures = 0;
const skipped = [];
for (const { rel, tagged, skipped: reason, uses_onload } of tests) {
  if (reason !== undefined) {
    skipped.push(`SKIP ${rel}: ${reason}`);
    continue;
  }
  const name = tagged ? rel : `${rel} (untagged)`;
  for (const origin of FIXTURE_ORIGINS) {
    // Fixtures share one context, so per-origin state outlives them, reset it.
    await pageSession.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
  }
  await browserSession.send('Browser.setPermission', {
    browserContextId: context.id,
    permission: { name: 'geolocation' },
    setting: 'prompt',
  });
  // Session history outlives a fixture too. At Chrome's 50 entry cap a push drops
  // the oldest entry, and history.go() can land on an earlier fixture.
  await pageSession.send('Page.resetNavigationHistory');
  const result = await runTest(page, rel, uses_onload);
  await closeOtherPages(context, page);
  if (result.ok) {
    process.stdout.write('.');
    continue;
  }

  failures += 1;
  console.log(`FAIL ${name}: ${result.error}`);
  for (const line of result.logs) {
    console.log(`     ${line.replaceAll('\n', '\n     ')}`);
  }
}
await context.close();
await (browserAddress ? browser.disconnect() : browser.close());

if (skipped.length !== 0) {
  console.log(`\n${skipped.join('\n')}`);
}
const ran = tests.length - skipped.length;
console.log(`\n${ran - failures}/${ran} passed${skipped.length === 0 ? '' : `, ${skipped.length} skipped`}`);
process.exit(failures === 0 ? 0 : 1);
