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

// Pointer capture through Puppeteer's mouse and touchscreen. Every expectation
// was recorded from Chrome; run it against Chrome with
// BROWSER_ADDRESS=http://127.0.0.1:9222 to re-check them.
import assert from 'assert';
import { connectBrowser } from './helpers.js'

const baseURL = process.env.BASE_URL ?? 'http://127.0.0.1:1234';

const browser = await connectBrowser();
const context = await browser.createBrowserContext();
const page = await context.newPage();
await page.goto(baseURL + '/pointer_capture.html', {waitUntil: 'load'});

const center = id => page.evaluate(id => {
    const r = document.getElementById(id).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}, id);
const thumb = await center('thumb');
const outside = await center('outside');
const takeLog = () => page.evaluate(() => window.log.splice(0));

// The drag leaves the thumb and is released outside it: the moves, the
// release and the click stay on the thumb.
await page.mouse.move(thumb.x, thumb.y);
await takeLog();
await page.mouse.down();
await page.mouse.move(outside.x, outside.y);
await page.mouse.move(outside.x + 10, outside.y + 10);
await page.mouse.up();
assert.deepStrictEqual(await takeLog(), [
    'pointerdown@thumb', 'has=true', 'mousedown@thumb',
    'gotpointercapture@thumb', 'pointermove@thumb', 'mousemove@thumb',
    'pointermove@thumb', 'mousemove@thumb',
    'pointerup@thumb', 'mouseup@thumb', 'lostpointercapture@thumb', 'click@thumb',
]);

// With the capture released, the pointer is back to the element under it.
await page.mouse.move(outside.x, outside.y);
assert.deepStrictEqual(await takeLog(), ['pointermove@outside', 'mousemove@outside']);

// A touch is captured by its pointerdown target without asking.
await page.touchscreen.tap(thumb.x, thumb.y);
assert.deepStrictEqual((await takeLog()).filter(e => !e.startsWith('mouse')), [
    'pointerdown@thumb', 'has=true', 'gotpointercapture@thumb',
    'pointerup@thumb', 'lostpointercapture@thumb', 'click@thumb',
]);

await page.close();
await context.close();
await browser.disconnect();
