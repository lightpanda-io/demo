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

// lp:browsingContext.dump, the WebDriver BiDi version of CDP's LP.dump.
//
// It returns the page, or one node of it, as html, markdown, png or pdf
// (png and pdf come back base64). Selenium has no module for vendor
// commands, so the example sends it with the raw bidi.send().
import { Builder, Browser, Capabilities } from 'selenium-webdriver';
import { BrowsingContext } from 'selenium-webdriver/bidi/generated/browsing_context.js';

// WebDriver server url.
const serverURL = process.env.WEBDRIVER_URL ? process.env.WEBDRIVER_URL : 'http://127.0.0.1:9222';

// web page to load.
const url = process.env.URL ? process.env.URL : 'https://demo-browser.lightpanda.io/campfire-commerce/';

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

(async () => {
  const capabilities = new Capabilities();
  capabilities.setBrowserName(Browser.CHROME);
  capabilities.set('webSocketUrl', true);

  const driver = await new Builder()
    .usingServer(serverURL)
    .withCapabilities(capabilities)
    .build();

  const bidi = await driver.getBidi();
  try {
    await driver.get(url);
    await bidi.waitForConnection();

    const browsingContext = await BrowsingContext.create(driver);
    const { contexts } = await browsingContext.getTree({});
    const context = contexts[0].context;

    // bidi.send resolves with the whole reply, errors included.
    async function dump(params) {
      const reply = await bidi.send({ method: 'lp:browsingContext.dump', params: { context, ...params } });
      if (reply.type === 'error') {
        throw new Error(`${reply.error}: ${reply.message}`);
      }
      return reply.result;
    }

    // The whole page as markdown, without the header, nav and footer.
    const md = await dump({ format: 'markdown', strip: { shell: true } });
    assert(md.content.includes('Product Details'), 'markdown is missing the product details');
    console.log('markdown:', md.content.length, 'bytes');

    // One node as html. The node comes from locateNodes, as a
    // SharedReference: the same one script.callFunction takes.
    const { nodes } = await browsingContext.locateNodes({
      context,
      locator: { type: 'css', value: '.single-product h3' },
      maxNodeCount: 1,
    });
    const html = await dump({ format: 'html', node: { sharedId: nodes[0].sharedId } });
    assert(html.content.startsWith('<h3>Product Details'), `unexpected html: ${html.content}`);
    console.log('html:', html.content);

    // png and pdf come back base64.
    const png = await dump({ format: 'png' });
    assert(Buffer.from(png.content, 'base64').subarray(1, 4).toString() === 'PNG', 'png is not a png');
    const pdf = await dump({ format: 'pdf' });
    assert(Buffer.from(pdf.content, 'base64').subarray(0, 4).toString() === '%PDF', 'pdf is not a pdf');
    console.log('png:', png.content.length, 'base64 bytes, pdf:', pdf.content.length, 'base64 bytes');

    // maxBytes is for text formats only.
    let threw = false;
    try {
      await dump({ format: 'png', maxBytes: 10 });
    } catch (err) {
      threw = true;
      assert(err.message.startsWith('invalid argument'), `unexpected error: ${err.message}`);
    }
    assert(threw, 'png with maxBytes did not fail');
  } finally {
    await driver.quit();
    bidi.close();
  }
})();
