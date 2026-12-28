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
//   script          - /caching/simple.html, which loads simple.js (1 byte)
//   blob-10k        - /caching/blob-10k.html, loads a 10KB script
//   blob-1m         - /caching/blob-1m.html, loads a 1MB script
//   parallel-reads  - CONCURRENCY pages hitting the same, already-cached
//                      target at once (a read stampede), run against
//                      simple.html, blob-10k.html and blob-1m.html.
//   parallel-writes - CONCURRENCY pages hitting CONCURRENCY distinct,
//                      never-before-seen URLs at once (a write stampede:
//                      every request is a cache miss that stores a new
//                      entry, and none of them contend on the same key),
//                      run against the same three targets.
//   parallel-mixed  - CONCURRENCY pages, half reading the shared cached
//                      URL and half writing distinct new ones, all fired
//                      together (reads and writes interleaved), run
//                      against the same three targets.
//
// Usage:
//   go runner/main.go -serve
//   RUNS=20 node http-cache/bench.js
//
// Env:
//   BASE_URL        default http://127.0.0.1:1234
//   BROWSER_ADDRESS default ws://127.0.0.1:9222 (see helpers.js)
//   RUNS            navigations per scenario, default 20
//   CONCURRENCY     concurrent navigations in the parallel scenarios, default 5

import { writeFileSync } from "node:fs";
import { connectBrowser, needsCache } from "../puppeteer/helpers.js";

const baseURL = process.env.BASE_URL ?? "http://127.0.0.1:1234";
const runs = process.env.RUNS ? parseInt(process.env.RUNS) : 20;
const concurrency = process.env.CONCURRENCY
  ? parseInt(process.env.CONCURRENCY)
  : 5;

// Also doubles as the set of targets the parallel-* scenarios run
// against (see bottom of file), so the read/write/mixed stampedes get
// the same small/large payload comparison as the sequential runs.
const scenarios = [
  { name: "script", path: "/caching/simple.html", resource: "simple.js" },
  // Realistically-sized payloads (simple.js is 1 byte, which hides any
  // transfer-time or cache storage/retrieval cost behind fixed overhead):
  // a small script and a large asset.
  { name: "blob-10k", path: "/caching/blob-10k.html", resource: "blob-10k.js" },
  { name: "blob-1m", path: "/caching/blob-1m.html", resource: "blob-1m.js" },
  // 20 async 10KB scripts (blob-10k.js?n=1..20, each its own cache entry;
  // see many-10k.html) in flight at once, so several cache writes can land
  // in the same event-loop pass instead of one per navigation.
  {
    name: "many-10k",
    path: "/caching/many-10k.html",
    resource: "blob-10k.js",
    count: 20,
  },
];

function stats(values) {
  // An empty sample set would otherwise come out as NaN/undefined and
  // silently pass for a result (e.g. a scenario whose sub-resource never
  // loaded).
  if (values.length === 0) throw new Error("stats: no samples");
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
  const all = [
    ...performance.getEntriesByType("navigation"),
    ...performance.getEntriesByType("resource"),
  ];
  const toPlain = (e) => ({
    name: e.name,
    entryType: e.entryType,
    startTime: e.startTime,
    duration: e.duration,
    fetchStart: e.fetchStart,
    domainLookupStart: e.domainLookupStart,
    domainLookupEnd: e.domainLookupEnd,
    connectStart: e.connectStart,
    connectEnd: e.connectEnd,
    requestStart: e.requestStart,
    responseStart: e.responseStart,
    responseEnd: e.responseEnd,
    nextHopProtocol: e.nextHopProtocol,
    loadEventEnd: e.loadEventEnd,
    transferSize: e.transferSize,
    encodedBodySize: e.encodedBodySize,
    decodedBodySize: e.decodedBodySize,
  });
  return all.map(toPlain);
}

// Request time for a named sub-resource (e.g. "simple.js"): responseEnd -
// fetchStart, so it covers everything from "the browser decided to fetch
// this" through delivery — cache lookup/network wait and body transfer
// alike. fetchStart (unlike requestStart) is pinned to the same point in
// both paths: a cache hit collapses dns/connect/requestStart down to
// fetchStart (no connection phase to measure), while a cache miss places
// requestStart after DNS+connect. Anchoring on requestStart would compare
// a post-connect timestamp (cold) against a pre-connect one (warm); this
// is valid cold vs warm, not just within one cache state.
//
// Matched on the URL path, so "blob-10k.js" also matches "blob-10k.js?n=3".
// When a page loads `count` of them, this is the span from the first
// fetchStart to the last responseEnd, and the page must have loaded
// exactly that many.
function resourceTiming(entries, resourceName, count = 1) {
  const matches = entries.filter(
    (e) =>
      e.entryType === "resource" &&
      new URL(e.name).pathname.endsWith("/" + resourceName),
  );
  if (matches.length !== count) {
    throw new Error(
      `expected ${count} ${resourceName} entries, got ${matches.length}`,
    );
  }
  const start = Math.min(...matches.map((e) => e.fetchStart));
  const end = Math.max(...matches.map((e) => e.responseEnd));
  return end - start;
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
  const response = await page.goto(target, {
    waitUntil: "load",
    timeout: 4000,
  });
  const durationMs = Number(process.hrtime.bigint() - start) / 1e6;

  // A missing fixture would otherwise be benchmarked as a tiny 404 page.
  if (response && !response.ok()) {
    throw new Error(`${target}: HTTP ${response.status()}`);
  }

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
      .map((r) =>
        resourceTiming(r.entries, scenario.resource, scenario.count),
      ),
  );
  const warmResourceStats = stats(
    warm
      .map((r) =>
        resourceTiming(r.entries, scenario.resource, scenario.count),
      ),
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
    `${scenario.resource}${scenario.count ? ` x${scenario.count}` : ""} request time (responseEnd - fetchStart), ms:`,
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

// lightpanda runs every page of a CDP connection on that connection's one
// worker thread, so `concurrency` pages on a single connection only
// interleave on one event loop. For real parallelism the stampedes below
// open `concurrency` separate CDP connections (one worker thread each,
// all sharing the same HTTP cache), put one page on each, and navigate
// them all at once with Promise.all.
async function clearCache(browser) {
  const page = await browser.newPage();
  const client = await page._client();
  await client.send("Network.enable");
  await client.send("Network.clearBrowserCache");
  await page.close();
}

// Monotonic counter folded into "write" URLs so every one of them is a
// cache key the server has never seen before — a miss that stores a new
// entry, as opposed to a "read" that hits an already-populated one.
let writeCounter = 0;
function writeTarget(target) {
  return `${target}?w=${++writeCounter}`;
}

// Navigates `pages.length` pages at once, one target per page (as
// produced by `targetFor`), and reports both the batch wall-clock time
// and the per-page results, each tagged with its `kind`.
async function runBatch(pages, targetFor) {
  const batchStart = process.hrtime.bigint();
  const results = await Promise.all(
    pages.map(async (page, i) => {
      const { kind, target } = targetFor(i);
      const result = await navigatePage(page, target);
      return { ...result, kind };
    }),
  );
  const batchMs = Number(process.hrtime.bigint() - batchStart) / 1e6;
  return { batchMs, results };
}

// Opens one page on each connection in `browsers`.
async function withPages(browsers, fn) {
  const pages = await Promise.all(browsers.map((b) => b.newPage()));
  try {
    return await fn(pages);
  } finally {
    await Promise.all(pages.map((page) => page.close()));
  }
}

function batchStats(batches, kind) {
  const of = (b) =>
    kind ? b.results.filter((r) => r.kind === kind) : b.results;
  return {
    batch: stats(batches.map((b) => b.batchMs)),
    request: stats(batches.flatMap((b) => of(b).map((r) => r.durationMs))),
  };
}

// All `concurrency` pages hit the SAME target at once: a read stampede.
// cold = cache cleared first (every page races to populate/consult the
// same miss), warm = cache already populated (every page is a hit).
async function runParallelReadsScenario(browser, conns, scenario) {
  const target = baseURL + scenario.path;
  console.log(
    `\n=== scenario: parallel-reads (${target}, concurrency=${concurrency}) ===`,
  );

  const cold = [];
  for (let i = 0; i < runs; i++) {
    await clearCache(browser);
    cold.push(
      await withPages(conns, (pages) =>
        runBatch(pages, () => ({ kind: "read", target })),
      ),
    );
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  await withPages([browser], ([page]) => navigatePage(page, target));

  const warm = [];
  for (let i = 0; i < runs; i++) {
    warm.push(
      await withPages(conns, (pages) =>
        runBatch(pages, () => ({ kind: "read", target })),
      ),
    );
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  const coldStats = batchStats(cold);
  const warmStats = batchStats(warm);
  console.log("cold batch (after clear), ms:", coldStats.batch);
  console.log("warm batch (cache populated), ms:", warmStats.batch);
  console.log(
    "batch speedup (cold avg / warm avg):",
    (coldStats.batch.avg / warmStats.batch.avg).toFixed(2) + "x",
  );
  console.log("cold per-request duration, ms:", coldStats.request);
  console.log("warm per-request duration, ms:", warmStats.request);

  return { target, concurrency, cold, warm };
}

// All `concurrency` pages hit DISTINCT, never-before-seen targets at
// once: a write stampede. Every request is a miss that stores its own
// entry, so there's no cold/warm split — every batch is "cold" by
// construction, and no two pages contend on the same key.
async function runParallelWritesScenario(browser, conns, scenario) {
  const target = baseURL + scenario.path;
  console.log(
    `\n=== scenario: parallel-writes (${target}, concurrency=${concurrency}) ===`,
  );

  const batches = [];
  for (let i = 0; i < runs; i++) {
    batches.push(
      await withPages(conns, (pages) =>
        runBatch(pages, () => ({ kind: "write", target: writeTarget(target) })),
      ),
    );
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  const batchStatsResult = batchStats(batches);
  console.log("write batch, ms:", batchStatsResult.batch);
  console.log("per-request duration, ms:", batchStatsResult.request);

  return { target, concurrency, batches };
}

// Half of `concurrency` pages read the shared, already-cached target;
// the other half each write their own distinct, never-before-seen
// target. Both halves fire together in the same Promise.all, so reads
// and writes genuinely interleave rather than running in separate phases.
async function runParallelMixedScenario(browser, conns, scenario) {
  const target = baseURL + scenario.path;
  console.log(
    `\n=== scenario: parallel-mixed (${target}, concurrency=${concurrency}) ===`,
  );

  await withPages([browser], ([page]) => navigatePage(page, target));

  const batches = [];
  for (let i = 0; i < runs; i++) {
    batches.push(
      await withPages(conns, (pages) =>
        runBatch(pages, (i) =>
          i % 2 === 0
            ? { kind: "read", target }
            : { kind: "write", target: writeTarget(target) },
        ),
      ),
    );
    process.stderr.write(".");
  }
  process.stderr.write("\n");

  const overall = batchStats(batches);
  const reads = batchStats(batches, "read");
  const writes = batchStats(batches, "write");
  console.log("mixed batch, ms:", overall.batch);
  console.log("read per-request duration, ms:", reads.request);
  console.log("write per-request duration, ms:", writes.request);

  return { target, concurrency, batches };
}

(async () => {
  const browser = await connectBrowser();
  await needsCache(browser);

  console.log(`runs per scenario: ${runs}`);

  const results = {};
  for (const scenario of scenarios) {
    results[scenario.name] = await runScenario(browser, scenario);
  }

  // One extra CDP connection (= one lightpanda worker thread) per
  // concurrent page; see withPages.
  const conns = await Promise.all(
    Array.from({ length: concurrency }, () => connectBrowser()),
  );

  results["parallel-reads"] = {};
  results["parallel-writes"] = {};
  results["parallel-mixed"] = {};
  for (const scenario of scenarios) {
    results["parallel-reads"][scenario.name] = await runParallelReadsScenario(
      browser,
      conns,
      scenario,
    );
    results["parallel-writes"][scenario.name] =
      await runParallelWritesScenario(browser, conns, scenario);
    results["parallel-mixed"][scenario.name] = await runParallelMixedScenario(
      browser,
      conns,
      scenario,
    );
  }

  await Promise.all(conns.map((c) => c.disconnect()));
  await browser.disconnect();

  writeFileSync(
    "http-cache/results.json",
    JSON.stringify({ runs, concurrency, results }, null, 2),
  );
})();
