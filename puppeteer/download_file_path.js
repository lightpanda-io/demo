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

// Downloads a file and logs where the browser saved it, read from the
// `filePath` of the completed Browser.downloadProgress event.
//
// With `behavior: 'allowAndName'`, the file is saved under its guid instead of
// its suggested name, so `filePath` is the simplest way to find it.

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { connectBrowser } from './helpers.js'

const baseURL = process.env.URL ? process.env.URL : 'http://127.0.0.1:1234';
const downloadURL = baseURL + '/download/image';

// The browser writes the file, so give it an absolute path.
const downloadPath = fs.mkdtempSync(path.join(os.tmpdir(), 'lpd-download-'));

const browser = await connectBrowser();
const context = await browser.createBrowserContext();
const page = await context.newPage();
const client = await page._client();

try {
  // Listen before navigating so the event can't be missed.
  const completed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for the download')), 5000);
    client.on('Browser.downloadProgress', e => {
      if (e.state === 'completed') {
        clearTimeout(timer);
        resolve(e);
      }
    });
  });

  await client.send('Browser.setDownloadBehavior', {
    behavior: 'allowAndName',
    browserContextId: context.id,
    downloadPath,
    eventsEnabled: true,
  });

  // The response is an attachment, so it's saved instead of rendered.
  await client.send('Page.navigate', { url: downloadURL });

  const progress = await completed;
  console.log(`download ${progress.guid} saved to ${progress.filePath}`);

  assert.equal(progress.filePath, path.join(downloadPath, progress.guid));
  assert.ok(fs.statSync(progress.filePath).size > 0, 'downloaded file is empty');
} finally {
  await page.close();
  await context.close().catch(() => {});
  await browser.disconnect();
  fs.rmSync(downloadPath, { recursive: true, force: true });
}
