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
'use strict'

// Pointer capture through Playwright's mouse. Runs unchanged against Chrome,
// where the expectations were recorded.
import assert from 'assert';
import { chromium } from 'playwright-core';

const browserAddress = process.env.BROWSER_ADDRESS ? process.env.BROWSER_ADDRESS : 'ws://127.0.0.1:9222';
const baseURL = process.env.BASE_URL ? process.env.BASE_URL : 'http://127.0.0.1:1234';

const browser = await chromium.connectOverCDP(browserAddress);
const context = await browser.newContext();
const page = await context.newPage();
await page.goto(baseURL + '/pointer_capture.html', { waitUntil: 'load' });

const takeLog = () => page.evaluate(() => window.log.splice(0));

// dragTo moves onto the thumb, presses, and releases on #outside: the capture
// keeps the whole drag on the thumb.
await page.hover('#thumb');
await takeLog();
await page.locator('#thumb').dragTo(page.locator('#outside'));
assert.deepStrictEqual(await takeLog(), [
    'pointermove@thumb', 'mousemove@thumb',
    'pointerdown@thumb', 'has=true', 'mousedown@thumb',
    'gotpointercapture@thumb', 'pointermove@thumb', 'mousemove@thumb',
    'pointerup@thumb', 'mouseup@thumb', 'lostpointercapture@thumb', 'click@thumb',
]);

// With the capture released, the pointer is back to the element under it.
const box = await page.locator('#outside').boundingBox();
await page.mouse.move(box.x + 10, box.y + 10);
assert.deepStrictEqual(await takeLog(), ['pointermove@outside', 'mousemove@outside']);

await context.close();
await browser.close();
