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

// Runs unchanged against Chrome.
import assert from 'assert';
import { chromium } from 'playwright-core';

const browserAddress = process.env.BROWSER_ADDRESS ? process.env.BROWSER_ADDRESS : 'ws://127.0.0.1:9222';
const baseURL = process.env.BASE_URL ? process.env.BASE_URL : 'http://127.0.0.1:1234';

const browser = await chromium.connectOverCDP(browserAddress);
const context = await browser.newContext();
const page = await context.newPage();
await page.goto(baseURL + '/ax_role_tokens.html', { waitUntil: 'load' });

const client = await context.newCDPSession(page);
const { nodes } = await client.send('Accessibility.getFullAXTree', {});

// Chrome 159 Accessibility.getFullAXTree. Role tokens match ASCII
// case-insensitively, unknown tokens are skipped, and the deprecated img
// resolves to image. Roles that take their name from content keep it.
const expected = {
  'Uppercase heading': 'heading',
  'Uppercase button': 'button',
  'Fallback button': 'button',
  'Fallback link': 'link',
  'Uppercase tab': 'tab',
  'Uppercase dialog': 'dialog',
  'Uppercase checkbox': 'checkbox',
  'Deprecated img': 'image',
};

const roles = {};
for (const node of nodes) {
  const name = node.name?.value;
  if (!name || node.role?.value === 'StaticText' || node.role?.value === 'InlineTextBox') continue;
  roles[name] = node.role?.value;
}
const actual = Object.fromEntries(Object.keys(expected).map(name => [name, roles[name]]));
assert.deepStrictEqual(actual, expected);

await context.close();
await browser.close();
