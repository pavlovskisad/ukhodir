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
// The web between figures has three looks, picked with `web`: "holo" (default, hair-thin lines
// with a shimmering rainbow running along them), "thin" (faint white) or "none".
//
// Closing is a slow fade: each figure dims and shrinks where it is, at its own pace, like a
// memory going, rather than flying back in. Opening again mid-fade brings them back.

const SVG_NS = "http://www.w3.org/2000/svg";
const PX_H = 240; // CSS height every figure is laid out at; per-frame size is a transform scale
const OPEN_S = 0.9; // seconds for the whole cloud to fly out
const FADE_S = 5.5; // seconds for the whole cloud to fade away
const RETURN_S = 0.5; // seconds to bring a fading cloud back
const TAP_MS = 350; // a press shorter than this, without moving, is a tap
const HOLO = ["#00fff0", "#7a5cff", "#ff4fd8", "#ffe14f", "#00fff0"];
let uid = 0;
const TAP_SLOP = 8;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeOutBack = x => { const c = 1.5; const y = x - 1; return 1 + (c + 1) * y * y * y + c * y * y; };

export function createOperaCloud({ camera, controls, canvas, root, back, front, getModel, onShownChange, web = "holo" }) {
  let seed = 11;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const portrait = root.clientHeight > root.clientWidth;
  const [rMin, rMax] = portrait ? [1.0, 1.5] : [1.15, 1.75];
  const sizeK = portrait ? 0.85 : 1;
  const yStretch = portrait ? 1.7 : 1.05;
  const n = OPERA_CUTOUTS.length;

  // Web lines sit with the back layer, so the model covers them.
  const svg = document.createElementNS(SVG_NS, "svg");
  Object.assign(svg.style, { position: "absolute", inset: "0", width: "100%", height: "100%", overflow: "visible", pointerEvents: "none", opacity: "0", mixBlendMode: web === "holo" ? "screen" : "normal" });
  const defs = document.createElementNS(SVG_NS, "defs"); svg.appendChild(defs);
  const idBase = `ukho-holo-${++uid}-`;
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
  const links = web === "none" ? [] : [...pairs].map((p, k) => {
    const [a, b] = p.split("-");
    const el = document.createElementNS(SVG_NS, "line");
    let grad = null;
    if (web === "holo") {
      // A repeating rainbow in page coordinates, slid along the line each frame.
      grad = document.createElementNS(SVG_NS, "linearGradient");
      grad.id = idBase + k; grad.setAttribute("gradientUnits", "userSpaceOnUse"); grad.setAttribute("spreadMethod", "repeat");
      HOLO.forEach((c, i) => { const st = document.createElementNS(SVG_NS, "stop"); st.setAttribute("offset", String(i / (HOLO.length - 1))); st.setAttribute("stop-color", c); grad.appendChild(st); });
      defs.appendChild(grad);
      el.setAttribute("stroke", `url(#${grad.id})`); el.setAttribute("stroke-width", "0.6"); el.setAttribute("stroke-linecap", "round");
    } else {
      el.setAttribute("stroke", "rgba(255,255,255,0.12)"); el.setAttribute("stroke-width", "0.4");
    }
    svg.appendChild(el);
    return { a: +a, b: b === "c" ? -1 : +b, el, grad, k };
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
      const bx = b ? b.sx : cx, by = b ? b.sy : cy;
      l.el.setAttribute("x1", a.sx.toFixed(1)); l.el.setAttribute("y1", a.sy.toFixed(1));
      l.el.setAttribute("x2", bx.toFixed(1)); l.el.setAttribute("y2", by.toFixed(1));
      l.el.style.visibility = a.on && (!b || b.on) ? "visible" : "hidden";
      if (l.grad) {
        const ph = (t * 0.35 + l.k * 0.13) % 1, dx = bx - a.sx, dy = by - a.sy;
        const gx = a.sx + dx * ph, gy = a.sy + dy * ph;
        l.grad.setAttribute("x1", gx.toFixed(1)); l.grad.setAttribute("y1", gy.toFixed(1));
        l.grad.setAttribute("x2", (gx + dx * 0.6 + 0.01).toFixed(1)); l.grad.setAttribute("y2", (gy + dy * 0.6).toFixed(1));
        l.el.style.opacity = (0.55 + 0.35 * Math.sin(t * 2.1 + l.k * 1.7)).toFixed(2); // shimmer
      }
    }
  }

  // Pressing the model brings the figures out at once, and so does starting to turn it. If that
  // press was a quick tap they stay out; if it was held or turned the model, letting go fades
  // them away. While they are out on their own, a tap (on the model or beside it) fades them.
  const ray = new THREE.Raycaster(), p2 = new THREE.Vector2(), sphere = new THREE.Sphere(new THREE.Vector3(), 0.7);
  const onModel = (x, y) => {
    const r = canvas.getBoundingClientRect();
    p2.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(p2, camera);
    const m = getModel();
    return !!m && (ray.ray.intersectsSphere(sphere) || ray.intersectObject(m, true).length > 0);
  };
  let down = null;
  const onDown = e => {
    if (!getModel()) return;
    down = { x: e.clientX, y: e.clientY, t: performance.now(), moved: false, opened: false };
    if (target === 0 && onModel(e.clientX, e.clientY)) { target = 1; down.opened = true; }
  };
  const onMove = e => {
    if (!down || down.moved || Math.hypot(e.clientX - down.x, e.clientY - down.y) <= TAP_SLOP) return;
    down.moved = true;
    if (target === 0) { target = 1; down.opened = true; }
  };
  const onUp = () => {
    const d = down; down = null;
    if (!d) return;
    const tap = !d.moved && performance.now() - d.t < TAP_MS;
    if (d.opened) { if (!tap) target = 0; return; }
    if (tap) target = 0;
  };
  const onCancel = () => { if (down?.opened) target = 0; down = null; };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onCancel);

  return {
    update,
    dispose() {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onCancel);
      items.forEach(it => it.img.remove());
      svg.remove();
    },
  };
}
