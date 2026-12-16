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

import assert from 'assert';
import http from 'http';
import { connectBrowser, waitFor } from './helpers.js'

// page.on('request') over BiDi. Puppeteer subscribes to the whole `network`
// module when it connects, and turns each network.beforeRequestSent into an
// HTTPRequest.
//
// request.resourceType() isn't used: over BiDi puppeteer only answers it
// when a CDP connection is available too.
//
// Then request interception: page.setRequestInterception(true) adds a
// network intercept, request.continue() sends network.continueRequest and
// request.abort() network.failRequest, request.respond()
// network.provideResponse. page.authenticate() answers HTTP auth challenges
// with network.continueWithAuth.

const baseURL = process.env.BASE_URL ?? 'http://127.0.0.1:1234';
const url = baseURL + '/campfire-commerce/';

const browser = await connectBrowser();

const context = await browser.createBrowserContext();
const page = await context.newPage();

const requests = [];
page.on('request', request => requests.push(request));

await page.goto(url, {waitUntil: 'load'});

// The page loads its product details with an XHR and its reviews with a
// fetch. Both can land after `load`.
await waitFor(page, () => document.querySelector('#product-price').textContent.length > 0, 'product price');
await waitFor(page, () => document.querySelectorAll('#product-reviews > div').length > 0, 'product reviews');

function find(path) {
  const request = requests.find(r => r.url() === url + path);
  assert.ok(request, `no request for ${url + path}, got: ${requests.map(r => r.url()).join(', ')}`);
  return request;
}

// The page itself: the only navigation request.
const doc = find('');
assert.strictEqual(doc.method(), 'GET');
assert.strictEqual(doc.isNavigationRequest(), true, 'the document request is not a navigation');
assert.strictEqual(doc.frame(), page.mainFrame(), 'the document request is not on the main frame');
assert.strictEqual(doc.hasPostData(), false);
assert.strictEqual(doc.redirectChain().length, 0);
assert.ok(Object.keys(doc.headers()).length > 0, 'the document request has no headers');

// The script and the two JSON files it loads.
for (const path of ['script.js', 'json/product.json', 'json/reviews.json']) {
  const request = find(path);
  assert.strictEqual(request.method(), 'GET', `${path}: wrong method`);
  assert.strictEqual(request.isNavigationRequest(), false, `${path}: is a navigation`);
  assert.strictEqual(request.frame(), page.mainFrame(), `${path}: not on the main frame`);
}

// Each request has its own id.
const ids = new Set(requests.map(r => r.id));
assert.strictEqual(ids.size, requests.length, 'two requests share an id');

await page.close();

// Request interception, on a new page. Every request is blocked until it's
// continued or aborted: the reviews are aborted, the rest goes on, the
// product details with an extra header.
{
  const page = await context.newPage();
  await page.setRequestInterception(true);

  const intercepted = [];
  const failed = [];
  page.on('request', request => {
    intercepted.push(request.url());
    if (request.url() === url + 'json/reviews.json') {
      request.abort();
    } else if (request.url() === url + 'json/product.json') {
      request.continue({headers: {...request.headers(), 'x-lightpanda': 'intercepted'}});
    } else {
      request.continue();
    }
  });
  page.on('requestfailed', request => failed.push(request));

  await page.goto(url, {waitUntil: 'load'});

  // The continued XHR fills in the price.
  await waitFor(page, () => document.querySelector('#product-price').textContent.length > 0, 'product price');

  // The aborted fetch fails with net::ERR_FAILED, and leaves no reviews.
  const deadline = Date.now() + 5000;
  while (!failed.some(r => r.url() === url + 'json/reviews.json')) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the aborted reviews');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const reviews = failed.find(r => r.url() === url + 'json/reviews.json');
  assert.strictEqual(reviews.failure()?.errorText, 'net::ERR_FAILED');
  assert.strictEqual(failed.length, 1, `unexpected failures: ${failed.map(r => r.url()).join(', ')}`);
  const count = await page.evaluate(() => document.querySelectorAll('#product-reviews > div').length);
  assert.strictEqual(count, 0, 'the aborted reviews were rendered');

  for (const path of ['', 'script.js', 'json/product.json', 'json/reviews.json']) {
    assert.ok(intercepted.includes(url + path), `${url + path} wasn't intercepted`);
  }

  await page.close();
}

// A mocked response: request.respond() sends network.provideResponse while
// the request is blocked at beforeRequestSent. The reviews never reach the
// server.
{
  const page = await context.newPage();
  await page.setRequestInterception(true);

  const mocked = ['Light and fast backpack', 'It survived the rain', 'Would buy it again'];
  page.on('request', request => {
    if (request.url() === url + 'json/reviews.json') {
      request.respond({status: 200, contentType: 'application/json', body: JSON.stringify(mocked)});
    } else {
      request.continue();
    }
  });

  await page.goto(url, {waitUntil: 'load'});
  await waitFor(page, () => document.querySelectorAll('#product-reviews > div').length > 0, 'product reviews');
  const titles = await page.evaluate(() => [...document.querySelectorAll('#product-reviews h4')].map(h => h.textContent));
  assert.deepStrictEqual(titles, mocked.map(review => review.split(' ').slice(0, 5).join(' ') + '...'));

  await page.close();
}

// HTTP authentication: page.authenticate() adds a network intercept in the
// authRequired phase, and answers the challenge with
// network.continueWithAuth. The first challenge gets the credentials, a
// second one (the credentials were refused) is cancelled: the page gets the
// 401.
//
// The demo server has no page behind HTTP auth: start one.
{
  const username = 'lightpanda';
  const password = 'secret';
  const expected = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
  const server = http.createServer((req, res) => {
    // Outside the auth: with --obey-robots, a 401 on robots.txt blocks the
    // whole host.
    if (req.url === '/robots.txt') {
      res.writeHead(404);
      res.end();
    } else if (req.headers.authorization === expected) {
      res.writeHead(200, {'content-type': 'text/html'});
      res.end('<p id="welcome">Welcome, panda</p>');
    } else {
      res.writeHead(401, {'www-authenticate': 'Basic realm="demo"', 'content-type': 'text/plain'});
      res.end('Unauthorized');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const authURL = `http://127.0.0.1:${server.address().port}/`;

  try {
    const page = await context.newPage();

    await page.authenticate({username, password: 'wrong'});
    let response = await page.goto(authURL, {waitUntil: 'load'});
    assert.strictEqual(response.status(), 401, 'wrong credentials were accepted');

    await page.authenticate({username, password});
    response = await page.goto(authURL, {waitUntil: 'load'});
    assert.strictEqual(response.status(), 200, 'the credentials were refused');
    const welcome = await page.evaluate(() => document.querySelector('#welcome')?.textContent);
    assert.strictEqual(welcome, 'Welcome, panda');

    await page.close();
  } finally {
    server.close();
  }
}

await context.close();
await browser.disconnect();
