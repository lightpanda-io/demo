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
// (png and pdf come back base64). Puppeteer has no API for vendor commands,
// so the example sends it on the raw BiDi connection.

import { connectBrowser, assert } from './helpers.js'

const url = process.env.URL ?? 'http://127.0.0.1:1234/campfire-commerce/';
const browser = await connectBrowser();

// Sends a BiDi command and returns its result.
async function send(method, params) {
    const reply = await browser.connection.send(method, params);
    return reply.result;
}

try {
    const page = await browser.newPage();
    await page.goto(url);

    // The vendor command takes the browsing context id, like any
    // browsingContext command.
    const { contexts } = await send('browsingContext.getTree', {});
    const context = contexts[0].context;

    // The whole page as markdown.
    const md = await send('lp:browsingContext.dump', { context, format: 'markdown' });
    assert(md.format === 'markdown', `unexpected format: ${md.format}`);
    assert(md.content.includes('Product Details'), 'markdown is missing the product details');
    console.log('markdown:', md.content.length, 'bytes');

    // One node as html, scoped by a CSS selector, without the scripts.
    const html = await send('lp:browsingContext.dump', {
        context,
        format: 'html',
        selector: '.single-product h3',
        strip: { js: true },
    });
    assert(html.content.startsWith('<h3>Product Details'), `unexpected html: ${html.content}`);
    console.log('html:', html.content);

    // A text dump can be capped.
    const capped = await send('lp:browsingContext.dump', { context, format: 'html', maxBytes: 100 });
    assert(capped.content.length < 200, `the dump is not capped: ${capped.content.length} bytes`);

    // png and pdf come back base64.
    const png = await send('lp:browsingContext.dump', { context, format: 'png', strip: { shell: true } });
    assert(Buffer.from(png.content, 'base64').subarray(1, 4).toString() === 'PNG', 'png is not a png');
    const pdf = await send('lp:browsingContext.dump', { context, format: 'pdf' });
    assert(Buffer.from(pdf.content, 'base64').subarray(0, 4).toString() === '%PDF', 'pdf is not a pdf');
    console.log('png:', png.content.length, 'base64 bytes, pdf:', pdf.content.length, 'base64 bytes');

    // Errors come back as rejections, with the BiDi error code.
    let threw = false;
    try {
        await send('lp:browsingContext.dump', { context, format: 'html', selector: '#nope' });
    } catch (err) {
        threw = true;
        assert(err.message.includes('no such element'), `unexpected error: ${err.message}`);
    }
    assert(threw, 'an unknown selector did not reject');

    await page.close();
} finally {
    await browser.close();
}
