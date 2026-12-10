// Tests for "Share to Sketch VR": in the headset's Gallery, Share > Sketch VR opens the installed app
// with that photo as the sketch.
//
// How a share arrives: Android hands the photo to the app, the app hands it to the browser, and the
// browser sends it to the page as a form POST to share-target (manifest.webmanifest "share_target").
// GitHub Pages can't take a POST, so sw.js answers it: it saves the photo and redirects to ./?shared=1.
// These tests send the same POST from the page (like the browser does) and check what VR draws:
//   - a shared photo (a large, realistic one) becomes the sketch in VR,
//   - reopening the app later keeps the last shared photo, and a new share replaces it,
//   - a share without an image still opens the app in VR with the built-in sketch,
//   - a share while the app is already open (it opens a second copy of the page) gets VR from the
//     first copy, which steps aside.
//
// Same requirements as the other tests: npm install and Google Chrome.

import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const iwerSource = fs.readFileSync(path.join(root, "node_modules/iwer/build/iwer.min.js"), "utf8");

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".png": "image/png", ".jpg": "image/jpeg",
  ".webmanifest": "application/manifest+json", ".json": "application/json"
};

let server;
let origin;
let browser;

before(async () => {
  server = http.createServer((req, res) => {
    // Like GitHub Pages: a POST is refused. Only the service worker can take a share.
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end("not allowed");
      return;
    }
    const urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = path.join(root, urlPath === "/" ? "index.html" : urlPath);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL ?? "chrome",
    executablePath: process.env.CHROME_PATH || undefined,
    headless: true
  });
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
});

let context;
let page;

beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  // On every page load: emulated Quest 3, "installed app" display mode, XR session log, scene hook.
  await context.addInitScript(iwerSource);
  await context.addInitScript(() => {
    const device = new IWER.XRDevice(IWER.metaQuest3);
    device.installRuntime({ forceInstall: true });
    window.__iwer = device;

    const realMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => (/display-mode:\s*standalone/.test(query)
      ? {
          matches: true, media: query, onchange: null,
          addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
          dispatchEvent() { return false; }
        }
      : realMatchMedia(query));

    // Like the headset, only one page can be in VR at a time: a page that asks while another page
    // holds VR is refused. (localStorage is shared by all pages of the site in this browser.)
    window.__xrSessions = [];
    const pageId = Math.random().toString(36).slice(2);
    const releaseVR = () => {
      if (localStorage.getItem("__vrHolder") === pageId) localStorage.removeItem("__vrHolder");
    };
    window.addEventListener("pagehide", releaseVR);
    const realRequestSession = navigator.xr.requestSession.bind(navigator.xr);
    navigator.xr.requestSession = async (...args) => {
      const holder = localStorage.getItem("__vrHolder");
      if (holder && holder !== pageId) throw new DOMException("Another page is in VR", "NotAllowedError");
      const session = await realRequestSession(...args);
      localStorage.setItem("__vrHolder", pageId);
      session.addEventListener("end", releaseVR);
      window.__xrSessions.push(session);
      return session;
    };

    window.__THREE_DEVTOOLS__ = new EventTarget();
    window.__THREE_DEVTOOLS__.addEventListener("observe", (event) => {
      const renderer = event.detail;
      if (typeof renderer?.render !== "function") return;
      const render = renderer.render.bind(renderer);
      renderer.render = (scene, camera) => { window.__scene = scene; return render(scene, camera); };
    });
  });
});

afterEach(async () => {
  await context?.close();
});

// Open the installed app and wait until its service worker controls the page, as it does on the
// headset after the first launch.
async function openApp() {
  page = await context.newPage();
  await page.goto(`${origin}/`, { waitUntil: "load" });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10000 });
  await waitForVRSketch();
}

// Send a share to the app the way the browser does: a multipart form POST to share-target.
// kind: "photo" = a 4000 x 3000 JPEG of one colour (a realistic phone photo size), "text" = no image.
async function share(kind, color = "#d01010", from = page) {
  await Promise.all([
    from.waitForURL(/\?shared=1$/, { timeout: 10000 }),
    from.evaluate(async ({ kind, color }) => {
      let file;
      if (kind === "photo") {
        const canvas = document.createElement("canvas");
        canvas.width = 4000;
        canvas.height = 3000;
        const context = canvas.getContext("2d");
        context.fillStyle = color;
        context.fillRect(0, 0, canvas.width, canvas.height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
        file = new File([blob], "shared-photo.jpg", { type: "image/jpeg" });
      } else {
        file = new File(["not an image"], "note.txt", { type: "text/plain" });
      }
      const form = document.createElement("form");
      form.method = "POST";
      form.enctype = "multipart/form-data";
      form.action = "share-target";
      const input = document.createElement("input");
      input.type = "file";
      input.name = "sketch";
      const files = new DataTransfer();
      files.items.add(file);
      input.files = files.files;
      form.append(input);
      document.body.append(form);
      form.submit();
    }, { kind, color })
  ]);
  await waitForVRSketch(from);
}

// Wait until the app is in VR and drawing a sketch; return what it draws.
async function waitForVRSketch(on = page) {
  await on.waitForFunction(
    () => document.body.classList.contains("xr-active") && window.__xrSessions.length > 0 &&
      window.__scene?.getObjectByName("sketch")?.material.map?.image,
    null,
    { timeout: 10000 }
  );
  return on.evaluate(() => {
    const img = document.querySelector(".sketch-overlay");
    const source = window.__scene.getObjectByName("sketch").material.map.image;
    // Colour in the middle of what the GPU texture was made from.
    const probe = document.createElement("canvas");
    probe.width = probe.height = 1;
    const width = source.naturalWidth ?? source.width;
    const height = source.naturalHeight ?? source.height;
    probe.getContext("2d").drawImage(source, width / 2, height / 2, 1, 1, 0, 0, 1, 1);
    const [r, g, b] = probe.getContext("2d").getImageData(0, 0, 1, 1).data;
    return { src: img.getAttribute("src"), photoWidth: img.naturalWidth, photoHeight: img.naturalHeight, width, height, r, g, b };
  });
}

test("share: a shared photo becomes the sketch in VR", async () => {
  await openApp();
  assert.equal((await waitForVRSketch()).src, "sketches/persian-embroidery.jpg", "before sharing: built-in sketch");

  await share("photo", "#d01010");
  const shown = await waitForVRSketch();
  assert.match(shown.src, /^blob:/, "the sketch is not the shared photo");
  assert.deepEqual([shown.photoWidth, shown.photoHeight], [4000, 3000]);
  // A large photo is scaled to 2048 px for the headset, keeping its shape.
  assert.deepEqual([shown.width, shown.height], [2048, 1536]);
  assert.ok(shown.r > 180 && shown.g < 60 && shown.b < 60, `VR draws the wrong colour: ${JSON.stringify(shown)}`);
});

test("share: reopening the app keeps the last shared photo, and a new share replaces it", async () => {
  await openApp();
  await share("photo", "#d01010");

  // Close and open the app again (normal launch, no share).
  await page.goto(`${origin}/`, { waitUntil: "load" });
  let shown = await waitForVRSketch();
  assert.match(shown.src, /^blob:/);
  assert.ok(shown.r > 180 && shown.b < 60, `after reopening: ${JSON.stringify(shown)}`);

  await share("photo", "#1030d0");
  shown = await waitForVRSketch();
  assert.ok(shown.b > 180 && shown.r < 60, `after a second share: ${JSON.stringify(shown)}`);
});

test("share: a share without an image still opens the app in VR with the built-in sketch", async () => {
  await openApp();
  await share("text");
  const shown = await waitForVRSketch();
  assert.equal(shown.src, "sketches/persian-embroidery.jpg");
});

test("share: sharing while the app is open moves VR to the new photo", async () => {
  await openApp();
  const firstCopy = page;

  // The share opens a second copy of the app page (as on the headset), while the first copy is in VR.
  const secondCopy = await context.newPage();
  await secondCopy.goto(`${origin}/privacy.html`, { waitUntil: "load" });
  await share("photo", "#1030d0", secondCopy);

  const shown = await waitForVRSketch(secondCopy);
  assert.ok(shown.b > 180 && shown.r < 60, `the new copy doesn't draw the shared photo: ${JSON.stringify(shown)}`);
  // The first copy left VR and stays out (no fight over VR).
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.equal(await firstCopy.evaluate(() => document.body.classList.contains("xr-active")), false,
    "the first copy is back in VR");
  assert.equal(await secondCopy.evaluate(() => document.body.classList.contains("xr-active")), true,
    "the new copy lost VR");
});
