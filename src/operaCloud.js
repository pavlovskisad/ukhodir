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
// Three looks, picked with `look` (the page uses "clean" unless the URL has ?figures=scan or ?figures=flat):
// - "relief" (?figures=scan): each figure is a 3D relief pushed out of its photo by a depth
//   map, drawn in a full-page WebGL layer over the model's canvas. A depth-only copy of the
//   model hides figures behind it. Figures turn toward the viewer lazily, so turning the model
//   shows their depth; from behind they are dark hollow shells. They are meant to look like the
//   scan itself: smooth reliefs whose photos are smeared and blurred like a scan texture (so faces
//   stay unrecognisable), with soft, ragged, slowly breathing edges. They condense out of nothing
//   as they arrive and break up digitally as they fade (rows glitch sideways, the image
//   coarsens into bigger and bigger pixels and blocks drop out). With `ghosts` (?ghosts=1),
//   every third figure is a ghost: its depth map glowing as light (brighter where it comes toward
//   you, dark at the edges) instead of its photo; the others arrive as ghosts, their photos
//   filling in as they come out, and on fading the photos break up first, then drain into the glow.
// - "clean" (the page's default): the same as "relief" but the photos stay as they are: sharp, unsmeared, with crisp
//   cut-out edges and a little less depth. Arriving and breaking up still work the same.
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

export function createOperaCloud({ camera, controls, canvas, root, back, front, getModel, onShownChange, look = "relief", ghosts = false }) {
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
      ghost: ghosts && i % 3 === 1, // relief look: drawn as its glowing depth map
      delay: rand() * 0.45, fadeDelay: rand() * 0.55, bob: rand() * 6.28,
      pos: new THREE.Vector3(), visible: false, worldH: 0, depth: 0, front: false, opacity: 0, sx: 0, sy: 0,
    };
  });

  const crossFloor = look === "flat" ? 0.3 : 0.1; // opacity left where a front figure crosses the model
  const view = look === "flat" ? flatView({ items, back, front }) : reliefView({ items, camera, root, front, getModel, clean: look === "clean", ghosts });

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

function reliefView({ items, camera, root, front, getModel, clean, ghosts }) {
  // A full-page layer, so it's kept cheap: no antialiasing (the cut-out edges are soft anyway) and
  // a capped pixel ratio, since soft photos gain little from full retina resolution.
  const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.25));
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
    const segY = 20, segX = Math.max(6, Math.round(segY * aspect));
    const geo = new THREE.PlaneGeometry(aspect, 1, segX, segY);
    let pending = 2;
    const ready = () => { if (--pending === 0) it.ready = true; };
    const map = loader.load(it.src, ready); map.colorSpace = THREE.SRGBColorSpace;
    const dmap = loader.load(it.src.replace("/opera/", "/opera/depth/").replace(".webp", ".png"), ready);
    const common = { map, displacementMap: dmap, displacementScale: clean ? 0.22 : 0.3, alphaTest: 0.02, transparent: true };
    // The depth map doubles as an emissive map for the glowing ghost look (scaled by uGhost below).
    // One double-sided mesh: the photo on the front, a dark hollow shell on the back (see scanShader).
    const faceMat = new THREE.MeshLambertMaterial({ ...common, emissive: 0xffffff, emissiveMap: dmap, side: THREE.DoubleSide });
    // uGhost 0..1 swaps the photo for its depth map glowing as light; uMelt 0..1 eats the figure
    // away from its edges inward (arriving and fading).
    it.ghostU = { value: it.ghost ? 1 : 0 }; it.meltU = { value: 1 }; it.digU = { value: 0 }; it.timeU = { value: 0 }; it.clockU = { value: 0 };
    const u = { uGhost: it.ghostU, uMelt: it.meltU, uDigital: it.digU, uTime: it.timeU, uClock: it.clockU, uSeed: { value: it.q * 10 }, uAspect: { value: aspect } };
    faceMat.onBeforeCompile = sh => scanShader(sh, u, clean);
    const g = new THREE.Group();
    g.add(new THREE.Mesh(geo, faceMat));
    g.rotation.order = "YXZ"; g.visible = false;
    scene.add(g);
    it.mesh = g; it.mat = faceMat; it.yaw = null;
    disposables.push(geo, map, dmap, faceMat);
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
    draw({ t, dt, rotAcc, cr, rr, ox, oy }) {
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
        it.ghostU.value = !ghosts ? 0 : it.ghost ? 1 : Math.max(1 - fill, clamp((it.fade - 0.4) / 0.4, 0, 1));
        // Figures condense out of nothing as they arrive and break up digitally as they fade.
        it.meltU.value = 0.75 * (1 - clamp(it.local * 1.5, 0, 1)) ** 2;
        it.digU.value = clamp(it.fade * 1.15, 0, 1);
        it.timeU.value = t * 0.12 + rotAcc * 0.15; it.clockU.value = t;
        it.mat.opacity = it.opacity;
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

// Turns a figure into something like the Portals scan itself: a smooth relief lit by normals
// taken from its depth map, its photo smeared and blurred like a scan texture so faces stay
// unrecognisable, and a soft, ragged, slowly breathing edge in place of the clean cut-out.
const NOISE = `
float hash2( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
float vnoise( vec2 p ) {
  vec2 i = floor( p ), f = fract( p ); f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( hash2( i ), hash2( i + vec2( 1.0, 0.0 ) ), f.x ), mix( hash2( i + vec2( 0.0, 1.0 ) ), hash2( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
}
float fbm( vec2 p ) { return vnoise( p ) * 0.55 + vnoise( p * 2.3 ) * 0.3 + vnoise( p * 5.1 ) * 0.15; }
`;
function scanShader(sh, u, clean) {
  // The clean look keeps the photo as it is: no smear, no blur, a crisp cut-out edge that only
  // goes ragged while the figure is arriving or breaking up.
  Object.assign(sh.uniforms, u);
  sh.vertexShader = sh.vertexShader
    // Smooth normals from the depth map's slope, and displacement straight out of the plane.
    .replace("#include <beginnormal_vertex>", [
      "vec2 dE = vec2( 1.5 / 96.0, 0.0 );",
      "float hx = texture2D( displacementMap, vDisplacementMapUv + dE.xy ).x - texture2D( displacementMap, vDisplacementMapUv - dE.xy ).x;",
      "float hy = texture2D( displacementMap, vDisplacementMapUv + dE.yx ).x - texture2D( displacementMap, vDisplacementMapUv - dE.yx ).x;",
      "vec3 objectNormal = normalize( vec3( -hx * displacementScale / ( 2.0 * dE.x * uAspect ), -hy * displacementScale / ( 2.0 * dE.x ), 1.0 ) );",
    ].join("\n"))
    .replace("#include <displacementmap_vertex>", "transformed.z += texture2D( displacementMap, vDisplacementMapUv ).x * displacementScale;")
    .replace("void main() {", "uniform float uAspect;\nvoid main() {");
  sh.fragmentShader = sh.fragmentShader
    .replace("void main() {", `uniform float uGhost, uMelt, uDigital, uTime, uClock, uSeed, uAspect;\n${NOISE}\nvoid main() {`)
    .replace("#include <map_fragment>", [
      // Digital break-up while fading: rows jump sideways in glitchy ticks, the image coarsens
      // into ever bigger pixels, and whole blocks drop out. Skipped while the figure is whole.
      "float dg = uDigital, gl = 0.0, keep = 1.0;",
      "vec2 auv = vMapUv;",
      "if ( dg > 0.001 ) {",
      "  float tick = floor( uClock * 14.0 ), row = floor( auv.y * 36.0 );",
      "  gl = step( 1.0 - dg * 0.55, hash2( vec2( row, tick ) ) );",
      "  auv.x += gl * ( hash2( vec2( row, tick + 7.0 ) ) - 0.5 ) * 0.3 * dg;",
      "  vec2 grid = vec2( uAspect, 1.0 ) * mix( 90.0, 9.0, sqrt( dg ) );",
      "  auv = ( floor( auv * grid ) + 0.5 ) / grid;",
      "  vec2 blk = floor( auv * vec2( uAspect, 1.0 ) * 14.0 );",
      "  keep = step( dg * 1.25 - 0.1 + ( hash2( blk + tick * 0.37 ) - 0.5 ) * 0.08 * dg, hash2( blk + uSeed ) );",
      "}",
      "vec2 np = auv * vec2( uAspect, 1.0 ) * 5.0 + uSeed;",
      "vec2 wuv = auv;",
      clean ? "" : "wuv += ( vec2( fbm( np + uTime ), fbm( np + 7.3 - uTime ) ) - 0.5 ) * 0.075 + ( vec2( fbm( np * 0.4 - uTime ), fbm( np * 0.4 + 2.7 ) ) - 0.5 ) * 0.05;",
      `vec4 tex = texture2D( map, wuv, ${clean ? "0.0" : "2.6"} );`,
      // The ragged edge: always on in the scan look, only while arriving or breaking up when clean.
      `float rag = ${clean ? "clamp( ( uMelt + dg ) * 3.0, 0.0, 1.0 )" : "1.0"}, edge = tex.a - uMelt;`,
      "if ( rag > 0.001 ) edge += ( fbm( np * 1.7 + 3.1 + uTime * 0.5 ) - 0.5 ) * 0.75 * rag;",
      `diffuseColor.a *= ( dg > 0.001 ? step( 0.5, edge ) : smoothstep( ${clean ? "0.47, 0.53" : "0.4, 0.6"}, edge ) ) * keep;`,
      `vec3 col = ${clean ? "tex.rgb" : "mix( tex.rgb, texture2D( map, wuv, 3.8 ).rgb, 0.45 )"};`,
      // Glitching rows split their colour channels.
      `if ( gl > 0.5 ) { col.r = texture2D( map, wuv + vec2( 0.04 * dg, 0.0 ), ${clean ? "0.0" : "2.6"} ).r; col.b = texture2D( map, wuv - vec2( 0.04 * dg, 0.0 ), ${clean ? "0.0" : "2.6"} ).b; }`,
      // The back of a figure is a dark hollow shell (a little paler for ghosts).
      "diffuseColor.rgb *= gl_FrontFacing ? col * ( 1.0 - uGhost ) : vec3( 0.23 + 0.2 * uGhost );",
    ].join("\n\t"));
  sh.fragmentShader = sh.fragmentShader
    .replace("#include <emissivemap_fragment>", `totalEmissiveRadiance = uGhost > 0.001 && gl_FrontFacing ? totalEmissiveRadiance * texture2D( emissiveMap, wuv, ${clean ? "0.0" : "1.0"} ).rgb * uGhost : vec3( 0.0 );`);
}
