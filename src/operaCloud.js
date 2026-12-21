import * as THREE from "three";
import { OPERA_CUTOUTS } from "./portalsOpera.js";

// A web of cut-out opera figures floating around the Portals model.
//
// The figures live in 3D around the model but are drawn as DOM images projected from the
// scene's camera, so they can spread across the whole page, not just the model's small
// canvas. Figures behind the model go in a layer under the canvas, figures in front go in a
// layer over it, so the model hides what is behind it.
//
// Rotating the model drives the cloud like a controller: the accumulated turn (scrubbing
// back reverses it) reshuffles the figures around their orbits at different speeds and
// directions and zooms some in while others zoom out; tilting up or down shifts the zoom too.
//
// Closing is a slow fade: each figure dims and shrinks where it is, at its own pace, like a
// memory going, rather than flying back in. Opening again mid-fade brings them back.

const SVG_NS = "http://www.w3.org/2000/svg";
const PX_H = 240; // CSS height every figure is laid out at; per-frame size is a transform scale
const OPEN_S = 0.9; // seconds for the whole cloud to fly out
const FADE_S = 2.6; // seconds for the whole cloud to fade away
const RETURN_S = 0.5; // seconds to bring a fading cloud back
const HOLD_MS = 350;
const TAP_SLOP = 8;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeOutBack = x => { const c = 1.5; const y = x - 1; return 1 + (c + 1) * y * y * y + c * y * y; };

export function createOperaCloud({ camera, controls, canvas, root, back, front, getModel, onShownChange }) {
  let seed = 11;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const portrait = root.clientHeight > root.clientWidth;
  const [rMin, rMax] = portrait ? [1.0, 1.5] : [1.15, 1.75];
  const sizeK = portrait ? 0.85 : 1;
  const yStretch = portrait ? 1.7 : 1.05;
  const n = OPERA_CUTOUTS.length;

  // Web lines sit with the back layer, so the model covers them.
  const svg = document.createElementNS(SVG_NS, "svg");
  Object.assign(svg.style, { position: "absolute", inset: "0", width: "100%", height: "100%", overflow: "visible", pointerEvents: "none", opacity: "0" });
  back.appendChild(svg);

  const items = OPERA_CUTOUTS.map((c, i) => {
    const img = document.createElement("img");
    img.src = c.src; img.alt = ""; img.draggable = false;
    const pxW = Math.round((PX_H * c.w) / c.h);
    Object.assign(img.style, { position: "absolute", left: "0", top: "0", width: pxW + "px", height: PX_H + "px", opacity: "0", visibility: "hidden", willChange: "transform,opacity", pointerEvents: "none", userSelect: "none", WebkitUserSelect: "none" });
    back.appendChild(img);
    // Even spread on a sphere (golden-angle spiral), then per-figure randomness.
    const y = 1 - (2 * (i + 0.5)) / n;
    return {
      img, layer: back, pxW,
      th0: i * 2.399963, ph0: Math.acos(y), r0: rMin + rand() * (rMax - rMin),
      size: ((c.w > c.h * 1.3 ? 0.38 : 0.5) + rand() * 0.3) * sizeK, // world height; wide pieces a bit smaller
      k: (rand() < 0.5 ? -1 : 1) * (0.45 + rand() * 1.5), // orbit speed and direction per unit of turn
      f: 0.6 + rand() * 1.4, q: rand() * 6.28, // radial in/out
      g: 0.8 + rand() * 1.8, s: rand() * 6.28, zs: rand() < 0.5 ? -1 : 1, // zoom
      delay: rand() * 0.45, fadeDelay: rand() * 0.55, bob: rand() * 6.28,
      sx: 0, sy: 0, on: false,
    };
  });

  // Each figure links to its two nearest neighbours; every third also to the model.
  const unit = items.map(it => new THREE.Vector3().setFromSphericalCoords(1, it.ph0, it.th0));
  const pairs = new Set();
  items.forEach((_, i) => {
    unit.map((u, j) => [j, u.distanceTo(unit[i])]).filter(([j]) => j !== i).sort((a, b) => a[1] - b[1]).slice(0, 2)
      .forEach(([j]) => pairs.add(i < j ? `${i}-${j}` : `${j}-${i}`));
    if (i % 3 === 0) pairs.add(`${i}-c`);
  });
  const links = [...pairs].map(p => {
    const [a, b] = p.split("-");
    const el = document.createElementNS(SVG_NS, "line");
    el.setAttribute("stroke", "rgba(255,255,255,0.16)"); el.setAttribute("stroke-width", "0.75");
    svg.appendChild(el);
    return { a: +a, b: b === "c" ? -1 : +b, el };
  });

  let shown = false, target = 0, openT = 0, fadeT = 0, rotAcc = 0, prevAz = controls.getAzimuthalAngle();
  const pos = new THREE.Vector3(), cam = new THREE.Vector3(), ndc = new THREE.Vector3();

  function update(t, dt) {
    let da = controls.getAzimuthalAngle() - prevAz; prevAz += da;
    if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
    rotAcc += da;
    if (target === 1) {
      if (fadeT > 0) fadeT = Math.max(0, fadeT - dt / RETURN_S);
      else openT = Math.min(1, openT + dt / OPEN_S);
    } else if (openT > 0) {
      fadeT = Math.min(1, fadeT + dt / FADE_S);
      if (fadeT >= 1) { openT = 0; fadeT = 0; }
    }
    if (openT === 0 && target === 0) {
      if (shown) { shown = false; onShownChange?.(false); svg.style.opacity = "0"; items.forEach(it => { it.img.style.visibility = "hidden"; it.on = false; }); }
      return;
    }
    if (!shown) { shown = true; onShownChange?.(true); }
    const cr = canvas.getBoundingClientRect(), rr = root.getBoundingClientRect();
    const ox = cr.left - rr.left, oy = cr.top - rr.top;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const centerDepth = camera.position.length();
    const tilt = controls.getPolarAngle() - Math.PI / 2;
    ndc.set(0, 0, 0).project(camera);
    const cx = ox + ((ndc.x + 1) / 2) * cr.width, cy = oy + ((1 - ndc.y) / 2) * cr.height;
    const modelPx = (0.75 * cr.height) / (2 * centerDepth * tanHalf); // model's on-screen radius
    const maxPx = rr.height * 0.34;

    for (const it of items) {
      const local = clamp((openT - it.delay) / (1 - 0.45), 0, 1);
      if (local <= 0) { if (it.on) { it.img.style.visibility = "hidden"; it.on = false; } continue; }
      const e = easeOutBack(local);
      const f = clamp((fadeT - it.fadeDelay) / (1 - 0.55), 0, 1), fe = f * f * (3 - 2 * f); // fade-away progress
      const th = it.th0 + rotAcc * it.k + t * 0.025 * it.k;
      const ph = it.ph0 + Math.sin(rotAcc * 0.8 + it.q) * 0.22;
      const r = it.r0 * (1 + 0.15 * Math.sin(rotAcc * it.f + it.q)) * e;
      pos.setFromSphericalCoords(r, ph, th);
      pos.y = pos.y * yStretch + Math.sin(t * 0.7 + it.bob) * 0.03 + fe * 0.12;
      cam.copy(pos).applyMatrix4(camera.matrixWorldInverse);
      const depth = -cam.z;
      if (depth < 0.2) { if (it.on) { it.img.style.visibility = "hidden"; it.on = false; } continue; }
      ndc.copy(pos).project(camera);
      it.sx = ox + ((ndc.x + 1) / 2) * cr.width; it.sy = oy + ((1 - ndc.y) / 2) * cr.height;
      const zoom = clamp(1 + 0.5 * Math.sin(rotAcc * it.g + it.s) + tilt * it.zs * 0.9, 0.4, 1.8);
      // Capped so a figure swinging close to the camera never swamps the page.
      const px = Math.min((it.size * zoom * Math.min(1, e) * cr.height) / (2 * depth * tanHalf), maxPx) * (1 - 0.55 * fe);
      const layer = depth > centerDepth + 0.05 ? back : front;
      if (layer !== it.layer) { layer.appendChild(it.img); it.layer = layer; }
      const s = it.img.style;
      if (!it.on) { s.visibility = "visible"; it.on = true; }
      s.transform = `translate3d(${(it.sx - it.pxW / 2).toFixed(1)}px,${(it.sy - PX_H / 2).toFixed(1)}px,0) scale(${(px / PX_H).toFixed(4)})`;
      // Figures in front fade where they cross the model, so it stays the centrepiece.
      const over = layer === front ? clamp((Math.hypot(it.sx - cx, it.sy - cy) / modelPx - 0.55) / 0.6, 0, 1) : 1;
      s.opacity = (local * (1 - fe) * clamp(0.95 - (depth - centerDepth) * 0.28, 0.35, 1) * (0.3 + 0.7 * over)).toFixed(3);
      s.zIndex = String(Math.round(10000 - depth * 1000));
    }
    svg.style.opacity = String(clamp(openT * 1.4 - 0.2, 0, 1) * (1 - clamp(fadeT * 2, 0, 1)));
    for (const l of links) {
      const a = items[l.a], b = l.b < 0 ? null : items[l.b];
      l.el.setAttribute("x1", a.sx.toFixed(1)); l.el.setAttribute("y1", a.sy.toFixed(1));
      l.el.setAttribute("x2", (b ? b.sx : cx).toFixed(1)); l.el.setAttribute("y2", (b ? b.sy : cy).toFixed(1));
      l.el.style.visibility = a.on && (!b || b.on) ? "visible" : "hidden";
    }
  }

  // Tap the model to open or close the cloud; a tap beside the model closes it. Holding the
  // model shows the cloud only while held: letting go fades it away.
  const ray = new THREE.Raycaster(), p2 = new THREE.Vector2(), sphere = new THREE.Sphere(new THREE.Vector3(), 0.7);
  const onModel = (x, y) => {
    const r = canvas.getBoundingClientRect();
    p2.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(p2, camera);
    const m = getModel();
    return !!m && (ray.ray.intersectsSphere(sphere) || ray.intersectObject(m, true).length > 0);
  };
  let down = null, holdTimer = 0;
  const onDown = e => {
    clearTimeout(holdTimer);
    down = { x: e.clientX, y: e.clientY, t: performance.now(), model: onModel(e.clientX, e.clientY), moved: false, held: false };
    if (down.model && target === 0) { const d = down; holdTimer = setTimeout(() => { if (!d.moved) { d.held = true; target = 1; } }, HOLD_MS); }
  };
  const onMove = e => { if (down && !down.moved && Math.hypot(e.clientX - down.x, e.clientY - down.y) > TAP_SLOP) { down.moved = true; clearTimeout(holdTimer); } };
  const onUp = () => {
    clearTimeout(holdTimer);
    const d = down; down = null;
    if (!d) return;
    if (d.held) { target = 0; return; } // let go after holding (dragging meanwhile is fine)
    if (d.moved || performance.now() - d.t > HOLD_MS) return; // a long press is not a tap
    target = d.model ? 1 - target : 0;
  };
  const onCancel = () => { clearTimeout(holdTimer); if (down?.held) target = 0; down = null; };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onCancel);

  return {
    update,
    dispose() {
      clearTimeout(holdTimer);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onCancel);
      items.forEach(it => it.img.remove());
      svg.remove();
    },
  };
}
