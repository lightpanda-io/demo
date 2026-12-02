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
//   script - /caching/simple.html, which loads simple.js
//   img    - /caching/simple-img.html, which loads simple.png
//
// Usage:
//   go runner/main.go -serve
//   RUNS=20 node http-cache/bench2.js
//
// Env:
//   BASE_URL        default http://127.0.0.1:1234
//   BROWSER_ADDRESS default ws://127.0.0.1:9222 (see helpers.js)
//   RUNS            navigations per scenario, default 20

import { writeFileSync } from "node:fs";
import { connectBrowser, needsCache } from "../puppeteer/helpers.js";

const baseURL = process.env.BASE_URL ?? "http://127.0.0.1:1234";
const runs = process.env.RUNS ? parseInt(process.env.RUNS) : 20;

const scenarios = [
  { name: "script", path: "/caching/simple.html" },
  { name: "img", path: "/caching/simple-img.html" },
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

async function navigateOnce(browser, target, { clearCache }) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const client = await page._client();

  await client.send("Network.enable");
  if (clearCache) {
    await client.send("Network.clearBrowserCache");
  }

  const start = process.hrtime.bigint();
  await page.goto(target, { waitUntil: "load", timeout: 4000 });
  const durationMs = Number(process.hrtime.bigint() - start) / 1e6;

  const entries = await page.evaluate(collectEntries);

  await page.close();
  await context.close();

  const nav = entries.find((e) => e.entryType === "navigation");

  return {
    durationMs,
    navPhases: navPhases(nav),
    entries, // raw PerformanceEntry data, kept for debugging timing anomalies
  };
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

  const phaseStats = (runsArr, phase) =>
    stats(runsArr.map((r) => r.navPhases?.[phase] ?? 0));
  const phases = ["dns", "connect", "ttfb", "download", "postLoad"];

  console.log(`cold (cache cleared each run), ms:`, coldStats);
  console.log(`warm (cache persists across runs), ms:`, warmStats);
  console.log(
    "speedup (cold avg / warm avg):",
    (coldStats.avg / warmStats.avg).toFixed(2) + "x",
  );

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

(async () => {
  const browser = await connectBrowser();
  await needsCache(browser);

  console.log(`runs per scenario: ${runs}`);

  const results = {};
  for (const scenario of scenarios) {
    results[scenario.name] = await runScenario(browser, scenario);
  }

  await browser.disconnect();

  writeFileSync(
    "http-cache/results-bench2.json",
    JSON.stringify({ runs, results }, null, 2),
  );
})();
