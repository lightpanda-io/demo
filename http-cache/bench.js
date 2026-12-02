// Copyright 2023-2026 Lightpanda (Selecy SAS)
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
"use strict";

// Scenarios:
//   script   - /caching/simple.html, which loads simple.js
//   img      - /caching/simple-img.html, which loads simple.png
//   parallel - CONCURRENCY browser contexts hitting /caching/simple.html
//              at once, to see how the cache behaves under a stampede
//              rather than one request at a time.
//
// Usage:
//   go runner/main.go -serve
//   RUNS=20 node http-cache/bench.js
//
// Env:
//   BASE_URL        default http://127.0.0.1:1234
//   BROWSER_ADDRESS default ws://127.0.0.1:9222 (see helpers.js)
//   RUNS            navigations per scenario, default 20
//   CONCURRENCY     concurrent navigations in the parallel scenario, default 15

import { writeFileSync } from "node:fs";
import { connectBrowser, needsCache } from "../puppeteer/helpers.js";

const baseURL = process.env.BASE_URL ?? "http://127.0.0.1:1234";
const runs = process.env.RUNS ? parseInt(process.env.RUNS) : 20;
const concurrency = process.env.CONCURRENCY
  ? parseInt(process.env.CONCURRENCY)
  : 15;

const scenarios = [
  { name: "script", path: "/caching/simple.html", resource: "simple.js" },
  { name: "img", path: "/caching/simple-img.html", resource: "simple.png" },
];

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pct = (p) =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return {
    min: sorted[0],
    max: sorted[sorted.length - 1],
    avg: sum / sorted.length,
    p50: pct(0.5),
    p95: pct(0.95),
  };
}

function collectEntries() {
  // Read straight from the Performance Timeline rather than a buffered
  // PerformanceObserver — lightpanda's PerformanceObserver doesn't
  // replay entries recorded before observe() is called even with
  // buffered: true, so a sub-resource like simple.js never reaches an
  // observer installed via evaluateOnNewDocument. getEntriesByType is
  // queried after 'load', once every entry already exists.
  const all = [
    ...performance.getEntriesByType("navigation"),
    ...performance.getEntriesByType("resource"),
  ];
  const toPlain = (e) => ({
    name: e.name,
    entryType: e.entryType,
    startTime: e.startTime,
    duration: e.duration,
    domainLookupStart: e.domainLookupStart,
    domainLookupEnd: e.domainLookupEnd,
    connectStart: e.connectStart,
    connectEnd: e.connectEnd,
    requestStart: e.requestStart,
    responseStart: e.responseStart,
    responseEnd: e.responseEnd,
    nextHopProtocol: e.nextHopProtocol,
    loadEventEnd: e.loadEventEnd,
  });
  return all.map(toPlain);
}

// Request time for a named sub-resource (e.g. "simple.js"): responseEnd -
// requestStart, so it covers both the cache lookup/network wait and the
// body transfer, not just time-to-first-byte. Only valid for comparing
// the same cache-state (warm vs warm, cold vs cold) across builds — a
// cache hit collapses requestStart to startTime (no connection phase to
// measure), so comparing a cold run's requestStart (post-connect) against
// a warm run's requestStart (pre-connect) is not apples to apples.
function resourceTiming(entries, resourceName) {
  const r = entries.find(
    (e) => e.entryType === "resource" && e.name.endsWith(resourceName),
  );
  return r ? r.responseEnd - r.requestStart : null;
}

// Derives phase breakdown (ms) from a navigation entry: dns, connect,
// ttfb (request sent -> first byte), download, and the gap between
// responseEnd and loadEventEnd (parse/render + remaining sub-resources).
function navPhases(nav) {
  if (!nav) return null;
  return {
    dns: nav.domainLookupEnd - nav.domainLookupStart,
    connect: nav.connectEnd - nav.connectStart,
    ttfb: nav.responseStart - nav.requestStart,
    download: nav.responseEnd - nav.responseStart,
    postLoad: nav.loadEventEnd - nav.responseEnd,
  };
}

// Times one navigation on an already-open page and collects its
// Performance entries. Doesn't touch the cache or close the page —
// callers own that, so this can be reused by both the one-page-at-a-time
// scenarios and the concurrent stampede (which can't afford its own
// browser context per request; see runStampede).
async function navigatePage(page, target) {
  const start = process.hrtime.bigint();
  await page.goto(target, { waitUntil: "load", timeout: 4000 });
  const durationMs = Number(process.hrtime.bigint() - start) / 1e6;

  const entries = await page.evaluate(collectEntries);
  const nav = entries.find((e) => e.entryType === "navigation");

  return {
    durationMs,
    navPhases: navPhases(nav),
    entries, // raw PerformanceEntry data, kept for debugging timing anomalies
  };
}

async function navigateOnce(browser, target, { clearCache }) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();

  if (clearCache) {
    const client = await page._client();
    await client.send("Network.enable");
    await client.send("Network.clearBrowserCache");
  }

  const result = await navigatePage(page, target);

  await page.close();
  await context.close();

  return result;
}

async function runScenario(browser, scenario) {
  const target = baseURL + scenario.path;
  console.log(`\n=== scenario: ${scenario.name} (${target}) ===`);

  const cold = [];
  for (let i = 0; i < runs; i++) {
    cold.push(await navigateOnce(browser, target, { clearCache: true }));
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const client = await page._client();
    await client.send("Network.clearBrowserCache");
    await page.close();
    await context.close();
  }

  // Run once to populate cache.
  await navigateOnce(browser, target, { clearCache: false });

  const warm = [];
  for (let i = 0; i < runs; i++) {
    warm.push(await navigateOnce(browser, target, { clearCache: false }));
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  const coldStats = stats(cold.map((r) => r.durationMs));
  const warmStats = stats(warm.map((r) => r.durationMs));

  const coldResourceStats = stats(
    cold
      .map((r) => resourceTiming(r.entries, scenario.resource))
      .filter((v) => v !== null),
  );
  const warmResourceStats = stats(
    warm
      .map((r) => resourceTiming(r.entries, scenario.resource))
      .filter((v) => v !== null),
  );

  const phaseStats = (runsArr, phase) =>
    stats(runsArr.map((r) => r.navPhases?.[phase] ?? 0));
  const phases = ["dns", "connect", "ttfb", "download", "postLoad"];

  console.log(`cold (cache cleared each run), ms:`, coldStats);
  console.log(`warm (cache persists across runs), ms:`, warmStats);
  console.log(
    "speedup (cold avg / warm avg):",
    (coldStats.avg / warmStats.avg).toFixed(2) + "x",
  );

  console.log(
    `${scenario.resource} request time (responseEnd - requestStart), ms:`,
  );
  console.log("  cold:", coldResourceStats);
  console.log("  warm:", warmResourceStats);

  console.log("navigation phase breakdown (avg ms):");
  for (const phase of phases) {
    const c = phaseStats(cold, phase).avg;
    const w = phaseStats(warm, phase).avg;
    console.log(
      `  ${phase.padEnd(10)} cold=${c.toFixed(2)}  warm=${w.toFixed(2)}`,
    );
  }

  return { target, cold, warm };
}

// lightpanda only allows one BrowserContext at a time (createBrowserContext
// errors with "Cannot have more than one browser context at a time" if one
// is already open), so true concurrency can't come from concurrent
// contexts the way the sequential scenarios use them. Multiple pages
// (CDP targets) within the single default context work fine concurrently,
// so the stampede opens `concurrency` pages via browser.newPage() and
// navigates them all at once with Promise.all.
async function clearCache(browser) {
  const page = await browser.newPage();
  const client = await page._client();
  await client.send("Network.enable");
  await client.send("Network.clearBrowserCache");
  await page.close();
}

// Fires `concurrency` concurrent navigations to the same target. Reports
// both the wall-clock time for the whole batch (what a real stampede
// costs) and the per-request duration stats within it.
async function runStampede(browser, target) {
  const pages = await Promise.all(
    Array.from({ length: concurrency }, () => browser.newPage()),
  );

  const batchStart = process.hrtime.bigint();
  const results = await Promise.all(
    pages.map((page) => navigatePage(page, target)),
  );
  const batchMs = Number(process.hrtime.bigint() - batchStart) / 1e6;

  await Promise.all(pages.map((page) => page.close()));

  return { batchMs, results };
}

async function runParallelScenario(browser, scenario) {
  const target = baseURL + scenario.path;
  console.log(
    `\n=== scenario: ${scenario.name} (${target}, concurrency=${concurrency}) ===`,
  );

  const cold = [];
  for (let i = 0; i < runs; i++) {
    await clearCache(browser);
    cold.push(await runStampede(browser, target));
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  // Warm up once so the batches below hit an already-populated cache.
  // Uses browser.newPage() rather than navigateOnce(), since newPage()
  // opens pages on the default context and the stampede above has
  // already created one — createBrowserContext() would collide with it.
  {
    const page = await browser.newPage();
    await navigatePage(page, target);
    await page.close();
  }

  const warm = [];
  for (let i = 0; i < runs; i++) {
    warm.push(await runStampede(browser, target));
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  const coldBatchStats = stats(cold.map((b) => b.batchMs));
  const warmBatchStats = stats(warm.map((b) => b.batchMs));
  const coldReqStats = stats(
    cold.flatMap((b) => b.results.map((r) => r.durationMs)),
  );
  const warmReqStats = stats(
    warm.flatMap((b) => b.results.map((r) => r.durationMs)),
  );

  const coldResourceStats = stats(
    cold
      .flatMap((b) => b.results.map((r) => resourceTiming(r.entries, scenario.resource)))
      .filter((v) => v !== null),
  );
  const warmResourceStats = stats(
    warm
      .flatMap((b) => b.results.map((r) => resourceTiming(r.entries, scenario.resource)))
      .filter((v) => v !== null),
  );

  console.log(
    `cold batch (${concurrency} concurrent navigations after clear), ms:`,
    coldBatchStats,
  );
  console.log(
    `warm batch (${concurrency} concurrent navigations, cache populated), ms:`,
    warmBatchStats,
  );
  console.log(
    "batch speedup (cold avg / warm avg):",
    (coldBatchStats.avg / warmBatchStats.avg).toFixed(2) + "x",
  );
  console.log("cold per-request duration, ms:", coldReqStats);
  console.log("warm per-request duration, ms:", warmReqStats);
  console.log(
    `${scenario.resource} request time (responseEnd - requestStart), ms:`,
  );
  console.log("  cold:", coldResourceStats);
  console.log("  warm:", warmResourceStats);

  return { target, concurrency, cold, warm };
}

(async () => {
  const browser = await connectBrowser();
  await needsCache(browser);

  console.log(`runs per scenario: ${runs}`);

  const results = {};
  for (const scenario of scenarios) {
    results[scenario.name] = await runScenario(browser, scenario);
  }
  results.parallel = await runParallelScenario(browser, {
    name: "parallel",
    path: "/caching/simple.html",
    resource: "simple.js",
  });

  await browser.disconnect();

  writeFileSync(
    "http-cache/results.json",
    JSON.stringify({ runs, concurrency, results }, null, 2),
  );
})();
