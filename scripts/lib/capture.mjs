// Takes the thumbnails of a lab as a product studio would: the machine alone, cut out on a transparent ground, with the
// same light, the same lens and the same margins for every lab. The site draws the backdrop (`.lab__shot` in labs.css), so
// every card has the same one, in both themes, and it can change without taking a single picture again.
//
// The public labs do not expose their 3D scene, so the picture is taken from the lab's source: the version that is online
// (`origin/main` of the sibling folder ../<slug>) is exported to a temporary folder and served by the lab's own Vite in
// development mode, where the kit gives `window.__lab`. The lab's folder is only read.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

export const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const THUMB_WIDTHS = [560, 1120];
/** The picture is drawn at this size (CSS pixels, 4:3) with two device pixels each, then reduced. */
const FRAME = { width: 1120, height: 840 };
/**
 * Where the machine sits in the picture, as fractions of it: a little air on top and on the sides, more under it, where the
 * card puts the film button.
 */
const MARGIN = { top: 0.08, side: 0.09, bottom: 0.17 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `view` is where the camera stands around the machine, in degrees: [azimuth, elevation]. `fit` names the parts (or named objects) the picture is
 * framed on (default: everything shown). `bleed` and `hide` are regular expressions matched against the path of an object in the
 * scene or its part id: `bleed` keeps an object out of the framing (it runs out of the picture: a pipe, a hose), `hide` removes
 * scenery the default list does not know. `run` plays the simulation from its start for that many seconds, with `settings` applied, so
 * that the machine is caught at work (a fire lit, a weight in the air).
 * @typedef {{ scene?: string, explode?: number, cutaway?: boolean, view?: [number, number], fit?: string[], bleed?: string[], hide?: string[],
 *   run?: number, settings?: Record<string, unknown> }} Shot
 * @param {{ slug: string, outDir: string, labDir: string, ref?: string, langs?: string[], shot?: Shot }} opts
 * @returns {Promise<string[]>} the files written
 */
export async function captureLab({ slug, outDir, labDir, ref = 'origin/main', langs = ['fr', 'en'], shot = {} }) {
  if (!fs.existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME} (set CHROME=/path/to/chrome)`);
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  const lab = await serveLab(slug, labDir, ref);
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: 'new',
      args: [
        '--hide-scrollbars',
        '--ignore-gpu-blocklist',
        ...(process.platform === 'darwin' ? ['--use-angle=metal'] : []),
      ],
    });
    for (const lang of langs) {
      const page = await openLab(browser, lab.url, slug, lang, shot);
      const shots = await page.evaluate(shootInPage, { shot, frame: FRAME, margin: MARGIN, widths: THUMB_WIDTHS });
      shots.images.forEach((b64, i) => {
        const file = path.join(outDir, `${slug}-${lang}-${THUMB_WIDTHS[i]}.webp`);
        fs.writeFileSync(file, Buffer.from(b64, 'base64'));
        written.push(file);
      });
      console.log(`  ${slug} (${lang}): view ${shots.view.join(', ')}°`);
      await page.close();
    }
  } finally {
    await browser?.close();
    lab.stop();
  }
  return written;
}

/** The lab as it is at `ref`, served in development mode from a temporary copy. */
async function serveLab(slug, labDir, ref) {
  if (!fs.existsSync(path.join(labDir, 'node_modules/vite')))
    throw new Error(
      `${labDir} is missing or not installed: clone the lab next to this folder and run npm install in it`,
    );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `thumb-${slug}-`));
  const tar = path.join(dir, 'lab.tar');
  // the spoken guide is heavy and plays no part in a picture
  execFileSync('git', ['-C', labDir, 'archive', '-o', tar, ref, '--', '.', ':!public/audio']);
  execFileSync('tar', ['-xf', tar, '-C', dir]);
  fs.rmSync(tar);
  fs.symlinkSync(path.join(labDir, 'node_modules'), path.join(dir, 'node_modules'));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  const vite = spawn(
    process.execPath,
    [path.join(labDir, 'node_modules/vite/bin/vite.js'), '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    { cwd: dir, stdio: 'ignore' },
  );
  const stop = () => {
    vite.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  for (let i = 0; i < 80; i++) {
    const up = await fetch(url).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return { url, stop };
    await sleep(500);
  }
  stop();
  throw new Error(`${slug} did not start in development mode`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Opens the lab in the wanted world, taken apart or cut as asked, and lets it settle. */
async function openLab(browser, url, slug, lang, shot) {
  const page = await browser.newPage();
  page.setDefaultTimeout(120000);
  page.on('pageerror', (e) => console.warn(`  ${slug} (${lang}) page error: ${e}`));
  // Labs remember their language, the invitation of the spoken guide and a safety notice, per id.
  await page.evaluateOnNewDocument(
    (id, lang) => {
      Object.defineProperty(navigator, 'language', { get: () => lang });
      Object.defineProperty(navigator, 'languages', { get: () => [lang] });
      localStorage.setItem(`${id}:lang`, lang);
      localStorage.setItem(`${id}:narration-invited`, '1');
      localStorage.setItem(`${id}:entry-notice`, '1');
    },
    slug,
    lang,
  );
  await page.setViewport({ width: 1600, height: 1000, deviceScaleFactor: 2 });
  await page.goto(shot.scene ? `${url}#${shot.scene}` : url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__lab?.stage?.active);
  await sleep(3000);
  if (shot.explode)
    await page.evaluate((value) => {
      const input = document.querySelector('.tool--range input[type=range]');
      if (!input) throw new Error('no explode slider in this lab');
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, shot.explode);
  if (shot.cutaway)
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.toolbar button.tool')].find((x) =>
        /^(coupe|section|cutaway)\b/i.test((x.textContent ?? '').trim()),
      );
      if (!b) throw new Error('no section button in this lab');
      if (!b.classList.contains('is-on')) b.click();
    });
  await sleep(3000);
  return page;
}

/**
 * Runs in the page. Stops the lab's own loop, hides the scenery, replaces the lights by the studio's, measures the machine,
 * frames it, and draws it twice, on black and on white: the difference between the two gives an exact transparency, for the
 * edges, the glass, the water and the shadow on the floor alike.
 */
async function shootInPage({ shot, frame, margin, widths }) {
  const { stage, engine, store } = window.__lab;
  const THREE = await import('/@id/three');
  window.requestAnimationFrame = () => 0;
  await new Promise((r) => setTimeout(r, 200));

  const mod = stage.active;
  const { scene } = mod;
  if (shot.run) {
    engine.reset();
    if (shot.settings) engine.set(shot.settings);
    const view = { slowMo: 1, cutaway: store.state.cutaway, schematic: false, time: 0 };
    for (const dt = 1 / 30; view.time < shot.run; view.time += dt) {
      engine.step(dt);
      mod.update(engine.state, dt, view);
    }
  }
  const SCENERY = [
    /^(floor|ground|slab|sky|stars|moon|sun|horizon|room|landscape|scenery|contact-shadow)(\/|$)/,
    /\/contact-shadow$/,
  ];
  const matcher = (list = []) => {
    const rules = list.map((s) => new RegExp(s));
    return (id, part) => rules.some((r) => r.test(id) || (part && r.test(part)));
  };
  const hides = matcher(shot.hide);
  const bleeds = matcher(shot.bleed);
  const drawn = [];
  scene.traverse((o) => {
    if (!(o.isMesh || o.isLine || o.isPoints || o.isSprite)) return;
    const names = [];
    let part = null;
    for (let q = o; q && q !== scene; q = q.parent) {
      names.unshift(q.name || q.type);
      part ??= q.userData.ownerPart ?? q.userData.partId ?? null;
    }
    const id = names.join('/');
    // a lone flat plane tens of metres wide is a floor, whatever its name
    const box = new THREE.Box3().setFromObject(o);
    const size = box.getSize(new THREE.Vector3());
    const isFloor = !part && size.y < 0.05 && Math.min(size.x, size.z) > 20;
    const out = o.isPoints || o.isSprite || isFloor || (!part && SCENERY.some((r) => r.test(id))) || hides(id, part);
    if (out)
      o.layers.disableAll(); // not `visible`, which a world may write again
    else drawn.push({ o, part, id });
  });

  // ---- one look and one light for every machine
  scene.fog = null;
  scene.userData.wantsEnv = true;
  scene.userData.look = { toneMapping: 'neutral', exposure: 1, environment: 'room', saturation: 0.92 };
  scene.environmentIntensity = 0.55;
  scene.traverse((o) => {
    if (o.isLight) o.visible = false;
  });
  scene.updateMatrixWorld(true);
  const visible = (o) => {
    for (let q = o; q; q = q.parent) if (!q.visible) return false;
    return true;
  };
  const shown = drawn.filter(({ o }) => visible(o));
  const boxOf = (list) => list.reduce((b, { o }) => b.union(new THREE.Box3().setFromObject(o)), new THREE.Box3());
  const all = boxOf(shown);
  const wanted = shown.filter(
    ({ part, id }) => (!shot.fit || shot.fit.some((f) => f === part || id.split('/').includes(f))) && !bleeds(id, part),
  );
  if (!wanted.length) throw new Error('nothing to frame: check `fit` and `hide`');
  const box = boxOf(wanted);
  const centre = box.getCenter(new THREE.Vector3());
  const radius = box.getSize(new THREE.Vector3()).length() / 2;
  const reach = Math.min(all.getSize(new THREE.Vector3()).length() / 2, radius * 2.5);

  const home = mod.home.position.clone().sub(mod.home.target);
  const deg = THREE.MathUtils.radToDeg;
  const azimuth = shot.view?.[0] ?? deg(Math.atan2(home.x, home.z));
  const elevation = shot.view?.[1] ?? 16;
  const dir = (az, el) =>
    new THREE.Vector3().setFromSphericalCoords(
      1,
      Math.PI / 2 - THREE.MathUtils.degToRad(el),
      THREE.MathUtils.degToRad(az),
    );

  // the lights stand around the camera, so every machine is lit from the same side of the picture
  const light = (color, power, az, el) => {
    const l = new THREE.DirectionalLight(color, power);
    l.position.copy(centre).addScaledVector(dir(azimuth + az, el), reach * 4);
    l.target.position.copy(centre);
    scene.add(l, l.target);
    return l;
  };
  scene.add(new THREE.HemisphereLight(0xffffff, 0xd9d4cb, 0.75));
  const key = light(0xfff6ea, 2.3, -42, 52);
  light(0xeaf1ff, 0.8, 55, 22);
  light(0xffffff, 0.7, 165, 40);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.radius = 9;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = reach * 0.002;
  Object.assign(key.shadow.camera, {
    left: -reach * 1.3,
    right: reach * 1.3,
    top: reach * 1.3,
    bottom: -reach * 1.3,
    near: reach,
    far: reach * 8,
  });
  key.shadow.camera.updateProjectionMatrix();
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(reach * 12, reach * 12),
    new THREE.ShadowMaterial({ opacity: 0.2 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(centre.x, all.min.y - reach * 0.001, centre.z);
  floor.receiveShadow = true;
  scene.add(floor);

  // ---- the picture: the lab's own renderer, on a canvas of our size
  const host = stage.renderer.domElement.parentElement;
  host.style.cssText += `;position:fixed!important;inset:0 auto auto 0!important;width:${frame.width}px!important;height:${frame.height}px!important;`;
  stage.setLook({ adaptive: false, supersample: 2, ao: false, maxPixelRatio: 2 });
  stage.resize();
  stage.outline.selectedObjects = [];
  stage.outlineHover.selectedObjects = [];

  const FOV = 24;
  const camera = stage.camera;
  const distance = (radius / Math.sin(THREE.MathUtils.degToRad(FOV / 2))) * 1.25;
  camera.fov = FOV;
  camera.aspect = frame.width / frame.height;
  camera.near = Math.max(distance - reach * 4, distance * 0.02);
  camera.far = distance + reach * 8;
  camera.position.copy(centre).addScaledVector(dir(azimuth, elevation), distance);
  camera.up.set(0, 1, 0);
  camera.lookAt(centre);
  camera.clearViewOffset();
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);

  const gl = stage.renderer.domElement;
  const read = (background) => {
    scene.background = new THREE.Color(background);
    stage.composer.render(0);
    const c = document.createElement('canvas');
    c.width = gl.width;
    c.height = gl.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(gl, 0, 0);
    return ctx.getImageData(0, 0, c.width, c.height);
  };
  let white = null;
  const cutOut = () => {
    const b = read(0x000000);
    const w = read(0xffffff);
    white ??= [w.data[0], w.data[1], w.data[2]]; // a corner of the wide view: the white ground as it is drawn
    const d = b.data;
    for (let i = 0; i < d.length; i += 4) {
      let through = 0;
      for (let c = 0; c < 3; c++) through += (w.data[i + c] - d[i + c]) / white[c] / 3;
      const a = Math.min(1, Math.max(0, 1 - through));
      if (a < 0.006) d[i] = d[i + 1] = d[i + 2] = d[i + 3] = 0;
      else {
        for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, d[i + c] / a);
        d[i + 3] = Math.round(a * 255);
      }
    }
    return b;
  };

  stage.composer.render(0); // shaders and shadow map
  await stage.renderer.compileAsync?.(scene, camera);
  await new Promise((r) => setTimeout(r, 300));

  // measure the machine (without its shadow) in a wide view, then take the part of that view that frames it
  const others = shown.filter((s) => !wanted.includes(s));
  floor.visible = false;
  others.forEach(({ o }) => (o.visible = false));
  const wide = cutOut();
  floor.visible = true;
  others.forEach(({ o }) => (o.visible = true));
  let [x0, y0, x1, y1] = [wide.width, wide.height, 0, 0];
  for (let y = 0; y < wide.height; y++)
    for (let x = 0; x < wide.width; x++)
      if (wide.data[(y * wide.width + x) * 4 + 3] > 60) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x + 1);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y + 1);
      }
  const k = frame.width / wide.width;
  const m = { x: x0 * k, y: y0 * k, w: (x1 - x0) * k, h: (y1 - y0) * k };
  const ratio = frame.width / frame.height;
  const w = Math.max(m.w / (1 - 2 * margin.side), (m.h / (1 - margin.top - margin.bottom)) * ratio);
  const h = w / ratio;
  const left = m.x + m.w / 2 - w / 2;
  // the machine stands on the same line in every picture; a low one is lifted towards the middle
  const free = h * (1 - margin.top - margin.bottom) - m.h;
  const top = m.y + m.h + free * 0.4 - h * (1 - margin.bottom);
  camera.setViewOffset(frame.width, frame.height, left, top, w, h);
  camera.updateProjectionMatrix();

  const picture = cutOut();
  const full = document.createElement('canvas');
  full.width = picture.width;
  full.height = picture.height;
  full.getContext('2d').putImageData(picture, 0, 0);
  const images = widths.map((width) => {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = Math.round(width / ratio);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(full, 0, 0, c.width, c.height);
    return c.toDataURL('image/webp', 0.86).split(',')[1];
  });
  return { images, view: [Math.round(azimuth), Math.round(elevation)] };
}
