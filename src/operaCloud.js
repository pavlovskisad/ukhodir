import * as THREE from "three";
import { OPERA_CUTOUTS } from "./portalsOpera.js";

// Cut-out opera figures floating around the Portals model.
//
// Pressing the model (or starting to turn it) brings the figures out; letting go fades them
// away, each dimming and shrinking where it is at its own pace, like a memory going. A quick
// tap still gives a short bloom before the fade. Pressing again mid-fade brings them back.
//
// Turning the model drives the cloud like a controller: the accumulated turn (scrubbing back
// reverses it) reshuffles the figures around their orbits at different speeds and directions
// and zooms some in while others zoom out; tilting up or down shifts the zoom too.
//
// Two looks, picked with `look`:
// - "relief" (default): each figure is a low-poly 3D relief pushed out of its photo by a depth
//   map, drawn in a full-page WebGL layer over the model's canvas. A depth-only copy of the
//   model hides figures behind it. Figures turn toward the viewer lazily, so turning the model
//   shows their depth; from behind they are dark hollow shells. Each figure is cut into irregular
//   shards (big slabs beside clumps of slivers), each tilted and lifted a little off its neighbours,
//   rippling as the model turns and drifting apart as the figure fades. Each shard takes one averaged
//   colour from the photo, so the figures read as low-poly shapes and faces stay abstract. Every third figure is a ghost:
//   its depth map glowing as light (brighter where it comes toward you, dark at the edges)
//   instead of its photo. The others arrive as ghosts, their photos filling in as they come
//   out, and on fading the photos drain back into the glow before the figures shrink away.
// - "flat": the figures are flat images projected from the camera, in a layer under the
//   model's canvas when behind it and over it when in front.

const PX_H = 240; // flat look: CSS height every figure is laid out at; size is a transform scale
const OPEN_S = 1.1; // seconds for the whole cloud to come out
const FADE_S = 5.5; // seconds for the whole cloud to fade away
const RETURN_S = 0.5; // seconds to bring a fading cloud back
const MIN_SHOW_S = 0.8; // a quick tap still shows the figures this long before they fade
const TAP_SLOP = 8;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeOutBack = x => { const c = 1.5; const y = x - 1; return 1 + (c + 1) * y * y * y + c * y * y; };
const wrapAngle = a => Math.atan2(Math.sin(a), Math.cos(a));

export function createOperaCloud({ camera, controls, canvas, root, back, front, getModel, onShownChange, look = "relief" }) {
  let seed = 11;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const portrait = root.clientHeight > root.clientWidth;
  const [rMin, rMax] = portrait ? [1.0, 1.5] : [1.15, 1.75];
  const sizeK = portrait ? 0.85 : 1;
  const yStretch = portrait ? 1.7 : 1.05;
  const n = OPERA_CUTOUTS.length;

  const items = OPERA_CUTOUTS.map((c, i) => {
    const y = 1 - (2 * (i + 0.5)) / n; // even spread on a sphere (golden-angle spiral)
    return {
      ...c,
      th0: i * 2.399963, ph0: Math.acos(y), r0: rMin + rand() * (rMax - rMin),
      size: ((c.w > c.h * 1.3 ? 0.38 : 0.5) + rand() * 0.3) * sizeK, // world height; wide pieces a bit smaller
      k: (rand() < 0.5 ? -1 : 1) * (0.45 + rand() * 1.5), // orbit speed and direction per unit of turn
      f: 0.6 + rand() * 1.4, q: rand() * 6.28, // radial in/out
      g: 0.8 + rand() * 1.8, s: rand() * 6.28, zs: rand() < 0.5 ? -1 : 1, // zoom
      lag: 1.2 + rand() * 3.5, // relief look: how quickly a figure turns back toward the viewer
      ghost: i % 3 === 1, // relief look: drawn as its glowing depth map
      delay: rand() * 0.45, fadeDelay: rand() * 0.55, bob: rand() * 6.28,
      pos: new THREE.Vector3(), visible: false, worldH: 0, depth: 0, front: false, opacity: 0, sx: 0, sy: 0,
    };
  });

  const crossFloor = look === "flat" ? 0.3 : 0.1; // opacity left where a front figure crosses the model
  const view = look === "flat" ? flatView({ items, back, front }) : reliefView({ items, camera, root, front, getModel, rand });

  let shown = false, target = 0, openT = 0, fadeT = 0, rotAcc = 0, prevAz = controls.getAzimuthalAngle();
  let releaseAt = 0, shownSince = 0;
  const cam = new THREE.Vector3(), ndc = new THREE.Vector3();

  function update(t, dt) {
    let da = controls.getAzimuthalAngle() - prevAz; prevAz += da;
    if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
    rotAcc += da;
    if (releaseAt && performance.now() >= releaseAt) { releaseAt = 0; target = 0; }
    if (target === 1) {
      if (fadeT > 0) fadeT = Math.max(0, fadeT - dt / RETURN_S);
      else openT = Math.min(1, openT + dt / OPEN_S);
    } else if (openT > 0) {
      fadeT = Math.min(1, fadeT + dt / FADE_S);
      if (fadeT >= 1) { openT = 0; fadeT = 0; }
    }
    if (openT === 0 && target === 0) {
      if (shown) { shown = false; onShownChange?.(false); view.hide(); }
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
      it.visible = false;
      if (local <= 0) continue;
      const e = easeOutBack(local);
      const f = clamp((fadeT - it.fadeDelay) / (1 - 0.55), 0, 1), fe = f * f * (3 - 2 * f); // fade-away progress
      it.fade = f; it.local = local;
      const th = it.th0 + rotAcc * it.k + t * 0.025 * it.k;
      const ph = it.ph0 + Math.sin(rotAcc * 0.8 + it.q) * 0.22;
      const r = it.r0 * (1 + 0.15 * Math.sin(rotAcc * it.f + it.q)) * e;
      it.pos.setFromSphericalCoords(r, ph, th);
      it.pos.y = it.pos.y * yStretch + Math.sin(t * 0.7 + it.bob) * 0.03 + fe * 0.12;
      cam.copy(it.pos).applyMatrix4(camera.matrixWorldInverse);
      it.depth = -cam.z;
      if (it.depth < 0.2) continue;
      ndc.copy(it.pos).project(camera);
      it.sx = ox + ((ndc.x + 1) / 2) * cr.width; it.sy = oy + ((1 - ndc.y) / 2) * cr.height;
      const zoom = clamp(1 + 0.5 * Math.sin(rotAcc * it.g + it.s) + tilt * it.zs * 0.9, 0.4, 1.8);
      // Capped so a figure swinging close to the camera never swamps the page.
      const cap = (maxPx * 2 * it.depth * tanHalf) / cr.height;
      it.worldH = Math.min(it.size * zoom * Math.min(1, e), cap) * (1 - 0.55 * fe);
      it.front = it.depth <= centerDepth + 0.05;
      // Figures in front fade where they cross the model, so it stays the centrepiece.
      const over = it.front ? clamp((Math.hypot(it.sx - cx, it.sy - cy) / modelPx - 0.55) / 0.6, 0, 1) : 1;
      it.opacity = local * (1 - fe) * clamp(0.95 - (it.depth - centerDepth) * 0.28, 0.35, 1) * (crossFloor + (1 - crossFloor) * over);
      it.visible = true;
    }
    view.draw({ t, dt, rotAcc, cr, rr, ox, oy, tanHalf });
  }

  // Input. Any press on the model, or any turn of it, brings the figures out; when the last
  // finger lifts they fade (after at least MIN_SHOW_S). Releases are caught on the window so a
  // finger lifted off the canvas, a second finger or a cancelled touch can't leave them stuck.
  const ray = new THREE.Raycaster(), p2 = new THREE.Vector2(), sphere = new THREE.Sphere(new THREE.Vector3(), 0.7);
  const onModel = (x, y) => {
    const r = canvas.getBoundingClientRect();
    p2.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(p2, camera);
    const m = getModel();
    return !!m && (ray.ray.intersectsSphere(sphere) || ray.intersectObject(m, true).length > 0);
  };
  const pointers = new Set();
  let gesture = null;
  const open = () => {
    if (!gesture.opened) { gesture.opened = true; shownSince = performance.now(); }
    releaseAt = 0; target = 1;
  };
  const onDown = e => {
    pointers.add(e.pointerId);
    if (!getModel()) return;
    if (!gesture) gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, opened: false };
    if (onModel(e.clientX, e.clientY)) open();
  };
  const onMove = e => {
    if (!gesture || gesture.moved || e.pointerId !== gesture.id) return;
    if (Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) <= TAP_SLOP) return;
    gesture.moved = true; open();
  };
  const release = () => {
    const opened = gesture?.opened; gesture = null;
    if (!opened) return;
    releaseAt = performance.now() + Math.max(0, MIN_SHOW_S * 1000 - (performance.now() - shownSince));
  };
  const onEnd = e => { if (!pointers.delete(e.pointerId)) return; if (pointers.size === 0) release(); };
  const onBlur = () => { pointers.clear(); release(); };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onEnd, true);
  window.addEventListener("pointercancel", onEnd, true);
  window.addEventListener("blur", onBlur);

  return {
    update,
    dispose() {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      window.removeEventListener("blur", onBlur);
      view.dispose();
    },
  };
}

function flatView({ items, back, front }) {
  for (const it of items) {
    const img = document.createElement("img");
    img.src = it.src; img.alt = ""; img.draggable = false;
    it.pxW = Math.round((PX_H * it.w) / it.h);
    Object.assign(img.style, { position: "absolute", left: "0", top: "0", width: it.pxW + "px", height: PX_H + "px", opacity: "0", visibility: "hidden", willChange: "transform,opacity", pointerEvents: "none", userSelect: "none", WebkitUserSelect: "none" });
    back.appendChild(img);
    it.img = img; it.layer = back; it.on = false;
  }
  const off = it => { if (it.on) { it.img.style.visibility = "hidden"; it.on = false; } };
  return {
    draw({ cr, tanHalf }) {
      for (const it of items) {
        if (!it.visible) { off(it); continue; }
        const layer = it.front ? front : back;
        if (layer !== it.layer) { layer.appendChild(it.img); it.layer = layer; }
        const s = it.img.style, px = (it.worldH * cr.height) / (2 * it.depth * tanHalf);
        if (!it.on) { s.visibility = "visible"; it.on = true; }
        s.transform = `translate3d(${(it.sx - it.pxW / 2).toFixed(1)}px,${(it.sy - PX_H / 2).toFixed(1)}px,0) scale(${(px / PX_H).toFixed(4)})`;
        s.opacity = it.opacity.toFixed(3);
        s.zIndex = String(Math.round(10000 - it.depth * 1000));
      }
    },
    hide() { items.forEach(off); },
    dispose() { items.forEach(it => it.img.remove()); },
  };
}

function reliefView({ items, camera, root, front, getModel, rand }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0);
  const el = renderer.domElement;
  Object.assign(el.style, { position: "absolute", inset: "0", width: "100%", height: "100%", pointerEvents: "none" });
  front.appendChild(el);

  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1.3));
  const d1 = new THREE.DirectionalLight(0xffffff, 1.6); d1.position.set(2, 4, 3); scene.add(d1);
  const d2 = new THREE.DirectionalLight(0xffffff, 0.8); d2.position.set(-2, -1, -2); scene.add(d2);
  const cam = new THREE.PerspectiveCamera();

  const loader = new THREE.TextureLoader();
  const disposables = [];
  for (const it of items) {
    const aspect = it.w / it.h;
    const geo = shardGeometry(aspect, rand);
    let pending = 2;
    const ready = () => { if (--pending === 0) it.ready = true; };
    const map = loader.load(it.src, ready); map.colorSpace = THREE.SRGBColorSpace;
    const dmap = loader.load(it.src.replace("/opera/", "/opera/depth/").replace(".webp", ".png"), ready);
    const common = { map, displacementMap: dmap, displacementScale: 0.3, alphaTest: 0.5, transparent: true, flatShading: true, metalness: 0 };
    // The depth map doubles as an emissive map for the glowing ghost look (scaled by uGhost below).
    const faceMat = new THREE.MeshStandardMaterial({ ...common, emissive: 0xffffff, emissiveMap: dmap, roughness: 0.85, side: THREE.FrontSide });
    // uGhost 0..1 swaps the photo for its depth map glowing as light, keeping the cut-out silhouette.
    it.ghostU = { value: it.ghost ? 1 : 0 };
    // Colour (photo or glow) is read once per triangle at its centre, blurred by a mip-level bias so
    // it's that patch's average; the outline still follows the photo's cut-out edge pixel by pixel.
    it.shardU = { value: 0 }; it.rippleU = { value: 0 };
    faceMat.onBeforeCompile = sh => {
      shardVertex(sh, it);
      sh.uniforms.uGhost = it.ghostU;
      sh.fragmentShader = sh.fragmentShader.replace("void main() {", "uniform float uGhost;\nvarying vec2 vFlatUv;\nvarying float vTone;\nvoid main() {")
        .replace("#include <map_fragment>", [
          "vec4 patchColor = texture2D( map, vFlatUv, 2.5 );",
          // Each shard is a little lighter or darker than its neighbour, and colours step in bands.
          "patchColor.rgb = floor( patchColor.rgb * vTone * 7.0 + 0.5 ) / 7.0;",
          "diffuseColor.rgb *= patchColor.rgb * ( 1.0 - uGhost );",
          "diffuseColor.a *= texture2D( map, vMapUv ).a;",
        ].join("\n\t"))
        .replace("#include <emissivemap_fragment>", "totalEmissiveRadiance *= texture2D( emissiveMap, vFlatUv ).rgb * vTone * uGhost;");
    };
    const shellMat = new THREE.MeshStandardMaterial({ ...common, color: 0x3a3a3a, roughness: 1, side: THREE.BackSide });
    shellMat.onBeforeCompile = sh => shardVertex(sh, it);
    const g = new THREE.Group();
    g.add(new THREE.Mesh(geo, faceMat), new THREE.Mesh(geo, shellMat));
    g.rotation.order = "YXZ"; g.visible = false;
    scene.add(g);
    it.mesh = g; it.mats = [faceMat, shellMat]; it.yaw = null;
    disposables.push(geo, map, dmap, faceMat, shellMat);
  }

  // Depth-only copy of the model: figures behind it are hidden, so the model canvas shows through.
  let occluder = null;
  const occMat = new THREE.MeshBasicMaterial({ colorWrite: false });
  disposables.push(occMat);
  const ensureOccluder = () => {
    if (occluder) return;
    const m = getModel(); if (!m) return;
    occluder = m.clone(true);
    occluder.traverse(o => { if (o.isMesh) { o.material = occMat; o.renderOrder = -1; } });
    scene.add(occluder);
  };

  let w = 0, h = 0, drawn = false;
  const look = new THREE.Vector3();
  return {
    draw({ dt, rotAcc, cr, rr, ox, oy }) {
      ensureOccluder();
      if (rr.width !== w || rr.height !== h) { w = rr.width; h = rr.height; renderer.setSize(w, h, false); }
      // Same camera as the model's, with its frustum widened from the model's canvas to the page.
      cam.position.copy(camera.position); cam.quaternion.copy(camera.quaternion);
      const top = (camera.near * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / camera.zoom;
      const unit = (2 * top) / cr.height, left = -top * (cr.width / cr.height) - ox * unit, upper = top + oy * unit;
      cam.projectionMatrix.makePerspective(left, left + w * unit, upper, upper - h * unit, camera.near, camera.far);
      cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
      for (const it of items) {
        const g = it.mesh;
        g.visible = it.visible && !!it.ready;
        if (!g.visible) continue;
        g.position.copy(it.pos);
        g.scale.setScalar(it.worldH);
        // Turn toward the viewer, lagging behind, plus a wobble driven by the turn.
        look.subVectors(camera.position, it.pos);
        const want = Math.atan2(look.x, look.z);
        if (it.yaw === null) it.yaw = want;
        it.yaw += wrapAngle(want - it.yaw) * (1 - Math.exp(-dt * it.lag));
        const pitch = Math.atan2(look.y, Math.hypot(look.x, look.z)) * 0.7;
        g.rotation.set(-pitch, it.yaw + Math.sin(rotAcc * 0.9 + it.q) * 0.35, 0);
        // Figures arrive as ghosts and the photo fills in once they're mostly out; fading drains it back.
        const arrive = clamp((it.local - 0.3) / 0.7, 0, 1), fill = arrive * arrive * (3 - 2 * arrive);
        it.ghostU.value = it.ghost ? 1 : Math.max(1 - fill, clamp(it.fade * 2.2, 0, 1));
        // Shards come in loose and settle as the figure arrives, drift apart as it fades, and
        // ripple as the model turns.
        const fe = it.fade * it.fade * (3 - 2 * it.fade);
        it.shardU.value = 0.35 * (1 - clamp(it.local * 1.4, 0, 1)) ** 2 + 0.5 * fe;
        it.rippleU.value = rotAcc * 1.6 + it.q;
        it.mats[0].opacity = it.opacity;
        it.mats[1].opacity = it.opacity * (1 - 0.6 * it.ghostU.value); // ghosts barely show a back
      }
      renderer.render(scene, cam); drawn = true;
    },
    hide() {
      if (!drawn) return;
      items.forEach(it => { it.mesh.visible = false; it.yaw = null; });
      renderer.clear(); drawn = false;
    },
    dispose() {
      disposables.forEach(d => d.dispose());
      renderer.dispose(); el.remove();
    },
  };
}

// A plane cut into irregular shards: points scattered partly at random and partly in tight,
// stretched clumps, then Delaunay-triangulated, so big flat slabs sit next to clusters of
// slivers. Every triangle keeps its own corners, with per-shard attributes for the shader.
function shardGeometry(aspect, rand) {
  const pts = [[-aspect / 2, -0.5], [aspect / 2, -0.5], [aspect / 2, 0.5], [-aspect / 2, 0.5]];
  for (const [len, horiz] of [[aspect, true], [1, false], [aspect, true], [1, false]]) {
    const n = 2 + Math.floor(rand() * 5 * len);
    for (let i = 0; i < n; i++) {
      const a = (rand() - 0.5) * len * 0.96, side = pts.length % 2 ? 0.5 : -0.5;
      pts.push(horiz ? [a, side] : [side * aspect, a]);
    }
  }
  const nUniform = Math.round(40 * aspect + 25);
  for (let i = 0; i < nUniform; i++) pts.push([(rand() - 0.5) * aspect, rand() - 0.5]);
  const clumps = 3 + Math.floor(rand() * 4);
  for (let c = 0; c < clumps; c++) {
    const cx = (rand() - 0.5) * aspect * 0.8, cy = (rand() - 0.5) * 0.8;
    const ang = rand() * Math.PI, sa = 0.03 + rand() * 0.18, sb = 0.008 + rand() * 0.03;
    const n = 12 + Math.floor(rand() * 26);
    for (let i = 0; i < n; i++) {
      const g1 = gauss(rand) * sa, g2 = gauss(rand) * sb;
      const x = cx + g1 * Math.cos(ang) - g2 * Math.sin(ang), y = cy + g1 * Math.sin(ang) + g2 * Math.cos(ang);
      if (Math.abs(x) < aspect / 2 - 0.005 && Math.abs(y) < 0.495) pts.push([x, y]);
    }
  }
  const tris = delaunay(pts);
  const N = tris.length * 3;
  const pos = new Float32Array(N * 3), uv = new Float32Array(N * 2), flat = new Float32Array(N * 2);
  const center = new Float32Array(N * 3), shard = new Float32Array(N * 4), jit = new Float32Array(N);
  tris.forEach(([a, b, c], t) => {
    // Counter-clockwise, so the front faces the viewer.
    if ((pts[b][0] - pts[a][0]) * (pts[c][1] - pts[a][1]) - (pts[b][1] - pts[a][1]) * (pts[c][0] - pts[a][0]) < 0) [b, c] = [c, b];
    const mx = (pts[a][0] + pts[b][0] + pts[c][0]) / 3, my = (pts[a][1] + pts[b][1] + pts[c][1]) / 3;
    const sh = [rand() * 2 - 1, rand(), rand() * Math.PI * 2, rand()];
    [a, b, c].forEach((v, k) => {
      const i = t * 3 + k, [x, y] = pts[v];
      pos.set([x, y, 0], i * 3);
      uv.set([x / aspect + 0.5, y + 0.5], i * 2);
      flat.set([mx / aspect + 0.5, my + 0.5], i * 2);
      center.set([mx, my, 0], i * 3);
      shard.set(sh, i * 4);
      jit[i] = rand() * 2 - 1;
    });
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(N * 3).map((_, i) => (i % 3 === 2 ? 1 : 0)), 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
  geo.setAttribute("uvFlat", new THREE.BufferAttribute(flat, 2));
  geo.setAttribute("aCenter", new THREE.BufferAttribute(center, 3));
  geo.setAttribute("aShard", new THREE.BufferAttribute(shard, 4));
  geo.setAttribute("aJit", new THREE.BufferAttribute(jit, 1));
  return geo;
}

// Vertex side of the shard look, shared by the face and the back shell so they stay together:
// each shard is pulled in toward its centre (thin gaps), its corners pushed out of line so it
// tilts, the whole shard lifted or sunk a little, and further apart while uShard is up.
function shardVertex(sh, it) {
  sh.uniforms.uShard = it.shardU; sh.uniforms.uRipple = it.rippleU;
  sh.vertexShader = sh.vertexShader
    .replace("void main() {", [
      "attribute vec2 uvFlat; attribute vec3 aCenter; attribute vec4 aShard; attribute float aJit;",
      "uniform float uShard; uniform float uRipple;",
      "varying vec2 vFlatUv; varying float vTone;",
      "void main() {",
      "\tvFlatUv = uvFlat; vTone = 0.88 + 0.36 * aShard.y;",
    ].join("\n"))
    .replace("#include <displacementmap_vertex>", [
      "#include <displacementmap_vertex>",
      "vec3 sc = aCenter + objectNormal * texture2D( displacementMap, uvFlat ).x * displacementScale;",
      "transformed = sc + ( transformed - sc ) * ( 0.965 - 0.07 * aShard.y * aShard.y );",
      "transformed.z += aJit * 0.025 + aShard.x * 0.03 + sin( uRipple + aShard.z ) * 0.02 * aShard.w;",
      "transformed += vec3( aCenter.xy * ( 0.6 + aShard.w ), aShard.x * 0.8 ) * uShard;",
    ].join("\n"));
}

const gauss = rand => Math.sqrt(-2 * Math.log(rand() || 1e-9)) * Math.cos(2 * Math.PI * rand());

// Bowyer-Watson Delaunay triangulation of [x, y] points; returns index triples.
function delaunay(pts) {
  const n = pts.length;
  const P = pts.slice();
  P.push([-1e3, -1e3], [1e3, -1e3], [0, 1e3]);
  const tri = (a, b, c) => {
    const [ax, ay] = P[a], [bx, by] = P[b], [cx, cy] = P[c];
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
    const x = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d, y = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
    return { v: [a, b, c], x, y, r2: (ax - x) ** 2 + (ay - y) ** 2 };
  };
  let tris = [tri(n, n + 1, n + 2)];
  for (let i = 0; i < n; i++) {
    const [px, py] = P[i], keep = [], edges = new Map();
    for (const t of tris) {
      if ((px - t.x) ** 2 + (py - t.y) ** 2 < t.r2) {
        for (let k = 0; k < 3; k++) {
          const u = t.v[k], w = t.v[(k + 1) % 3], key = u < w ? u + "," + w : w + "," + u;
          edges.set(key, edges.has(key) ? null : [u, w]);
        }
      } else keep.push(t);
    }
    for (const e of edges.values()) if (e) keep.push(tri(e[0], e[1], i));
    tris = keep;
  }
  return tris.filter(t => t.v.every(v => v < n)).map(t => t.v);
}
