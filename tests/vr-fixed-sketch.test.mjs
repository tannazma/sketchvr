// End-to-end tests for the headset (WebXR) behaviour of Sketch VR.
//
// They run the real index.html in Chrome with the IWER WebXR emulator (the same
// engine as the Immersive Web Emulator extension) and check that:
//   - pressing the trigger fixes the sketch in space,
//   - the fixed sketch does not move when the head turns or the user walks,
//   - the thumbstick slides a fixed sketch along the wall,
//   - the trigger on the fixed sketch does not drag it,
//   - the trigger on empty space does not unfix it,
//   - pressing A (right) or X (left) toggles it: pin, then release so it follows the view again.
//
// Requires: npm install, and Google Chrome installed (or set CHROME_CHANNEL="" and
// CHROME_PATH to a Chromium binary). Three.js is served from vendor/three/, so no
// internet access is needed.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const iwerSource = fs.readFileSync(path.join(root, "node_modules/iwer/build/iwer.min.js"), "utf8");
const sketchImage = path.join(root, "icons/icon-512.png");
const otherSketchImage = path.join(root, "icons/icon-192.png");

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/manifest+json", ".json": "application/json" };

let server;
let baseUrl;
let browser;

before(async () => {
  server = http.createServer((req, res) => {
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
  baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
  browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL ?? "chrome",
    executablePath: process.env.CHROME_PATH || undefined,
    headless: true,
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
  });
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
});

let page;
let headHeight = 0;
const pageErrors = [];

beforeEach(async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  page = await context.newPage();
  pageErrors.length = 0;
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(message.text());
    // WebGL reports a failed texture upload as a warning, e.g. "GL_INVALID_VALUE: glTexSubImage2D ...".
    if (message.type() === "warning" && /GL_INVALID/.test(message.text())) pageErrors.push(message.text());
  });

  // 1. Emulated Quest 3 runtime (overrides any native WebXR, as the extension does).
  await page.addInitScript(iwerSource);
  await page.addInitScript(() => {
    const device = new IWER.XRDevice(IWER.metaQuest3);
    device.installRuntime({ forceInstall: true });
    window.__iwer = device;
  });
  // 2. Let the test read the three.js scene: three dispatches "observe" with each
  //    renderer, so we wrap render() to remember the scene it draws. The app is unchanged.
  await page.addInitScript(() => {
    window.__THREE_DEVTOOLS__ = new EventTarget();
    window.__THREE_DEVTOOLS__.addEventListener("observe", (event) => {
      const renderer = event.detail;
      if (typeof renderer?.render !== "function") return;
      window.__renderer = renderer;
      const render = renderer.render.bind(renderer);
      renderer.render = (scene, camera) => {
        window.__scene = scene;
        return render(scene, camera);
      };
    });
  });

  await page.goto(baseUrl, { waitUntil: "load" });
});

// Upload a sketch, enter the headset session and wait for it to be running.
async function enterHeadset() {
  await page.setInputFiles("#imageUpload", sketchImage);
  await page.waitForFunction(() => !document.querySelector("#xrButton").hidden, null, { timeout: 15000 });
  await page.click("#xrButton");
  await page.waitForFunction(() => document.body.classList.contains("xr-active"), null, { timeout: 15000 });
  await page.waitForFunction(() => window.__scene, null, { timeout: 15000 });
  await frames(5);
  headHeight = await page.evaluate(() => window.__iwer.position.y);
  // Start with the controller pointing at open space (not at the menu), as a player would.
  await aimRightControllerAt({ x: 0, y: 1.0, z: -1.5 });
}

const frames = (count) => page.evaluate((n) => new Promise((resolve) => {
  let left = n;
  const tick = () => (--left <= 0 ? resolve() : requestAnimationFrame(tick));
  requestAnimationFrame(tick);
}), count);

const hint = () => page.textContent("#xrPlacementHint");

// World position of the sketch plane (the mesh textured with the uploaded <img>).
const sketchPosition = () => page.evaluate(() => {
  let found = null;
  window.__scene.updateMatrixWorld(true);
  window.__scene.traverse((object) => {
    if (found || !object.isMesh) return;
    const map = object.material?.map;
    if (object.name === "sketch" || (map?.image?.tagName === "IMG" && object.geometry.type === "PlaneGeometry")) found = object;
  });
  if (!found) return null;
  const e = found.matrixWorld.elements;
  return { x: e[12], y: e[13], z: e[14] };
});

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

// Press and release the right controller trigger.
async function pressTrigger(controller = "right") {
  await page.evaluate((name) => window.__iwer.controllers[name].updateButtonValue("trigger", 1), controller);
  await frames(3);
  await page.evaluate((name) => window.__iwer.controllers[name].updateButtonValue("trigger", 0), controller);
  await frames(5);
}

// Point the right controller at a scene position (ray goes -Z, so start 0.2 m in front).
// The emulator reports poses relative to the headset, which starts 1.6 m above the
// scene floor, so the height is added back here.
async function aimRightControllerAt(target) {
  await page.evaluate(([t, lift]) => {
    const c = window.__iwer.controllers.right;
    c.position.set(t.x, t.y + lift, t.z + 0.2);
    c.quaternion.set(0, 0, 0, 1);
  }, [target, headHeight]);
  await frames(3);
}

async function turnHead(degrees) {
  await page.evaluate((deg) => {
    const half = (deg * Math.PI / 180) / 2;
    window.__iwer.quaternion.set(0, Math.sin(half), 0, Math.cos(half));
  }, degrees);
  await frames(5);
}

async function walk(dx, dz) {
  await page.evaluate(([x, z]) => {
    const p = window.__iwer.position;
    p.set(p.x + x, p.y, p.z + z);
  }, [dx, dz]);
  await frames(5);
}

function assertNoErrors() {
  assert.deepEqual(pageErrors, [], "page reported errors");
}

test("trigger fixes the sketch in space", async () => {
  await enterHeadset();
  assert.match(await hint(), /Wall found|No wall found|Aim/);

  await pressTrigger();
  assert.match(await hint(), /^Pinned/, "hint should report the sketch is fixed");
  assertNoErrors();
});

test("fixed sketch stays in place when the head turns", async () => {
  await enterHeadset();
  await pressTrigger();
  const before = await sketchPosition();
  assert.ok(before, "sketch plane should exist");

  await turnHead(60);
  const after = await sketchPosition();
  assert.ok(distance(before, after) < 1e-4, `sketch moved by ${distance(before, after)} m when the head turned`);
  assert.match(await hint(), /^Pinned/);
  assertNoErrors();
});

test("fixed sketch stays in place when the user walks", async () => {
  await enterHeadset();
  await pressTrigger();
  const before = await sketchPosition();

  await walk(1.0, -0.8);
  const after = await sketchPosition();
  assert.ok(distance(before, after) < 1e-4, `sketch moved by ${distance(before, after)} m when the user walked`);
  assert.match(await hint(), /^Pinned/);
  assertNoErrors();
});

// Hold or release the grip (squeeze) button on the right controller.
const setGrip = (value) => page.evaluate((v) => window.__iwer.controllers.right.updateButtonValue("squeeze", v), value);

test("thumbstick slides a fixed sketch along the wall while grip is held", async () => {
  await enterHeadset();
  await pressTrigger();
  const before = await sketchPosition();

  await setGrip(1);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 1, 0));
  await frames(30);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 0, 0));
  await setGrip(0);
  await frames(5);
  const after = await sketchPosition();
  assert.ok(distance(before, after) > 0.01, "thumbstick with grip held should move the fixed sketch");
  assert.match(await hint(), /^Pinned/);
  assertNoErrors();
});

test("grip and thumbstick up/down moves a fixed sketch nearer and farther", async () => {
  await enterHeadset();
  await pressTrigger();
  const headBefore = await page.evaluate(() => { const p = window.__iwer.position; return { x: p.x, y: p.y, z: p.z }; });
  const before = await sketchPosition();
  const distToHead = (p, h) => Math.hypot(p.x - h.x, p.y - h.y, p.z - h.z);

  await setGrip(1);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 0, -1));
  await frames(30);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 0, 0));
  await frames(5);
  const nearer = await sketchPosition();
  const nearerBy = distToHead(before, headBefore) - distToHead(nearer, headBefore);
  assert.ok(Math.abs(nearerBy) > 0.02, `stick up/down with grip should change depth (changed ${nearerBy} m)`);
  assert.match(await hint(), /^Pinned/);
  await setGrip(0);
  assertNoErrors();
});

test("thumbstick without grip does not move a fixed sketch", async () => {
  await enterHeadset();
  await pressTrigger();
  const before = await sketchPosition();

  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 1, 0));
  await frames(30);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 0, 0));
  await frames(5);
  const after = await sketchPosition();
  assert.ok(distance(before, after) < 1e-4, `stick without grip moved the sketch by ${distance(before, after)} m`);
  assertNoErrors();
});

test("trigger on empty space does not unfix the sketch", async () => {
  await enterHeadset();
  await pressTrigger();
  await aimRightControllerAt({ x: 6, y: 1, z: 6 });
  await pressTrigger();
  assert.match(await hint(), /^Pinned/, "pressing away from the sketch must keep it fixed");
  assertNoErrors();
});

test("trigger on the fixed sketch does not drag it", async () => {
  await enterHeadset();
  await pressTrigger();
  const before = await sketchPosition();

  // Aim at the sketch, hold the trigger and sweep the controller sideways.
  await aimRightControllerAt(before);
  await page.evaluate(() => window.__iwer.controllers.right.updateButtonValue("trigger", 1));
  await frames(3);
  await page.evaluate(() => {
    const c = window.__iwer.controllers.right;
    c.position.x += 0.4;
  });
  await frames(10);
  await page.evaluate(() => window.__iwer.controllers.right.updateButtonValue("trigger", 0));
  await frames(5);

  const after = await sketchPosition();
  assert.ok(distance(before, after) < 1e-4, `fixed sketch moved by ${distance(before, after)} m from a trigger drag`);
  assert.match(await hint(), /^Pinned/);
  assertNoErrors();
});

// Press and release the A button on the right controller (no aiming needed).
async function pressA() {
  await page.evaluate(() => window.__iwer.controllers.right.updateButtonValue("a-button", 1));
  await frames(3);
  await page.evaluate(() => window.__iwer.controllers.right.updateButtonValue("a-button", 0));
  await frames(5);
}

// World position of the control panel (a 0.32 x 0.275 plane attached to the camera).
const panelWorld = () => page.evaluate(() => {
  let found = null;
  window.__scene.updateMatrixWorld(true);
  window.__scene.traverse((object) => {
    if (found || !object.isMesh) return;
    const p = object.geometry.parameters;
    if (p && Math.abs(p.width - 0.32) < 1e-6 && Math.abs(p.height - 0.275) < 1e-6) found = object;
  });
  const e = found.matrixWorld.elements;
  return { x: e[12], y: e[13], z: e[14] };
});

test("grip on the panel drags it to a new place", async () => {
  await enterHeadset();
  const before = await panelWorld();
  // Aim at the empty strip above the buttons, not at a button.
  await aimRightControllerAt({ x: before.x, y: before.y + 0.12, z: before.z });
  await setGrip(1);
  await frames(3); // let the grab register before moving
  // Move with .set(): the emulator only picks up position changes made that way.
  await page.evaluate(([x, y, z]) => { window.__iwer.controllers.right.position.set(x, y, z); }, [before.x - 0.15, before.y + 0.12 + headHeight, before.z + 0.2]);
  await frames(10);
  await setGrip(0);
  await frames(3);
  const after = await panelWorld();
  assert.ok(distance(before, after) > 0.05, `panel moved only ${distance(before, after)} m`);
  assertNoErrors();
});

test("thumbstick moves the floating panel when the sketch is not pinned", async () => {
  await enterHeadset();
  const before = await panelWorld();
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 1, 0));
  await frames(30);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 0, 0));
  await frames(3);
  const after = await panelWorld();
  assert.ok(distance(before, after) > 0.05, `panel moved only ${distance(before, after)} m`);
  assertNoErrors();
});

test("a panel moved in the room stays there when the head turns", async () => {
  await enterHeadset();
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 1, 0));
  await frames(30);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 0, 0));
  await frames(3);
  const before = await panelWorld();
  await turnHead(60);
  const after = await panelWorld();
  assert.ok(distance(before, after) < 1e-4, `floating panel moved ${distance(before, after)} m when the head turned`);
  assertNoErrors();
});

test("the sketch is placed where the controller points, not where the head looks", async () => {
  await enterHeadset();
  await turnHead(90);
  // Controller ray runs straight along x = 0; the head now looks sideways, away from it.
  await aimRightControllerAt({ x: 0, y: 0, z: -1 });
  await pressA();
  assert.match(await hint(), /^Pinned/, "A should pin the sketch");
  const pinned = await sketchPosition();
  assert.ok(Math.abs(pinned.x) < 0.05, `sketch landed ${pinned.x} m off the controller ray (expected x near 0)`);
  assertNoErrors();
});

// Is the control panel (the 0.32 x 0.275 plane) shown?
const panelShown = () => page.evaluate(() => {
  let found = null;
  window.__scene.traverse((object) => {
    if (found || !object.isMesh) return;
    const p = object.geometry.parameters;
    if (p && Math.abs(p.width - 0.32) < 1e-6 && Math.abs(p.height - 0.275) < 1e-6) found = object;
  });
  return found.visible;
});

async function pressB() {
  await page.evaluate(() => window.__iwer.controllers.right.updateButtonValue("b-button", 1));
  await frames(3);
  await page.evaluate(() => window.__iwer.controllers.right.updateButtonValue("b-button", 0));
  await frames(5);
}

test("the menu stays visible before and after pinning", async () => {
  await enterHeadset();
  assert.equal(await panelShown(), true, "menu should show before pinning");
  await pressTrigger();
  assert.match(await hint(), /^Pinned/);
  assert.equal(await panelShown(), true, "menu should stay visible after pinning");
  assertNoErrors();
});

test("B hides the menu and shows it again", async () => {
  await enterHeadset();
  await pressB();
  assert.equal(await panelShown(), false, "B should hide the menu");
  await pressB();
  assert.equal(await panelShown(), true, "B should show the menu again");
  assertNoErrors();
});

// World position of the MENU tab (a small plane attached to the camera).
const tabWorld = () => page.evaluate(() => {
  let found = null;
  window.__scene.updateMatrixWorld(true);
  window.__scene.traverse((object) => {
    if (found || !object.isMesh) return;
    const p = object.geometry.parameters;
    if (object.name === "menuTab") found = object;
  });
  const e = found.matrixWorld.elements;
  return { x: e[12], y: e[13], z: e[14] };
});

test("the MENU tab shows the hidden menu again, without pinning the sketch", async () => {
  await enterHeadset();
  await pressB();
  assert.equal(await panelShown(), false, "precondition: menu hidden");
  await aimRightControllerAt(await tabWorld());
  await pressTrigger();
  assert.equal(await panelShown(), true, "pulling the trigger on the MENU tab should show the menu");
  assert.doesNotMatch(await hint(), /^Pinned/, "the tab press must not pin the sketch");
  assertNoErrors();
});

// Is the HELP view of the menu (the guide) drawn?
const helpShown = () => namedDrawn("helpPanel");

// Are the CONTROLS of the menu drawn? (In the HELP view the controls mesh stays but isn't drawn.)
const controlsShown = () => page.evaluate(() => {
  let found = null;
  window.__scene.traverse((object) => {
    const p = object.geometry?.parameters;
    if (!found && object.isMesh && p && Math.abs(p.width - 0.32) < 1e-6 && Math.abs(p.height - 0.275) < 1e-6) found = object;
  });
  let drawn = found.material.visible;
  for (let object = found; object; object = object.parent) drawn = drawn && object.visible;
  return drawn;
});

test("the HELP tab shows the guide in the menu, and CONTROLS goes back, without pinning", async () => {
  await enterHeadset();
  assert.equal(await helpShown(), false, "precondition: the menu shows its controls");
  assert.equal(await controlsShown(), true, "precondition: the menu shows its controls");
  await aimRightControllerAt(await namedWorld("helpTab"));
  await pressTrigger();
  assert.equal(await helpShown(), true, "HELP should show the guide");
  assert.equal(await controlsShown(), false, "HELP should show the guide instead of the controls");
  assert.equal(await namedDrawn("sketchButton"), false, "CHOOSE SKETCH belongs to the CONTROLS view");
  assert.doesNotMatch(await hint(), /^Pinned/, "the HELP tab must not pin the sketch");
  await pressTrigger(); // HELP again: stays on the guide
  assert.equal(await helpShown(), true, "HELP again should keep showing the guide");
  await aimRightControllerAt(await namedWorld("controlsTab"));
  await pressTrigger();
  assert.equal(await helpShown(), false, "CONTROLS should hide the guide");
  assert.equal(await controlsShown(), true, "CONTROLS should show the controls again");
  assert.equal(await namedDrawn("sketchButton"), true, "CHOOSE SKETCH should be back");
  assert.doesNotMatch(await hint(), /^Pinned/, "the CONTROLS tab must not pin the sketch");
  assertNoErrors();
});

test("a trigger pull on the guide does not pin the sketch", async () => {
  await enterHeadset();
  await aimRightControllerAt(await namedWorld("helpTab"));
  await pressTrigger();
  await aimRightControllerAt(await namedWorld("helpPanel"));
  await pressTrigger();
  assert.doesNotMatch(await hint(), /^Pinned/, "pulling the trigger on the guide must not pin the sketch");
  assert.equal(await helpShown(), true, "the guide should stay open");
  assertNoErrors();
});

test("A button pins and releases the sketch, so it follows the view again", async () => {
  await enterHeadset();
  await pressTrigger();
  assert.match(await hint(), /^Pinned/, "precondition: the sketch must be fixed first");
  await pressA();
  assert.match(await hint(), /Wall found|No wall found|Aim/, "A should release the sketch");
  await pressA();
  assert.match(await hint(), /^Pinned/, "A again should pin it, with no aiming needed");
  await pressA();
  assert.match(await hint(), /Wall found|No wall found|Aim/, "A should release it again");

  // Released, the sketch follows the controller you aim with (not the head).
  const before = await sketchPosition();
  await page.evaluate(() => {
    const c = window.__iwer.controllers.right;
    c.position.set(c.position.x + 0.3, c.position.y, c.position.z);
  });
  await frames(5);
  const after = await sketchPosition();
  assert.ok(distance(before, after) > 0.05, "after releasing, the sketch should follow the aiming controller");
  assertNoErrors();
});

// World position of a named object (controlsTab, helpTab, hideTab, sketchButton, helpPanel, menuTab).
const namedWorld = (name) => page.evaluate((n) => {
  let found = null;
  window.__scene.updateMatrixWorld(true);
  window.__scene.traverse((object) => { if (object.name === n) found = object; });
  const e = found.matrixWorld.elements;
  return { x: e[12], y: e[13], z: e[14] };
}, name);

// Is a named object actually drawn (it and all its parents visible)?
const namedDrawn = (name) => page.evaluate((n) => {
  let found = null;
  window.__scene.traverse((object) => { if (object.name === n) found = object; });
  let drawn = true;
  for (let object = found; object; object = object.parent) drawn = drawn && object.visible;
  return drawn;
}, name);

test("the tab bar sits on top of the menu, CHOOSE SKETCH under it, and they move with the menu", async () => {
  await enterHeadset();
  const panelBefore = await panelWorld();
  for (const name of ["controlsTab", "helpTab", "hideTab"]) {
    const tab = await namedWorld(name);
    assert.ok(tab.y > panelBefore.y + 0.13, `${name} should sit on top of the menu`);
    assert.ok(Math.abs(tab.z - panelBefore.z) < 0.01, `${name} should be part of the menu, not in front of the face`);
  }
  const buttonBefore = await namedWorld("sketchButton");
  assert.ok(buttonBefore.y < panelBefore.y - 0.13, "CHOOSE SKETCH should sit under the menu");
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 1, 0));
  await frames(30);
  await page.evaluate(() => window.__iwer.controllers.right.updateAxes("thumbstick", 0, 0));
  await frames(3);
  const panelAfter = await panelWorld();
  const buttonAfter = await namedWorld("sketchButton");
  assert.ok(distance(panelBefore, panelAfter) > 0.05, "precondition: the menu moved");
  assert.ok(Math.abs(distance(buttonAfter, panelAfter) - distance(buttonBefore, panelBefore)) < 1e-4, "CHOOSE SKETCH should move with the menu");
  assertNoErrors();
});

test("HIDE in the tab bar hides the whole menu, also from the HELP view", async () => {
  await enterHeadset();
  await aimRightControllerAt(await namedWorld("helpTab"));
  await pressTrigger();
  assert.equal(await helpShown(), true, "precondition: guide shown");
  await aimRightControllerAt(await namedWorld("hideTab"));
  await pressTrigger();
  assert.equal(await panelShown(), false, "HIDE should hide the menu");
  for (const name of ["controlsTab", "helpTab", "hideTab", "sketchButton", "helpPanel"]) {
    assert.equal(await namedDrawn(name), false, `${name} should hide with the menu`);
  }
  assert.equal(await namedDrawn("menuTab"), true, "the MENU tab should appear");
  await pressTrigger(); // where HIDE was: nothing there any more
  assert.equal(await panelShown(), false, "a hidden tab must not react");
  await pressB();
  assert.equal(await panelShown(), true, "B should show the menu again");
  assertNoErrors();
});

// A realistic photo: a 4000 x 3000 JPEG, solid red, made in the browser (no file in the repo).
async function bigRedPhoto() {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 4000;
    canvas.height = 3000;
    const context = canvas.getContext("2d");
    context.fillStyle = "#ff0000";
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.8).split(",")[1];
  });
  return { name: "photo.jpg", mimeType: "image/jpeg", buffer: Buffer.from(base64, "base64") };
}

// The colour the GPU really holds at the centre of the sketch texture (not the <img> on the page).
const sketchTexturePixel = () => page.evaluate(() => {
  let sketchMesh = null;
  window.__scene.traverse((object) => {
    if (sketchMesh || !object.isMesh) return;
    if (object.name === "sketch" || object.material?.map?.image?.tagName === "IMG") sketchMesh = object;
  });
  const texture = sketchMesh.material.map;
  const gl = window.__renderer.getContext();
  const webglTexture = window.__renderer.properties.get(texture).__webglTexture;
  if (!webglTexture) return null;
  const width = texture.image.naturalWidth || texture.image.width;
  const height = texture.image.naturalHeight || texture.image.height;
  const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, webglTexture, 0);
  const pixel = new Uint8Array(4);
  gl.readPixels(Math.floor(width / 2), Math.floor(height / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  gl.bindFramebuffer(gl.FRAMEBUFFER, previous);
  gl.deleteFramebuffer(framebuffer);
  return { r: pixel[0], g: pixel[1], b: pixel[2] };
});

// Aim at CHOOSE SKETCH, pull the trigger and pick the given file.
async function chooseSketchInVR(file) {
  await aimRightControllerAt(await namedWorld("sketchButton"));
  const chooserOpened = page.waitForEvent("filechooser", { timeout: 5000 });
  await pressTrigger();
  await (await chooserOpened).setFiles(file);
  await page.waitForFunction(() => document.querySelector(".sketch-overlay").src.startsWith("blob:"), null, { timeout: 5000 });
  await frames(20);
}

test("CHOOSE SKETCH shows a large photo in VR (what the GPU draws, not just the page image)", async () => {
  await enterHeadset();
  await chooseSketchInVR(await bigRedPhoto());
  const pixel = await sketchTexturePixel();
  assert.ok(pixel, "the sketch texture should be on the GPU");
  assert.ok(pixel.r > 200 && pixel.g < 60 && pixel.b < 60, `VR should draw the chosen red photo, got rgb(${pixel?.r}, ${pixel?.g}, ${pixel?.b})`);
  assert.doesNotMatch(await hint(), /^Pinned/, "CHOOSE SKETCH must not pin the sketch");
  assertNoErrors();
});

test("after choosing a sketch in VR, the buttons still work", async () => {
  await enterHeadset();
  await chooseSketchInVR(await bigRedPhoto());
  await aimRightControllerAt({ x: 0, y: 1.0, z: -1.5 });
  await pressB();
  assert.equal(await panelShown(), false, "B should still hide the menu");
  await pressB();
  assert.equal(await panelShown(), true, "B should still show the menu");
  await pressA();
  assert.match(await hint(), /^Pinned/, "A should still pin the sketch");
  assertNoErrors();
});

test("choosing a sketch while it is pinned keeps it pinned in the same place", async () => {
  await enterHeadset();
  await pressA();
  assert.match(await hint(), /^Pinned/, "precondition: pinned");
  const before = await sketchPosition();
  await chooseSketchInVR(await bigRedPhoto());
  assert.match(await hint(), /^Pinned/, "the sketch should stay pinned");
  const after = await sketchPosition();
  assert.ok(distance(before, after) < 1e-4, `the pinned sketch moved ${distance(before, after)} m`);
  assertNoErrors();
});

// Where a button of the controls canvas (420 x 360 px on the 0.32 x 0.275 m menu) is in the world.
// The menu starts straight in front of the user, so canvas x/y map directly to world x/y.
async function controlButtonWorld(canvasX, canvasY) {
  const panel = await panelWorld();
  return { x: panel.x + (canvasX / 420 - 0.5) * 0.32, y: panel.y + (0.5 - canvasY / 360) * 0.275, z: panel.z };
}

const sketchLook = () => page.evaluate(() => {
  let sketchMesh = null;
  window.__scene.traverse((object) => { if (object.name === "sketch") sketchMesh = object; });
  return {
    opacity: Number(document.querySelector("#sketchOpacity").value),
    size: Number(document.querySelector("#sketchSize").value),
    materialOpacity: sketchMesh.material.opacity,
    scale: sketchMesh.scale.x
  };
});

async function pressControl(canvasX, canvasY, times) {
  await aimRightControllerAt(await controlButtonWorld(canvasX, canvasY));
  for (let i = 0; i < times; i += 1) await pressTrigger();
}

test("opacity and size buttons stop at their limits, so the sketch never disappears", async () => {
  await enterHeadset();
  await pressControl(106, 80, 12); // OPACITY −
  let look = await sketchLook();
  assert.equal(look.opacity, 10, "opacity should stop at 10 %");
  assert.ok(Math.abs(look.materialOpacity - 0.1) < 1e-6, `VR opacity should be 0.1, got ${look.materialOpacity}`);
  await pressControl(314, 80, 12); // OPACITY +
  look = await sketchLook();
  assert.equal(look.opacity, 100, "opacity should stop at 100 %");
  await pressControl(106, 200, 12); // SIZE −
  look = await sketchLook();
  assert.equal(look.size, 20, "size should stop at 20 %");
  assert.ok(Math.abs(look.scale - 0.2) < 1e-6, `VR size should be 0.2, got ${look.scale}`);
  await pressControl(314, 200, 30); // SIZE +
  look = await sketchLook();
  assert.equal(look.size, 300, "size should stop at 300 %");
  assert.doesNotMatch(await hint(), /^Pinned/, "the menu buttons must not pin the sketch");
  assertNoErrors();
});

test("the 2D size and opacity fields are limited too", async () => {
  await page.setInputFiles("#imageUpload", sketchImage);
  const result = await page.evaluate(() => {
    const set = (id, value) => {
      const input = document.querySelector(id);
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return input.value;
    };
    const sketch = document.querySelector(".sketch-overlay");
    return {
      opacityField: set("#sketchOpacity", "0"),
      shownOpacity: Number(sketch.style.opacity),
      sizeField: set("#sketchSize", "1"),
      shownScale: Number(sketch.style.getPropertyValue("--sketch-scale")),
      bigSizeField: set("#sketchSize", "900")
    };
  });
  assert.equal(result.opacityField, "10", "an opacity of 0 should become 10");
  assert.ok(Math.abs(result.shownOpacity - 0.1) < 1e-6, `the sketch should be shown at 10 %, got ${result.shownOpacity}`);
  assert.equal(result.sizeField, "20", "a size of 1 should become 20");
  assert.ok(Math.abs(result.shownScale - 0.2) < 1e-6, `the sketch should be shown at 20 %, got ${result.shownScale}`);
  assert.equal(result.bigSizeField, "300", "a size of 900 should become 300");
  assertNoErrors();
});
