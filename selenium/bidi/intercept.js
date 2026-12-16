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

// network.beforeRequestSent over BiDi, then request interception:
// network.addIntercept, network.continueRequest and network.failRequest.
// Then response interception: network.provideResponse and
// network.continueResponse at responseStarted. Then HTTP authentication:
// network.authRequired and network.continueWithAuth.
//
// The events are read from bidi.on(), which hands over the raw event params.
// selenium's hand-written Network class (selenium-webdriver/bidi/network.js)
// isn't used: it only recognizes a beforeRequestSent event by its `initiator`
// field, which the spec made optional and Lightpanda doesn't send.
import assert from 'assert';
import http from 'http';
import { Builder, Browser, Capabilities } from 'selenium-webdriver';
import { BrowsingContext } from 'selenium-webdriver/bidi/generated/browsing_context.js';
import { Network } from 'selenium-webdriver/bidi/generated/network.js';
import { Script } from 'selenium-webdriver/bidi/generated/script.js';
import { Storage } from 'selenium-webdriver/bidi/generated/storage.js';

// WebDriver server url.
const serverURL = process.env.WEBDRIVER_URL ? process.env.WEBDRIVER_URL : 'http://127.0.0.1:9222';

const baseURL = process.env.BASE_URL ? process.env.BASE_URL : 'http://127.0.0.1:1234';
const url = baseURL + '/campfire-commerce/';

// Lightpanda answers to any browserName; a real driver does not, so let the
// caller name it: BROWSER=firefox runs this against geckodriver.
const browserName = process.env.BROWSER ? process.env.BROWSER : Browser.CHROME;

const capabilities = new Capabilities();
capabilities.setBrowserName(browserName);
capabilities.set('webSocketUrl', true);

const driver = await new Builder()
  .usingServer(serverURL)
  .withCapabilities(capabilities)
  .build();

try {
  const bidi = await driver.getBidi();
  await bidi.waitForConnection();

  const browsingContext = await BrowsingContext.create(driver);
  const network = await Network.create(driver);
  const script = await Script.create(driver);
  const storage = await Storage.create(driver);

  // A cookie set before the page loads goes out with every request to
  // the same host.
  const host = new URL(url).hostname;
  await storage.setCookie({
    cookie: { name: 'lp', value: { type: 'string', value: 'panda' }, domain: host },
  });

  const events = [];
  bidi.on('network.beforeRequestSent', params => events.push(params));
  await bidi.subscribe('network.beforeRequestSent');

  await driver.get(url);

  // The session's top-level browsing context, the page driver.get loaded.
  const { contexts } = await browsingContext.getTree({});
  const context = contexts[0].context;

  // Evaluates `expression` in the page until it's true.
  async function waitFor(expression, what) {
    const deadline = Date.now() + 5000;
    for (;;) {
      const res = await script.evaluate({ expression, target: { context }, awaitPromise: false });
      if (res.result.value === true) return;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  // The page loads its product details with an XHR and its reviews with a
  // fetch. Both can land after `load`, so wait for what they fill in.
  await waitFor("document.querySelectorAll('#product-reviews > div').length > 0 && document.querySelector('#product-price').textContent.length > 0", 'the product details');

  function find(path) {
    const event = events.find(e => e.request.url === url + path);
    assert.ok(event, `no beforeRequestSent for ${url + path}, got: ${events.map(e => e.request.url).join(', ')}`);
    return event;
  }

  function header(event, name) {
    const h = event.request.headers.find(h => h.name.toLowerCase() === name);
    return h ? h.value.value : undefined;
  }

  // Fields every event has.
  for (const e of events) {
    const what = e.request.url;
    assert.strictEqual(e.context, context, `${what}: wrong context`);
    assert.strictEqual(e.isBlocked, false, `${what}: is blocked`);
    assert.strictEqual(e.redirectCount, 0, `${what}: wrong redirect count`);
    assert.strictEqual(typeof e.timestamp, 'number', `${what}: no timestamp`);
    assert.strictEqual(typeof e.request.request, 'string', `${what}: no request id`);
    assert.strictEqual(typeof e.request.timings, 'object', `${what}: no timings`);
  }

  // The page itself: the only event tied to a navigation.
  const doc = find('');
  assert.strictEqual(doc.request.method, 'GET');
  assert.strictEqual(typeof doc.navigation, 'string', 'the document request has no navigation');
  assert.strictEqual(doc.request.destination, 'document');
  assert.strictEqual(doc.request.bodySize, null, 'a GET has no body');

  // The script and the two JSON files it loads.
  const js = find('script.js');
  assert.strictEqual(js.navigation, null, 'script.js: has a navigation');
  assert.strictEqual(js.request.destination, 'script');

  for (const path of ['json/product.json', 'json/reviews.json']) {
    const e = find(path);
    assert.strictEqual(e.navigation, null, `${path}: has a navigation`);
    assert.strictEqual(e.request.method, 'GET', `${path}: wrong method`);
  }

  // The cookie is listed and sent in the Cookie header.
  for (const e of [doc, js, find('json/product.json')]) {
    const what = e.request.url;
    const cookie = e.request.cookies.find(c => c.name === 'lp');
    assert.ok(cookie, `${what}: cookie not listed`);
    assert.deepStrictEqual(cookie.value, { type: 'string', value: 'panda' }, `${what}: wrong cookie value`);
    assert.ok((header(e, 'cookie') ?? '').includes('lp=panda'), `${what}: no Cookie header`);
  }

  // Each request has its own id.
  const ids = new Set(events.map(e => e.request.request));
  assert.strictEqual(ids.size, events.length, 'two requests share an id');

  console.log('beforeRequestSent events:', events.length);

  // Request interception. An intercept on the two JSON files blocks them at
  // beforeRequestSent: the product details are continued with an extra
  // header, the reviews are failed.
  const { intercept } = await network.addIntercept({
    phases: ['beforeRequestSent'],
    urlPatterns: [
      { type: 'pattern', pathname: '/campfire-commerce/json/product.json' },
      { type: 'string', pattern: url + 'json/reviews.json' },
    ],
  });

  const blocked = [];
  const fetchErrors = [];
  bidi.on('network.fetchError', params => fetchErrors.push(params));
  await bidi.subscribe('network.fetchError');
  bidi.on('network.beforeRequestSent', async params => {
    if (!params.isBlocked) return;
    blocked.push(params);
    const request = params.request.request;
    if (params.request.url === url + 'json/reviews.json') {
      await network.failRequest({ request });
    } else {
      const headers = [...params.request.headers, { name: 'x-lightpanda', value: { type: 'string', value: 'intercepted' } }];
      await network.continueRequest({ request, headers });
    }
  });

  await driver.get(url);

  // The continued XHR fills in the price, the failed fetch reports
  // net::ERR_FAILED.
  await waitFor("document.querySelector('#product-price').textContent.length > 0", 'the product price');
  const deadline = Date.now() + 5000;
  while (!fetchErrors.some(e => e.request.url === url + 'json/reviews.json')) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the reviews fetchError');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const reviewsError = fetchErrors.find(e => e.request.url === url + 'json/reviews.json');
  assert.strictEqual(reviewsError.errorText, 'net::ERR_FAILED');
  assert.strictEqual(reviewsError.isBlocked, false);

  const reviews = await script.evaluate({
    expression: "document.querySelectorAll('#product-reviews > div').length",
    target: { context },
    awaitPromise: false,
  });
  assert.strictEqual(reviews.result.value, 0, 'the failed reviews were rendered');

  // Only the two JSON files were blocked, by our intercept.
  assert.deepStrictEqual(blocked.map(e => e.request.url).sort(), [url + 'json/product.json', url + 'json/reviews.json']);
  for (const e of blocked) {
    assert.deepStrictEqual(e.intercepts, [intercept], `${e.request.url}: wrong intercepts`);
  }

  await network.removeIntercept({ intercept });
  console.log('blocked requests:', blocked.length);

  // Response interception. An intercept blocks the responses of the two
  // JSON files at responseStarted, once the server answered:
  // - provideResponse gives the product details a new body, with a new
  //   price. What isn't given, the status and the headers, stays the
  //   server's.
  // - continueResponse adds a header to the reviews. headers replace all
  //   the server's headers, so they're sent back too.
  const product = await (await fetch(url + 'json/product.json')).json();
  product.price = 9.99;

  const { intercept: responseIntercept } = await network.addIntercept({
    phases: ['responseStarted'],
    urlPatterns: [
      { type: 'string', pattern: url + 'json/product.json' },
      { type: 'string', pattern: url + 'json/reviews.json' },
    ],
  });

  const blockedResponses = [];
  const completed = [];
  bidi.on('network.responseCompleted', params => completed.push(params));
  await bidi.subscribe('network.responseCompleted');
  bidi.on('network.responseStarted', async params => {
    if (!params.isBlocked) return;
    blockedResponses.push(params);
    const request = params.request.request;
    if (params.request.url === url + 'json/product.json') {
      await network.provideResponse({ request, body: { type: 'string', value: JSON.stringify(product) } });
    } else {
      const headers = [...params.response.headers, { name: 'x-lightpanda', value: { type: 'string', value: 'changed' } }];
      await network.continueResponse({ request, headers });
    }
  });
  await bidi.subscribe('network.responseStarted');

  await driver.get(url);

  // The page shows the new price, and the reviews as the server sent them.
  await waitFor("document.querySelector('#product-price').textContent === '$9.99'", 'the new price');
  await waitFor("document.querySelectorAll('#product-reviews > div').length > 0", 'the reviews');

  assert.deepStrictEqual(blockedResponses.map(e => e.request.url).sort(), [url + 'json/product.json', url + 'json/reviews.json']);
  for (const e of blockedResponses) {
    assert.deepStrictEqual(e.intercepts, [responseIntercept], `${e.request.url}: wrong intercepts`);
    assert.strictEqual(e.response.status, 200, `${e.request.url}: wrong status`);
  }

  // responseCompleted reports the changed responses.
  const reviewsDone = completed.findLast(e => e.request.url === url + 'json/reviews.json');
  assert.ok(reviewsDone, 'no responseCompleted for the reviews');
  const added = reviewsDone.response.headers.find(h => h.name.toLowerCase() === 'x-lightpanda');
  assert.strictEqual(added?.value.value, 'changed', 'the reviews lack the added header');
  const productDone = completed.findLast(e => e.request.url === url + 'json/product.json');
  assert.ok(productDone, 'no responseCompleted for the product details');
  assert.strictEqual(productDone.response.status, 200);

  await network.removeIntercept({ intercept: responseIntercept });
  console.log('blocked responses:', blockedResponses.length);

  // HTTP authentication. An intercept blocks the request at authRequired
  // when the server asks for credentials. The first answer has the wrong
  // password: the server refuses it, and the request is blocked again. The
  // second answer has the right one.
  //
  // The demo server has no page behind HTTP auth: start one.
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
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<p id="welcome">Welcome, panda</p>');
    } else {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="demo"', 'content-type': 'text/plain' });
      res.end('Unauthorized');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const authURL = `http://127.0.0.1:${server.address().port}/`;

  try {
    const { intercept: authIntercept } = await network.addIntercept({
      phases: ['authRequired'],
      urlPatterns: [{ type: 'string', pattern: authURL }],
    });

    const challenges = [];
    bidi.on('network.authRequired', async params => {
      if (!params.isBlocked) return;
      challenges.push(params);
      const tries = [{ username, password: 'wrong' }, { username, password }];
      const credentials = tries[challenges.length - 1];
      if (credentials) {
        await network.continueWithAuth({
          request: params.request.request,
          action: 'provideCredentials',
          credentials: { type: 'password', ...credentials },
        });
      } else {
        await network.continueWithAuth({ request: params.request.request, action: 'cancel' });
      }
    });
    await bidi.subscribe('network.authRequired');

    await driver.get(authURL);
    await waitFor("document.querySelector('#welcome')?.textContent === 'Welcome, panda'", 'the welcome page');

    // Two challenges for the same request, both with the server's realm.
    assert.strictEqual(challenges.length, 2, 'the refused credentials were not challenged again');
    for (const e of challenges) {
      assert.strictEqual(e.request.request, challenges[0].request.request, 'the challenges are for two requests');
      assert.deepStrictEqual(e.intercepts, [authIntercept]);
      assert.strictEqual(e.response.status, 401);
      assert.deepStrictEqual(e.response.authChallenges, [{ scheme: 'Basic', realm: 'demo' }]);
    }

    await network.removeIntercept({ intercept: authIntercept });
    console.log('auth challenges:', challenges.length);
  } finally {
    server.close();
  }

  bidi.close();
} finally {
  await driver.quit();
}
