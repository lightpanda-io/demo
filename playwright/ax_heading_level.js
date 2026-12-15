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
await page.goto(baseURL + '/ax_heading_level.html', { waitUntil: 'load' });

const client = await context.newCDPSession(page);
const { nodes } = await client.send('Accessibility.getFullAXTree', {});

// Chrome 159 Accessibility.getFullAXTree. aria-level 1-9 wins on the heading
// role; unparseable or non-positive values read as 1; anything else falls back
// to the tag, then to 2. Non-heading roles get no level.
const expected = {
  'Plain h3': 3,
  'Overridden h3': 5,
  'Role heading level': 4,
  'Role heading implicit': 2,
  'Out of range h2': 2,
  'Out of range role': 2,
  'Zero level': 1,
  'Garbage level': 1,
  'Loose level': 3,
  'Empty level': 5,
  'Button h1': undefined,
};

const levels = {};
for (const node of nodes) {
  const name = node.name?.value;
  if (!name || node.role?.value === 'StaticText' || node.role?.value === 'InlineTextBox') continue;
  levels[name] = node.properties?.find(p => p.name === 'level')?.value?.value;
}
const actual = Object.fromEntries(Object.keys(expected).map(name => [name, levels[name]]));
assert.deepStrictEqual(actual, expected);

await context.close();
await browser.close();
