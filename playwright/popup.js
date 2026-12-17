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

// Windows a page opens (window.open, a target=_blank link) are pages of their
// own: Playwright's 'popup' event, page.opener(), and closing either way.
import assert from 'assert';
import { chromium } from 'playwright-core';

const browserAddress = process.env.BROWSER_ADDRESS ?? 'ws://127.0.0.1:9222';
const baseURL = process.env.BASE_URL ?? 'http://127.0.0.1:1234';

const browser = await chromium.connectOverCDP(browserAddress);
const context = await browser.newContext({ baseURL });
const page = await context.newPage();
await page.goto('/popup/index.html');

// A sign-in window: filled in, it reports to its opener and closes itself.
const [signin] = await Promise.all([page.waitForEvent('popup'), page.click('#signin')]);
await signin.waitForLoadState();
assert.equal(await signin.title(), 'Sign in');
assert.equal(await signin.opener(), page);
await signin.fill('#user', 'panda');
await Promise.all([signin.waitForEvent('close'), signin.click('button[type=submit]')]);
await page.waitForFunction(() => document.getElementById('status').textContent !== 'signed out');
assert.equal(await page.textContent('#status'), 'signed in as panda');
assert.equal(await page.evaluate(() => window.signin.closed), true);
assert.deepEqual(context.pages(), [page]);
console.log('sign-in popup: ok');

// A target=_blank link is noopener: still a popup of the page, without
// window.opener.
const [help] = await Promise.all([page.waitForEvent('popup'), page.click('#help')]);
await help.waitForLoadState();
assert.equal(await help.title(), 'Help');
assert.equal(await help.evaluate(() => window.opener), null);
console.log('noopener popup: ok');

// Closed by the client, a popup reads as closed to its opener.
const [again] = await Promise.all([page.waitForEvent('popup'), page.click('#signin')]);
await again.waitForLoadState();
await again.close();
assert.equal(await page.evaluate(() => window.signin.closed), true);
assert.equal(context.pages().length, 2);
assert.equal(await page.textContent('#status'), 'signed in as panda');
console.log('client-closed popup: ok');

await context.close();
await browser.close();
