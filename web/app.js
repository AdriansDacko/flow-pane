// The pane itself: loads the part, sets up the box of air, runs the solver and shows the readings.
'use strict';
(() => {
  const $ = id => document.getElementById(id), all = q => document.querySelectorAll(q), host = window.chrome && window.chrome.webview;
  const FLUID = { air: { rho: 1.204, nu: 1.51e-5 }, water: { rho: 998, nu: 1.0e-6 } };
  const LIMIT = { first: 0.45e6, least: 0.2e6, readings: 60 }; // cells for the first picture, fewest cells, force readings before a number shows
  const pace = { busy: 12, calm: 8 }; // milliseconds of GPU work per frame. In between, the GPU rests so SOLIDWORKS can draw.
  const S = { flow: 'auto', up: 'auto', road: false, speed: 25, fluid: 'air', cells: 3, yaw: 0, pitch: 0, room: 1,
    lines: true, dots: false, slice: false, iso: false, airField: 'speed', amount: 0.65, seed: 'box',
    sliceField: 'speed', axis: 'side', at: { side: 0.5, top: 0.5, front: 0.6 }, fill: true, arrows: false, contours: false,
    isoField: 'cp0', level: {}, isoColor: 'speed', isoGhost: false, partField: 'cp', brushed: false, ghost: false,
    bg: '#13171c', palette: 'auto', units: 'kmh', ranges: {}, avg: false, run: true, tab: 'show', folded: false, plot: 'history', follow: false, perspective: true, reverse: false };
  const LEVEL = { speed: 0.7, u: 0, v: 0.15, w: 0.15, cp: -0.3, cp0: 0.5, vort: 4, vortx: 2, q: 3, turb: 0.1 };
  try {
    const old = JSON.parse(localStorage.getItem('flowpane') || '{}');
    if (old.v3) Object.assign(S, old); else for (const k of ['flow', 'road', 'speed', 'fluid']) if (k in old) S[k] = old[k]; // from the first version
  } catch (e) { /* first run */ }
  S.v3 = 1; S.run = true;
  const keep = () => { try { localStorage.setItem('flowpane', JSON.stringify(S)); } catch (e) { /* not stored */ } };

  let dev, kernels, view, sim, mesh, geo, job = 0, steps = 2, drag = [], history = [], saved = null, cam, dirty = true, avgN = 0, frames = 0, rate = 0, stage = 0, looping = false, asleep = false, saving = false, beat = 0, gave = false;
  const giveWay = () => beat > 0 && performance.now() - beat > 1500; // SOLIDWORKS reports four times a second that it still responds. When that stops, it needs the graphics card.
  let pivot = null, probe = null, wall = null, plotData = {}, busyWall = false, film = null, most = 16, arrowStep = 15;
  const want = () => Math.min(S.cells, most) * 1e6;
  const state = window.flowpane = { get sim() { return sim; }, get geo() { return geo; }, get cam() { return cam; }, S, LIMIT, load, view: () => view, reading: () => reading(), get saved() { return saved; }, set saved(v) { saved = v; }, setup: () => setup(), pace,
    get plots() { return plotData; }, get wall() { return wall; }, get probe() { return probe; }, analyse: () => analyse(true), vtk: () => vtk(), csv: () => csv(), labels: () => labels(),
    build: n => { const t = performance.now(), s = build(n); const r = [s.nx, s.ny, s.nz, Math.round(performance.now() - t)]; s.destroy(); return r; },
    async snapshot() { // the current picture as a PNG data URL
      view.resize();
      const W = $('view').width, H = $('view').height, row = Math.ceil(W * 4 / 256) * 256, tex = dev.createTexture({ size: [W, H], format: view.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
      const buf = dev.createBuffer({ size: row * H, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), e = dev.createCommandEncoder();
      swirl(e, false); view.draw(e, picture(0), tex.createView()); e.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: row }, [W, H]); dev.queue.submit([e.finish()]);
      await buf.mapAsync(GPUMapMode.READ); const src = new Uint8Array(buf.getMappedRange()), c = document.createElement('canvas'), g = c.getContext('2d'); c.width = W; c.height = H; const im = g.createImageData(W, H), swap = view.format[0] === 'b';
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * row + x * 4, o = (y * W + x) * 4; im.data[o] = src[i + (swap ? 2 : 0)]; im.data[o + 1] = src[i + 1]; im.data[o + 2] = src[i + (swap ? 0 : 2)]; im.data[o + 3] = 255; }
      buf.destroy(); tex.destroy(); g.putImageData(im, 0, 0); drawLegend(g, W, H); return c.toDataURL('image/png');
    },
    async advance(n, per = 40, sample = 0) { S.run = false; while (looping && dirty) await pause(); for (let i = 0; i < n; i += per) { const e = dev.createCommandEncoder(); sim.step(e, per); const r = sim.force(e); if (sample && i / per % sample === 0) { sim.updateField(e); swirl(e, true); } dev.queue.submit([e.finish()]); const F = r && await r(); if (F) take(sim, F); }
      const e = dev.createCommandEncoder(); sim.updateField(e); swirl(e, false); dev.queue.submit([e.finish()]); await dev.queue.onSubmittedWorkDone(); dirty = true; readout(); } };

  // ---------- parts ----------
  function parseMesh(buf) { // sent by the add-in: 'FLW2', triangle count, how many of them (the last ones) are surfaces without thickness, positions (m), normals
    const h = new Uint32Array(buf, 0, 3); if (h[0] !== 0x32574c46) throw new Error('That is not a part file this pane can read.');
    const n = h[1] * 9; return { pos: new Float32Array(buf, 12, n), nrm: new Float32Array(buf, 12 + n * 4, n), sheets: h[2] };
  }
  function parseSTL(buf) { // millimetres, as SOLIDWORKS exports by default
    const dv = new DataView(buf), n = buf.byteLength > 84 ? dv.getUint32(80, true) : 0; let pos;
    if (n && buf.byteLength === 84 + n * 50) { pos = new Float32Array(n * 9); for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) pos[t * 9 + k] = dv.getFloat32(84 + t * 50 + 12 + k * 4, true) / 1000; }
    else { const v = [...new TextDecoder().decode(buf).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)]; if (!v.length) throw new Error('No triangles found in that file.'); pos = new Float32Array(v.length * 3); v.forEach((m, i) => { for (let k = 0; k < 3; k++) pos[i * 3 + k] = +m[k + 1] / 1000; }); }
    return { pos, nrm: null };
  }
  function flatNormals(p) {
    const n = new Float32Array(p.length);
    for (let i = 0; i < p.length; i += 9) {
      const ax = p[i+3]-p[i], ay = p[i+4]-p[i+1], az = p[i+5]-p[i+2], bx = p[i+6]-p[i], by = p[i+7]-p[i+1], bz = p[i+8]-p[i+2];
      let x = ay*bz-az*by, y = az*bx-ax*bz, z = ax*by-ay*bx; const l = Math.hypot(x, y, z) || 1; x /= l; y /= l; z /= l;
      for (let k = 0; k < 9; k += 3) { n[i+k] = x; n[i+k+1] = y; n[i+k+2] = z; }
    }
    return n;
  }
  function sample() { // a small teardrop vehicle on three wheels, about 2.4 m long, Y up, nose at -X
    const t = [], q = (a, b, c, d) => t.push(...a, ...b, ...c, ...a, ...c, ...d), M = 60, R = 48;
    const ring = i => { const s = i / M, w = 1.4845*Math.sqrt(s) - 0.63*s - 1.758*s*s + 1.4215*s**3 - 0.518*s**4, r = Math.max(0, w) * 1.72;
      return [...Array(R)].map((_, k) => { const a = 2 * Math.PI * k / R; return [2.4 * s - 1.2, 0.44 + r * 0.42 * Math.sin(a) + 0.10 * r * (Math.sin(a) > 0 ? Math.sin(a) : 0), r * 0.40 * Math.cos(a)]; }); };
    for (let i = 0; i < M; i++) { const a = ring(i), b = ring(i + 1); for (let k = 0; k < R; k++) q(a[k], a[(k+1)%R], b[(k+1)%R], b[k]); }
    const e = ring(M), m = [1.2, 0.44, 0]; for (let k = 0; k < R; k++) t.push(...e[k], ...e[(k+1)%R], ...m);
    const wheel = (x, z) => { const r = 0.24, h = 0.022, K = 40, c = [...Array(K)].map((_, k) => [x + r * Math.cos(2*Math.PI*k/K), r + r * Math.sin(2*Math.PI*k/K)]);
      for (let k = 0; k < K; k++) { const [a, b] = c[k], [d, g] = c[(k+1)%K]; q([a,b,z-h],[a,b,z+h],[d,g,z+h],[d,g,z-h].slice()); t.push(a,b,z+h, x,r,z+h, d,g,z+h, a,b,z-h, d,g,z-h, x,r,z-h); } };
    wheel(-0.55, 0.36); wheel(-0.55, -0.36); wheel(0.72, 0); 
    return { pos: new Float32Array(t), nrm: null };
  }

  // ---------- set up the box of air ----------
  const AX = { X: 0, Y: 1, Z: 2 }, vec = s => { const v = [0, 0, 0]; v[AX[s[1]]] = s[0] === '-' ? -1 : 1; return v; }, { dot, cross, norm } = Scene;
  function directions(size) {
    const up = S.up === 'auto' ? mesh.up || '+Y' : S.up; let f = S.flow;
    if (f === 'auto' || f[1] === up[1]) { const o = 'XYZ'.split('').filter(a => a !== up[1]); f = '+' + (size[AX[o[0]]] >= size[AX[o[1]]] ? o[0] : o[1]); }
    return { f, up };
  }
  function bounds(p) { const lo = [1/0, 1/0, 1/0], hi = [-1/0, -1/0, -1/0]; for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { const v = p[i + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; } return [lo, hi]; }
  function prepare() {
    const [a0, b0] = bounds(mesh.pos), { f, up } = directions(b0.map((v, k) => v - a0[k])), ex = vec(f), ez = vec(up), ey = cross(ez, ex);
    // Side wind turns the part around the vertical; nose up tips it.
    const y = S.yaw * Math.PI / 180, p = S.pitch * Math.PI / 180, cy = Math.cos(y), sy = Math.sin(y), cp = Math.cos(p), sp = Math.sin(p), T = [[cy * cp, -sy, cy * sp], [sy * cp, cy, sy * sp], [-sp, 0, cp]];
    const R = T.map(r => [0, 1, 2].map(k => r[0] * ex[k] + r[1] * ey[k] + r[2] * ez[k]));
    const map = a => { const o = new Float32Array(a.length); for (let i = 0; i < a.length; i += 3) for (let r = 0; r < 3; r++) o[i + r] = R[r][0]*a[i] + R[r][1]*a[i+1] + R[r][2]*a[i+2]; return o; };
    const pos = map(mesh.pos), [lo, hi] = bounds(pos), ext = hi.map((v, k) => v - lo[k]), c = lo.map((v, k) => (v + hi[k]) / 2);
    if (!(Math.max(...ext) > 0)) throw new Error('This part has no size yet.');
    const [L, W, H] = ext.map(v => Math.max(v, 1e-3 * Math.max(...ext))), D = Math.max(Math.sqrt(W * H), 0.5 * Math.max(W, H), 0.12 * L), q = +S.room;
    const front = (0.3 * L + 0.6 * D) * q, back = (0.5 * L + 1.5 * D) * q;
    const nrm = map(mesh.nrm || flatNormals(mesh.pos)); for (let i = nrm.length - 9 * (mesh.sheets || 0); i < nrm.length; i++) nrm[i] *= 2; // length 2 marks a surface: its colours are read on the side you look at
    geo = { pos, nrm, c, L, W, H, D: Math.sqrt(W * H), R, axis: [cy, sy, 0], box: [L + front + back, W + 3.5 * D * q, H + (S.road ? 1.75 : 3.5) * D * q], front, dir: f, up };
  }
  function build(cells) {
    const { box, L, W, H, c, front } = geo, fits = Math.cbrt(box[0] * box[1] * box[2] / cells);
    // After "Save to compare", reuse its cell size, so the grid itself does not change the drag.
    const ref = saved && saved.setup === setup() && cells === want() && Math.abs(fits / saved.dx - 1) < 0.25 ? saved : null, dx = ref ? ref.dx : fits;
    const up = (v, m) => Math.max(m * 2, Math.round(v / dx / m) * m), nx = up(box[0], 16), ny = up(box[1], 4), nz = up(box[2], 2);
    // Where the part's centre sits, in cells. On the road, the lowest point touches the top of layer 0.
    const o = [(front + L / 2) / dx, ny / 2, S.road ? 1 + H / 2 / dx : nz / 2], at = k => o[k] - c[k] / dx, n = geo.pos.length, pos = new Float32Array(n);
    if (ref) for (let k = 0; k < (S.road ? 2 : 3); k++) { const d = ref.at[k] - at(k); o[k] += d - Math.round(d); } // and the same place in the cells
    for (let i = 0; i < n; i += 3) for (let k = 0; k < 3; k++) pos[i + k] = (geo.pos[i + k] - c[k]) / dx + o[k];
    const split = n - 9 * (mesh.sheets || 0), sheet = pos.subarray(split), solid = Voxel.solidify(pos.subarray(0, split), nx, ny, nz); if (sheet.length) Voxel.addSheets(sheet, solid, nx, ny, nz); Voxel.sealCavities(solid, nx, ny, nz); outward(pos, geo.nrm, solid, nx, ny, nz, split);
    const s = new Solver.LBM(dev, kernels, nx, ny, nz, solid, S.road, bothSides(pos, split)); s.dx = dx; s.o = o; s.at = [0, 1, 2].map(at); s.pos = pos; s.split = split;
    s.box = [[o[0] - L/2/dx, o[1] - W/2/dx, o[2] - H/2/dx], [o[0] + L/2/dx, o[1] + W/2/dx, o[2] + H/2/dx]]; setAir(s); return s;
  }
  // A surface without thickness is a wall on both its sides, so the solver gets every triangle once per side.
  function bothSides(pos, split) {
    const m = pos.length - split; if (!m) return pos; const o = new Float32Array(pos.length + m); o.set(pos);
    for (let i = 0; i < m; i += 9) for (let k = 0; k < 3; k++) { o[pos.length + i + k] = pos[split + i + k]; o[pos.length + i + 3 + k] = pos[split + i + 6 + k]; o[pos.length + i + 6 + k] = pos[split + i + 3 + k]; }
    return o;
  }
  // Some files have triangles that face inwards. Turn those around, so colours are read on the air side.
  function outward(pos, nrm, solid, nx, ny, nz, end) {
    const full = (x, y, z) => { x |= 0; y |= 0; z |= 0; return x >= 0 && y >= 0 && z >= 0 && x < nx && y < ny && z < nz && solid[x + nx * (y + ny * z)]; };
    for (let i = 0; i < end; i += 9) {
      const p = [0, 1, 2].map(k => (pos[i + k] + pos[i + 3 + k] + pos[i + 6 + k]) / 3), n = norm([0, 1, 2].map(k => nrm[i + k] + nrm[i + 3 + k] + nrm[i + 6 + k]));
      if (full(p[0] + 1.6 * n[0], p[1] + 1.6 * n[1], p[2] + 1.6 * n[2]) && !full(p[0] - 1.6 * n[0], p[1] - 1.6 * n[1], p[2] - 1.6 * n[2])) for (let k = 0; k < 9; k++) nrm[i + k] = -nrm[i + k];
    }
  }
  function setAir(s) {
    const V = S.speed / 3.6, fl = FLUID[S.fluid]; s.re = V * geo.L / fl.nu;
    s.nuReal = s.U * (geo.L / s.dx) / s.re; s.nu = Math.max(s.nuFloor || 5e-4, s.nuReal); s.writeParams();
  }
  function show(s, keepCam) {
    const old = sim, was = old && old.dx; view.setPart(s.pos, geo.nrm, s.box); sim = s; if (old) steps = Math.max(1, Math.round(steps * old.n / s.n));
    if (keepCam && cam) { const r = was / s.dx; cam.dist *= r; cam.target = cam.target.map((v, k) => (v - old.o[k]) * r + s.o[k]); cam.reach = Math.hypot(s.nx, s.ny, s.nz); } else home();
    old && old.destroy(); fresh(); dirty = true;
  }
  function fresh() { drag = []; history = []; avgN = 0; wall = null; plotData = {}; sim && sim.forget(); } // start the readings again

  async function restart(keepCam) {
    if (!mesh || !dev) return; const id = ++job; note('Reading the shape…'); await pause();
    try {
      prepare(); const first = Math.min(want(), LIMIT.first);
      dev.pushErrorScope('out-of-memory'); show(build(first), keepCam); stage = first < want() ? 1 : 2;
      if (await dev.popErrorScope()) throw new Error('Not enough graphics memory. Choose fewer cells.');
      if (id !== job) return; $('empty').hidden = true; $('again').hidden = false; $('look').hidden = false; $('panel').hidden = false; note(''); labels(); loop();
    } catch (e) { note(e.message || String(e), true); }
  }
  // Coarse flow is ready: carry it over to the full grid.
  async function refine() {
    const id = job; stage = 2; await pause(); if (id !== job) return; dev.pushErrorScope('out-of-memory');
    try {
      const a = sim, b = build(want()), k = b.dx / a.dx, dim = [a.nx, a.ny, a.nz];
      b.refineFrom(a, [0, 1, 2].map(i => k / dim[i]).concat(0), [0, 1, 2].map(i => (a.o[i] - b.o[i] * k) / dim[i]).concat(0));
      const bad = await dev.popErrorScope(); if (id !== job) { b.destroy(); return; }
      if (bad) { b.destroy(); note('Kept the coarse grid: not enough graphics memory for this many cells.', true); return; }
      show(b, true);
    } catch (e) { note(e.message, true); }
  }

  // ---------- run ----------
  const pause = () => new Promise(r => setTimeout(r, 0));
  const passes = () => sim ? sim.steps * sim.U / sim.nx : 0; // how many times the air has crossed the box
  async function loop() {
    if (looping) return; looping = true; let rest = 0;
    while (sim) {
      await new Promise(r => requestAnimationFrame(r)); if (document.hidden || asleep || saving || performance.now() < rest) continue;
      const t = performance.now(); try { await frame(); const end = performance.now(); rest = !S.run ? 0 : giveWay() ? end + 400 : Math.max(t + 15, end + (end - t) * (passes() < 4 ? 0.25 : 0.7)); } catch (e) { note(e.message, true); break; }
    }
    looping = false;
  }
  function used() { // the quantities on screen now
    const u = new Set(); if (S.lines || S.dots) u.add(S.airField); if (S.slice && (S.fill || S.arrows || S.contours)) u.add(S.sliceField); if (S.iso) { u.add(S.isoField); u.add(S.isoColor); } if (S.partField) u.add(S.partField); return [...u];
  }
  function swirl(enc, count) { const u = used(); if (sim.extra && !count && !dirty && sim.steps === sim.swirlAt) return; if (u.some(f => Fields.get(f).extra) || probe) { sim.derive(enc, geo.D / sim.dx, u.includes('turb'), count); sim.swirlAt = sim.steps; } }
  function take(s, F) { // one force reading
    s.lastF = F; if (stage !== 2 || passes() <= 0.3) return; const c = F.map(v => s.coefficient(v)), [ax, ay] = geo.axis, r = [c[0] * ax + c[1] * ay, c[1] * ax - c[0] * ay, c[2]];
    const t = s.steps * s.U * s.dx / (S.speed / 3.6); history.push([t, ...r]); if (history.length > 1600) history = history.filter((_, i) => i % 2); if (passes() > 1) { drag.push(r); if (drag.length > 600) drag.shift(); }
  }
  async function frame() {
    const s = sim, go = S.run, t0 = performance.now(); if (!go && !dirty) return;
    const enc = dev.createCommandEncoder(); let read = null;
    if (go) {
      if (giveWay()) steps = 1; s.step(enc, steps); const averaging = S.avg && passes() > 1.2 && !used().includes('turb'); avgN = averaging ? avgN + 1 : 0;
      const a = averaging ? Math.max(1 / avgN, 0.004) : 1; if (a !== s.alpha) { s.alpha = a; s.writeParams(); } s.updateField(enc);
      if (frames % 3 === 0) read = s.force(enc);
    }
    swirl(enc, go && frames % 6 === 0 && passes() > 0.5); dirty = false;
    view.draw(enc, picture(go ? steps * s.U : 0)); place();
    dev.queue.submit([enc.finish()]); if (read) read().then(F => { if (F && s === sim) { if (!F.every(Number.isFinite)) return unstable(s); take(s, F); } });
    await dev.queue.onSubmittedWorkDone(); const ms = performance.now() - t0; if (s !== sim) return; // a new part arrived meanwhile
    if (go) {
      // Work hard until the flow has settled, then leave more of the GPU to SOLIDWORKS.
      const budget = passes() < 4 ? pace.busy : pace.calm; if (ms < budget * 0.9 || ms > budget * 1.35) steps = Math.max(1, Math.min(80, Math.round(steps * Math.max(0.5, Math.min(1.6, budget / ms)) + (ms < budget ? 0.5 : 0))));
      rate = rate * 0.9 + 0.1 * (s.n * steps / ms / 1e3);
      if (stage === 1 && passes() > 1.1) await refine();
    }
    if (++frames % 8 === 0 || giveWay() !== gave) { gave = giveWay(); readout(); } if (frames % 40 === 0 && go) { if (S.tab === 'results') analyse(); } if (probe && frames % 15 === 0) readProbe();
  }

  const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  const rangeOf = f => S.ranges[f] || Fields.get(f).range, mapOf = f => S.palette === 'auto' ? Fields.get(f).map : S.palette;
  const levelOf = f => f in S.level ? S.level[f] : LEVEL[f];
  function cut() { const axis = { front: 0, side: 1, top: 2 }[S.axis]; return { axis, at: view.slicePlace(sim, axis, S.at[S.axis]), field: S.sliceField, fill: S.fill, contours: S.contours, arrows: S.arrows }; }
  function picture(move) {
    cam.ortho = !S.perspective;
    return { sim, cam, move, bg: hex(S.bg), lines: S.lines, dots: S.dots, amount: S.amount, seed: S.slice ? S.seed : 'box', airField: S.airField, slice: S.slice ? cut() : null, iso: S.iso ? { field: S.isoField, level: levelOf(S.isoField), color: S.isoColor, alpha: S.isoGhost ? 0.55 : 1 } : null,
      part: { field: S.partField, brushed: S.brushed && !S.ghost, ghost: S.ghost }, ranges: Fields.list.map(f => [...rangeOf(f.id), mapOf(f.id)]) };
  }

  // Should not happen, but a wrong picture is worse than a restart.
  function unstable(s) {
    if (s.rescued) { S.run = false; labels(); return note('This shape is too rough for the solver with these cells. Try more or fewer cells.', true); }
    s.rescued = true; s.nuFloor = 4e-3; setAir(s); s.reset(); fresh(); note('The flow became unstable, so it restarted with thicker air. Treat the drag with care.', true);
  }

  // ---------- readings ----------
  function reading() {
    if (!sim || stage !== 2 || drag.length < LIMIT.readings) return null; const v = drag.slice(-400), n = v.length, avg = k => v.reduce((a, b) => a + b[k], 0) / n, m = avg(0), k = 5, b = Math.floor(n / k);
    const part = [...Array(k).keys()].map(i => v.slice(i * b, i * b + b).reduce((x, y) => x + y[0], 0) / b), sd = Math.sqrt(part.reduce((x, y) => x + (y - m) ** 2, 0) / (k - 1) / k);
    const V = S.speed / 3.6, area = sim.frontalCells * sim.dx * sim.dx, q = 0.5 * FLUID[S.fluid].rho * V * V; return { cd: m, cs: avg(1), cl: avg(2), spread: Math.max(0.01, 2 * sd / Math.abs(m)), area, cda: m * area, force: m * area * q, side: avg(1) * area * q, lift: avg(2) * area * q };
  }
  const num = v => { const a = Math.abs(v); return a === 0 ? '0' : a >= 1000 ? Math.round(v).toLocaleString('en') : v.toPrecision(a >= 100 ? 3 : 2).replace(/\.?0+e/, 'e'); };
  const setup = () => [S.fluid, want(), S.road, geo.dir, geo.up, S.speed, S.yaw, S.pitch, S.room].join();
  const unitOf = f => Fields.unit(f, { speed: S.speed, rho: FLUID[S.fluid].rho, D: geo ? geo.D : 1, units: S.units });
  const inUnit = (f, v) => num(v * unitOf(f).k);
  function readout() {
    const r = reading(), p = passes(); $('drag').textContent = r ? num(r.force) + ' N' : '–';
    $('status').textContent = !S.run ? 'Paused' : giveWay() ? 'Giving way to SOLIDWORKS' : stage === 1 ? 'Starting the flow' : p < 1 ? 'Sharpening' : p < 3 ? 'Settling' : 'Steady';
    $('status').dataset.on = S.run && p >= 3 && stage === 2 ? 1 : 0; $('cda').textContent = r ? num(r.cda) + ' m²' : '–'; $('save').disabled = !r;
    const c = $('change'); if (!saved) { c.textContent = '–'; c.className = ''; }
    else if (saved.setup !== setup()) { c.textContent = 'other settings'; c.className = 'dim'; }
    else if (r) { const d = r.cda / saved.cda - 1, // The cells themselves can move the drag by about this much, so smaller changes are not proof.
      e = Math.max(Math.hypot(r.spread, saved.spread), S.cells < 1.5 ? 0.2 : 0.1), unsure = Math.abs(d) < e;
      c.textContent = Math.abs(d) < 0.005 ? 'no change' : (d > 0 ? '+' : '−') + Math.abs(d * 100).toFixed(0) + '%' + (unsure ? ', unsure' : ''); c.className = unsure ? 'dim' : d < 0 ? 'good' : 'bad'; }
    $('tech').textContent = `${(sim.n / 1e6).toFixed(1)} million cells of ${num(sim.dx * 1000)} mm, ${Math.round(rate)} million cell updates per second`;
    if (S.tab === 'results') { table(r); if (S.plot === 'history') plot(); }
  }
  function table(r) {
    const w = wall, rows = [], V = S.speed / 3.6, share = w && w.drag ? Math.max(0, Math.min(100, 100 * w.friction / w.drag)) : null;
    if (!r) rows.push(['Waiting for the flow to settle', '']);
    else rows.push(['Drag', num(r.force) + ' N'], ...(share === null ? [] : [['Share from pressure', Math.round(100 - share) + '%'], ['Share from friction', Math.round(share) + '%']]), ['Lift (minus is downforce)', num(r.lift) + ' N'], ['Side force', num(r.side) + ' N'], ['Power to push the air', num(r.force * V) + ' W'],
      ['Cd', r.cd.toFixed(3)], ['Cl', r.cl.toFixed(3)], ['Area from the front', num(r.area) + ' m²'], ['Cd × area', num(r.cda) + ' m²'],
      ...(w ? [['Moment, nose up', num(w.moment[1]) + ' N·m'], ['Moment, nose left', num(w.moment[2]) + ' N·m'], ['Moment, roll left', num(w.moment[0]) + ' N·m']] : []), ['Steadiness', '±' + num(r.spread * 100) + '%'], ['Reynolds number', sim.re >= 1e6 ? (sim.re / 1e6).toPrecision(2) + ' million' : Math.round(sim.re).toLocaleString('en')]);
    const t = $('numbers'), same = t.rows.length === rows.length; if (!same) t.replaceChildren(...rows.map(() => { const tr = document.createElement('tr'); tr.append(document.createElement('td'), document.createElement('td')); return tr; }));
    rows.forEach((v, i) => { const c = t.rows[i].cells; for (const k of [0, 1]) if (c[k].textContent !== v[k]) c[k].textContent = v[k]; });
  }

  // Where on the part the force comes from, and values along lines.
  async function analyse(force) {
    if (busyWall || !sim || stage !== 2 || (!force && passes() < 0.8)) return; busyWall = true; const s = sim, g = geo;
    try {
      const F = await s.wallForces(); if (s !== sim) return; const { cells, normals } = s.wall, nxy = s.nx * s.ny, V = S.speed / 3.6, q = 0.5 * FLUID[S.fluid].rho * V * V, k = s.dx * s.dx * q / (0.5 * s.U * s.U), N = 40;
      const x0 = s.box[0][0], len = s.box[1][0] - x0, bins = new Float64Array(N), M = [0, 0, 0], sum = [0, 0, 0]; let pressure = 0, friction = 0; const [ax, ay] = g.axis;
      for (let i = 0, j = 0; i < cells.length; i++, j += 4) {
        const w = F[j + 3]; if (!(w > 0)) continue; const f = [F[j] / w * k, F[j + 1] / w * k, F[j + 2] / w * k], c = cells[i], x = c % s.nx + 0.5, y = ((c / s.nx) | 0) % s.ny + 0.5, z = ((c / nxy) | 0) + 0.5;
        const n = [normals[j], normals[j + 1], normals[j + 2]], fn = dot(f, n), whole = f[0] * ax + f[1] * ay, push = n[0] || n[1] || n[2] ? fn * (n[0] * ax + n[1] * ay) : whole;
        pressure += push; friction += whole - push; bins[Math.max(0, Math.min(N - 1, Math.floor((x - x0) / len * N)))] += whole;
        const m = cross([(x - s.o[0]) * s.dx, (y - s.o[1]) * s.dx, (z - s.o[2]) * s.dx], f); for (let a = 0; a < 3; a++) { M[a] += m[a]; sum[a] += f[a]; }
      }
      wall = { drag: pressure + friction, pressure, friction, moment: M, sum }; const w = len * s.dx / N, at = i => (i + 0.5) * w; let total = 0;
      plotData.length = [...bins].map((v, i) => [at(i), v / w]); plotData.build = [[0, 0], ...[...bins].map((v, i) => [(i + 1) * w, total += v])];
      // The upright plane through the middle: pressure on the top and bottom skin, and the speed behind.
      const y = Math.round(s.o[1]), P = await s.pull(s.field, [0, y, 0], [s.nx, 1, s.nz]); if (s !== sim) return; const at4 = (x, z, c) => P[(z * s.nx + x) * 4 + c], hard = (x, z) => !at4(x, z, 0) && !at4(x, z, 1) && !at4(x, z, 2), top = [], bottom = [];
      for (let x = Math.max(1, Math.floor(x0)); x < Math.min(s.nx - 1, Math.ceil(x0 + len)); x++) { let a = -1, b = -1; for (let z = 1; z < s.nz - 1; z++) if (hard(x, z)) { if (a < 0) a = z; b = z; } if (a >= 0) { const X = (x + 0.5 - x0) * s.dx; bottom.push([X, at4(x, a, 3)]); top.push([X, at4(x, b, 3)]); } }
      const back = Math.min(s.nx - 3, Math.round(s.box[1][0] + 0.25 * len)), wake = []; for (let z = 1; z < s.nz - 1; z++) wake.push([at4(back, z, 0), (z + 0.5 - s.box[0][2]) * s.dx]);
      plotData.top = top; plotData.bottom = bottom; plotData.wake = wake; plotData.back = (back + 0.5 - s.box[1][0]) * s.dx; if (S.tab === 'results') plot();
    } catch (e) { if (s === sim) console.warn(e); } finally { busyWall = false; }
  }
  const INK = { a: '#338ced', b: '#e76624', c: '#00a888', old: '#8b98a4' };
  function chart(kind) { // what the chosen chart shows, in the units on screen
    const was = saved && saved.plots || {}, two = (name, now, before, color) => [...(now ? [{ name, color, points: now }] : []), ...(before ? [{ name: 'Saved', color: INK.old, faint: true, points: before }] : [])], uc = unitOf('cp'), us = unitOf('speed'), k = (p, a, b) => p && p.map(([x, y]) => [x * a, y * b]);
    if (kind === 'history') { const r = reading(), V = S.speed / 3.6, f = sim ? sim.frontalCells * sim.dx ** 2 * 0.5 * FLUID[S.fluid].rho * V * V : 1, h = history.length > 400 ? history.filter((_, i) => i % Math.ceil(history.length / 400) === 0) : history, t0 = 0; // skip the first jolt when the grid changes
      return { x: { name: 'Time in the flow (s)' }, y: { name: 'Force (N)' }, series: [['Drag', 1, INK.a], ['Lift', 3, INK.b], ['Side', 2, INK.c]].map(([name, c, color]) => ({ name, color, points: h.map(p => [p[0] - t0, p[c] * f]) })) }; }
    if (kind === 'build') return { x: { name: 'Distance from the nose (m)' }, y: { name: 'Drag so far (N)' }, series: two('Now', plotData.build, was.build, INK.a) };
    if (kind === 'length') return { bars: true, x: { name: 'Distance from the nose (m)' }, y: { name: 'Drag per metre (N/m), minus pulls forward' }, series: two('Now', plotData.length, was.length, INK.a) };
    if (kind === 'cpline') return { x: { name: 'Distance from the nose (m)' }, y: { name: `Pressure on the middle line (${uc.name})` }, series: [{ name: 'Top', color: INK.a, points: k(plotData.top, 1, uc.k) || [] }, { name: 'Underside', color: INK.b, points: k(plotData.bottom, 1, uc.k) || [] }, ...(was.top ? [{ name: 'Saved top', color: INK.a, faint: true, points: k(was.top, 1, uc.k) }, { name: 'Saved underside', color: INK.b, faint: true, points: k(was.bottom, 1, uc.k) }] : [])] };
    return { across: true, x: { name: `Speed along the flow (${us.name})` }, y: { name: plotData.back ? `Height (m), ${num(plotData.back)} m behind the part` : 'Height (m)' }, series: two('Now', k(plotData.wake, us.k, 1), k(was.wake, us.k, 1), INK.a) };
  }
  function plot() { const c = chart(S.plot); Plots.draw($('plot'), c && c.series.some(s => s.points.length) ? c : null); }

  // ---------- reading one spot ----------
  const place3 = m => m.map((v, k) => sim.o[k] + v / sim.dx), aspect = () => $('view').clientWidth / Math.max(1, $('view').clientHeight);
  function hit(e, withSlice) { // what the pointer touches: { p, n } in cells
    const b = $('view').getBoundingClientRect(), { o, d } = Scene.ray(cam, aspect(), (e.clientX - b.left) / b.width * 2 - 1, 1 - (e.clientY - b.top) / b.height * 2), P = sim.pos; let best = 1/0, n = null, thin = false;
    for (let i = 0; i < P.length; i += 9) {
      const ax = P[i+3]-P[i], ay = P[i+4]-P[i+1], az = P[i+5]-P[i+2], bx = P[i+6]-P[i], by = P[i+7]-P[i+1], bz = P[i+8]-P[i+2], hx = d[1]*bz-d[2]*by, hy = d[2]*bx-d[0]*bz, hz = d[0]*by-d[1]*bx, det = ax*hx+ay*hy+az*hz; if (det > -1e-12 && det < 1e-12) continue;
      const sx = o[0]-P[i], sy = o[1]-P[i+1], sz = o[2]-P[i+2], u = (sx*hx+sy*hy+sz*hz)/det; if (u < 0 || u > 1) continue; const qx = sy*az-sz*ay, qy = sz*ax-sx*az, qz = sx*ay-sy*ax, v = (d[0]*qx+d[1]*qy+d[2]*qz)/det; if (v < 0 || u + v > 1) continue;
      const t = (bx*qx+by*qy+bz*qz)/det; if (t > 0 && t < best) { best = t; thin = i >= sim.split; n = [ay*bz-az*by, az*bx-ax*bz, ax*by-ay*bx]; }
    }
    if (n) { n = norm(n); if (dot(n, d) > 0) n = n.map(v => -v); }
    if (withSlice && S.slice && (S.fill || S.contours || S.arrows)) { const c = cut(), t = (c.at - o[c.axis]) / d[c.axis], p = o.map((v, k) => v + d[k] * t), N = [sim.nx, sim.ny, sim.nz]; if (t > 0 && t < best && p.every((v, k) => v > 1 && v < N[k] - 1)) return { p, n: [0, 0, 0] }; }
    return n ? { p: o.map((v, k) => v + d[k] * best), n, thin } : null;
  }
  async function readProbe() {
    if (!probe || probe.busy || !sim) return; const s = sim, q = probe, N = [s.nx, s.ny, s.nz]; q.busy = true;
    const at = async (tex, off) => { const p = place3(q.m).map((v, k) => v + q.n[k] * off), b = p.map((v, k) => Math.max(0, Math.min(N[k] - 2, Math.floor(v - 0.5)))), f = p.map((v, k) => Math.max(0, Math.min(1, v - 0.5 - b[k]))), d = await s.pull(tex, b, [2, 2, 2]);
      return [0, 1, 2, 3].map(c => { let t = 0; for (let i = 0; i < 8; i++) t += d[i * 4 + c] * (i & 1 ? f[0] : 1 - f[0]) * (i & 2 ? f[1] : 1 - f[1]) * (i & 4 ? f[2] : 1 - f[2]); return t; }); };
    try { // pressure right at the skin, the rest just outside it
      const a = await at(s.field, 2), e = s.extra ? await at(s.extra, 2) : null; if (q.n.some(v => v) && !q.thin) a[3] = (await at(s.field, 0.9))[3]; if (s !== sim || q !== probe) return;
      const sp = Math.hypot(a[0], a[1], a[2]), v = { speed: sp, u: a[0], v: a[1], w: a[2], cp: a[3], cp0: a[3] + sp * sp, ...(e ? { vortx: e[0], vort: e[1], q: e[2], turb: e[3] } : {}) }; q.v = v;
      const list = [...new Set(['speed', 'cp', ...used()])].filter(x => x in v); $('probe').lastElementChild.replaceChildren(...list.map(x => Object.assign(document.createElement('span'), { textContent: `${Fields.get(x).name} ${inUnit(x, v[x])} ${unitOf(x).name}`, style: 'display:block' }))); place();
    } catch (x) { if (s === sim) console.warn(x); } finally { q.busy = false; }
  }
  function place() { // things that follow the camera
    const b = $('probe'), c = $('view'); b.hidden = !probe || !sim; if (!b.hidden) { const [x, y, ok] = Scene.project(cam, aspect(), place3(probe.m)), px = (x + 1) / 2 * c.clientWidth; b.hidden = !ok; b.classList.toggle('left', px > c.clientWidth * 0.55); b.style.transform = `translate(${px}px,${(1 - y) / 2 * c.clientHeight}px)`; }
    if (!geo) return; const key = [...cam.x, ...cam.y].map(v => v.toFixed(3)).join() + geo.up + geo.dir; if (place.key === key) return; place.key = key;
    const R = geo.R, axes = [0, 1, 2].map(k => { const v = [R[0][k], R[1][k], R[2][k]]; return { v: [dot(v, cam.x), -dot(v, cam.y), dot(v, cam.z)], c: ['#e5484d', '#3fb950', '#4c8dff'][k], t: 'XYZ'[k] }; }).sort((a, b) => a.v[2] - b.v[2]);
    $('triad').innerHTML = axes.map(({ v, c, t }) => `<line x1="0" y1="0" x2="${(v[0] * 23).toFixed(1)}" y2="${(v[1] * 23).toFixed(1)}" stroke="${c}" stroke-width="3" stroke-linecap="round"/><text x="${(v[0] * 31).toFixed(1)}" y="${(v[1] * 31 + 4).toFixed(1)}" text-anchor="middle" fill="${c}">${t}</text>`).join('');
  }

  // ---------- what the pane shows ----------
  const optionsFor = plain => (plain ? [['', plain]] : []).concat(Fields.list.map(f => [f.id, f.name])).map(([v, t]) => new Option(t, v));
  const toLevel = (f, t) => { const [a, b] = rangeOf(f); return Fields.get(f).signed || f === 'speed' ? a + (b - a) * t : a + (b - a) * t * t; }, fromLevel = (f, v) => { const [a, b] = rangeOf(f), t = Math.max(0, Math.min(1, (v - a) / (b - a || 1))); return Fields.get(f).signed || f === 'speed' ? t : Math.sqrt(t); };
  const cellsOf = t => LIMIT.least / 1e6 * (most / (LIMIT.least / 1e6)) ** t, tOfCells = c => Math.log(c / (LIMIT.least / 1e6)) / Math.log(most / (LIMIT.least / 1e6)), nice = c => +(c < 1 ? c.toFixed(2) : c < 10 ? c.toFixed(1) : c.toFixed(0));
  function legendRows() {
    return used().map(f => { const [a, b] = rangeOf(f), u = unitOf(f), mid = f === 'speed' || f === 'u' ? 1 : a < 0 && b > 0 ? 0 : (a + b) / 2; return { f, name: Fields.get(f).name, unit: u.name, map: mapOf(f), a: num(a * u.k), b: num(b * u.k), mid: num(mid * u.k), at: (mid - a) / (b - a) }; });
  }
  function labels() {
    const set = (id, v) => { const e = $(id); if (e !== document.activeElement || e.type !== 'number') e.value = v; };
    all('[data-layer]').forEach(b => b.setAttribute('aria-pressed', !!S[b.dataset.layer])); all('[data-axis]').forEach(b => b.setAttribute('aria-pressed', b.dataset.axis === S.axis)); all('[data-tab]').forEach(b => { b.setAttribute('aria-selected', !S.folded && b.dataset.tab === S.tab); b.title = 'Click again to fold this away'; }); all('[data-page]').forEach(p => p.hidden = S.folded || p.dataset.page !== S.tab);
    all('[data-seed]').forEach(b => { b.setAttribute('aria-pressed', b.dataset.seed === (S.slice ? S.seed : 'box')); b.disabled = b.dataset.seed === 'slice' && !S.slice; }); all('[data-tick]').forEach(b => b.checked = !!S[b.dataset.tick]); all('[data-bg]').forEach(b => b.style.outline = b.dataset.bg === S.bg ? '2px solid var(--hi)' : '');
    document.querySelector('[data-tick=avg]').disabled = used().includes('turb'); $('gAir').hidden = !S.lines && !S.dots; $('gSlice').hidden = !S.slice; $('gIso').hidden = !S.iso; $('followRow').hidden = !host;
    for (const k of ['airField', 'sliceField', 'isoField', 'isoColor', 'partField', 'flow', 'up', 'fluid', 'room', 'speed', 'yaw', 'pitch', 'amount', 'palette', 'units', 'bg', 'plotOf']) set(k, k === 'plotOf' ? S.plot : S[k]); $('road').checked = S.road; $('at').value = S.at[S.axis];
    $('speedv').textContent = S.units === 'ms' ? (S.speed / 3.6).toFixed(1) + ' m/s' : S.speed + ' km/h'; $('yawv').textContent = S.yaw + '°'; $('pitchv').textContent = S.pitch + '°'; $('run').textContent = S.run ? 'Pause' : 'Run';
    set('level', fromLevel(S.isoField, levelOf(S.isoField))); $('levelv').textContent = inUnit(S.isoField, levelOf(S.isoField)) + ' ' + unitOf(S.isoField).name; cellLabel(Math.min(S.cells, most));
    if (geo) { $('flow').options[0].textContent = 'Auto (' + geo.dir + ')'; $('up').options[0].textContent = S.up === 'auto' ? 'Auto (' + geo.up + ')' : 'Auto'; }
    const list = legendRows(); $('legend').replaceChildren(...list.map(l => { const d = document.createElement('div'), b = document.createElement('div'), t = document.createElement('div'); b.className = 'bar'; b.style.background = Fields.css(l.map); t.className = 'ticks'; for (const v of [l.a, l.mid, l.b]) t.append(Object.assign(document.createElement('span'), { textContent: v })); t.children[1].style.left = l.at * 100 + '%'; t.children[1].hidden = l.at < 0.2 || l.at > 0.8; d.append(`${l.name} (${l.unit})`, b, t); return d; }));
    const r = $('rangeOf'), was = r.value, ids = used(); r.replaceChildren(...ids.map(f => new Option(Fields.get(f).name, f))); if (ids.includes(was)) r.value = was; ranges();
  }
  function ranges() { const f = $('rangeOf').value; if (!f) return; const [a, b] = rangeOf(f), u = unitOf(f); $('rangeUnit').textContent = u.name; for (const [id, v] of [['rmin', a], ['rmax', b]]) if ($(id) !== document.activeElement) $(id).value = +(v * u.k).toPrecision(3); $('rauto').disabled = !S.ranges[f]; }
  function cellLabel(c, moving) { if (!moving || moving !== 'number') $('cellsv').value = nice(c); $('cellsv').max = most; $('cells').value = tOfCells(c); $('cellinfo').textContent = (geo ? `Cells of about ${num(Math.cbrt(geo.box[0] * geo.box[1] * geo.box[2] / (c * 1e6)) * 1000)} mm, ` : '') + `about ${c * 0.2 < 1 ? num(c * 200) + ' MB' : num(c * 0.2) + ' GB'} of graphics memory. More cells are more accurate and slower.`; }
  function note(t, bad) { const n = $('note'); n.textContent = t; n.hidden = !t; n.className = bad ? 'bad' : ''; }
  function drawLegend(g, W, H) { // the same legend, drawn into saved pictures
    const k = Math.min(2, window.devicePixelRatio || 1), list = legendRows(), w = 186 * k, row = 42 * k; if (!list.length) return; let y = H - list.length * row - 14 * k; g.fillStyle = 'rgba(19,23,28,.82)'; g.fillRect(8 * k, y - 4 * k, w, list.length * row + 8 * k); g.font = `${11 * k}px "Segoe UI",sans-serif`;
    for (const l of list) { const x = 16 * k, bw = w - 16 * k, gr = g.createLinearGradient(x, 0, x + bw, 0); Fields.maps[l.map].forEach(([t, h]) => gr.addColorStop(t, '#' + h)); g.fillStyle = '#c4ced6'; g.textAlign = 'left'; g.fillText(`${l.name} (${l.unit})`, x, y + 11 * k); g.fillStyle = gr; g.fillRect(x, y + 16 * k, bw, 6 * k); g.fillStyle = '#c4ced6'; g.fillText(l.a, x, y + 34 * k); g.textAlign = 'center'; if (l.at >= 0.2 && l.at <= 0.8) g.fillText(l.mid, x + bw * l.at, y + 34 * k); g.textAlign = 'right'; g.fillText(l.b, x + bw, y + 34 * k); y += row; }
  }

  // ---------- view, as in SOLIDWORKS ----------
  const centre = () => sim.o.slice();
  function home() { cam = { reach: 1 }; look('start'); }
  function fit() { const e = Math.max(geo.L, geo.W * 1.2, geo.H * 1.6) / sim.dx; cam.target = centre(); if (cam.start) cam.target[0] += 0.08 * geo.L / sim.dx; cam.dist = e * 1.8; cam.reach = Math.hypot(sim.nx, sim.ny, sim.nz); dirty = true; }
  function look(name) {
    const m = v => geo.R.map(r => dot(r, v)), up = vec(geo.up), right = geo.up[1] === 'X' ? [0, 1, 0] : [1, 0, 0], out = cross(right, up), neg = v => v.map(a => -a); let y, z; cam.start = name === 'start';
    if (name === 'start') { z = [Math.cos(0.32) * Math.cos(-2.2), Math.cos(0.32) * Math.sin(-2.2), Math.sin(0.32)]; y = [0, 0, 1]; }
    else { const [Y, Z] = { front: [up, out], back: [up, neg(out)], right: [up, right], left: [up, neg(right)], top: [neg(out), up], bottom: [out, neg(up)], iso: [up, [0, 1, 2].map(i => right[i] + up[i] + out[i])] }[name]; y = m(Y); z = m(Z); }
    cam.z = norm(z); cam.x = norm(cross(y, cam.z)); cam.y = cross(cam.z, cam.x); fit();
  }
  function follow(a) { // the same angle as the SOLIDWORKS window. a: where X, Y and Z point on the screen
    if (!geo || !cam) return; const m = v => geo.R.map(r => dot(r, v)); cam.z = norm(m([a[2], a[5], a[8]])); cam.x = norm(cross(m([a[1], a[4], a[7]]), cam.z)); cam.y = cross(cam.z, cam.x); dirty = true;
  }
  const turnPoint = () => pivot ? place3(pivot) : centre();
  function rotate(dx, dy) { const p = turnPoint(); Scene.turn(cam, cam.y, -dx, p); Scene.turn(cam, cam.x, -dy, p); dirty = true; }
  function roll(a) { Scene.turn(cam, cam.z, a, turnPoint()); dirty = true; }
  function pan(dx, dy) { const k = Scene.matrix(cam, aspect()).pixel / $('view').clientHeight; cam.target = cam.target.map((v, i) => v - cam.x[i] * dx * k + cam.y[i] * dy * k); dirty = true; }
  function zoom(s, e) { // about the pointer, or about the middle of the view
    const c = $('view'), b = c.getBoundingClientRect(), k = Scene.matrix(cam, aspect()).pixel / c.clientHeight, dx = e ? e.clientX - b.left - b.width / 2 : 0, dy = e ? e.clientY - b.top - b.height / 2 : 0; s = Math.max(0.02 * geo.L / sim.dx / cam.dist, Math.min(12 * cam.reach / cam.dist, s));
    cam.target = cam.target.map((v, i) => v + (cam.x[i] * dx - cam.y[i] * dy) * k * (1 - s)); cam.dist *= s; dirty = true;
  }

  // ---------- saving ----------
  function save(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
  const title = () => ($('name').textContent || 'part').replace(/\.(sldprt|sldasm)$/i, '').replace(/[^\p{L}\p{N}_ .-]/gu, '');
  function csv() {
    const r = reading(), out = [['Flow Pane', $('name').textContent], ['Speed (km/h)', S.speed], ['Fluid', S.fluid], ['Side wind (deg)', S.yaw], ['Nose up (deg)', S.pitch], ['Moving road', S.road ? 'yes' : 'no'], ['Cells', sim.n], ['Cell size (mm)', sim.dx * 1000], ['Reynolds number', sim.re]];
    if (r) out.push(['Drag (N)', r.force], ['Lift (N)', r.lift], ['Side force (N)', r.side], ['Cd', r.cd], ['Cl', r.cl], ['Area from the front (m2)', r.area], ['Cd x area (m2)', r.cda], ['Spread (+-%)', r.spread * 100]); if (wall) out.push(['Drag from pressure (N)', wall.pressure], ['Drag from friction (N)', wall.friction], ['Moment nose up (N m)', wall.moment[1]], ['Moment nose left (N m)', wall.moment[2]], ['Moment roll left (N m)', wall.moment[0]]);
    for (const o of $('plotOf').options) { const c = chart(o.value); if (!c || !c.series.some(s => s.points.length)) continue; out.push([], [o.textContent]); for (const s of c.series) { out.push([s.name], [c.x.name, c.y.name], ...s.points); } }
    return '\ufeff' + out.map(l => l.map(v => { const t = typeof v === 'number' ? String(+v.toPrecision(6)) : String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; }).join(',')).join('\r\n');
  }
  async function vtk() { // the whole flow for ParaView: metres from the part's centre, x along the flow, z up
    const s = sim, V = S.speed / 3.6, q = 0.5 * FLUID[S.fluid].rho * V * V, k = s.n > 9e6 ? 2 : 1, X = Math.floor(s.nx / k), Y = Math.floor(s.ny / k), Z = Math.floor(s.nz / k), h = s.dx * k, big = f => { const b = new Uint8Array(f.buffer); for (let i = 0; i < b.length; i += 4) { const a = b[i], c = b[i + 1]; b[i] = b[i + 3]; b[i + 1] = b[i + 2]; b[i + 2] = c; b[i + 3] = a; } return b; }, P = [], U = [];
    for (let z = 0; z < Z; z++) { const d = await s.pull(s.field, [0, 0, z * k], [s.nx, s.ny, 1]), p = new Float32Array(X * Y), u = new Float32Array(X * Y * 3); for (let y = 0, o = 0; y < Y; y++) for (let x = 0; x < X; x++, o++) { const i = (y * k * s.nx + x * k) * 4; p[o] = d[i + 3] * q; u[o * 3] = d[i] * V; u[o * 3 + 1] = d[i + 1] * V; u[o * 3 + 2] = d[i + 2] * V; } P.push(big(p)); U.push(big(u)); if (z % 16 === 0) note(`Saving the 3D data, ${Math.round(z / Z * 100)}%…`); }
    note(''); const O = s.o.map(v => (0.5 - v) * s.dx);
    return new Blob([`# vtk DataFile Version 3.0\nFlow Pane ${S.speed} km/h\nBINARY\nDATASET STRUCTURED_POINTS\nDIMENSIONS ${X} ${Y} ${Z}\nORIGIN ${O.join(' ')}\nSPACING ${h} ${h} ${h}\nPOINT_DATA ${X * Y * Z}\nSCALARS pressure float 1\nLOOKUP_TABLE default\n`, ...P, '\nVECTORS velocity float\n', ...U, '\n']);
  }
  function record() {
    const b = $('film'); if (film) { film.stop(); return; } const type = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm'].find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)); if (!type) return note('This browser cannot record video.', true);
    const parts = [], name = title(); film = new MediaRecorder($('view').captureStream(30), { mimeType: type, videoBitsPerSecond: 12e6 }); film.ondataavailable = e => e.data.size && parts.push(e.data); film.onstop = () => { film = null; b.textContent = 'Record video'; b.setAttribute('aria-pressed', false); if (parts.length) save(new Blob(parts, { type }), `flow ${name}.${type.includes('mp4') ? 'mp4' : 'webm'}`); }; film.start(500); b.textContent = 'Stop recording'; b.setAttribute('aria-pressed', true);
  }

  // ---------- controls ----------
  const on = (id, ev, f) => $(id).addEventListener(ev, f);
  function wire() {
    all('[data-fields]').forEach(s => s.append(...optionsFor(s.dataset.fields))); const redraw = () => { dirty = true; labels(); keep(); };
    all('[data-layer]').forEach(b => b.onclick = () => { S[b.dataset.layer] = !S[b.dataset.layer]; view && (view.freshDots = true); redraw(); }); all('[data-axis]').forEach(b => b.onclick = () => { S.axis = b.dataset.axis; redraw(); }); all('[data-seed]').forEach(b => b.onclick = () => { S.seed = b.dataset.seed; view && (view.freshDots = true); redraw(); });
    all('[data-tick]').forEach(b => b.onchange = () => { S[b.dataset.tick] = b.checked; if (b.dataset.tick === 'avg') avgN = 0; if (b.dataset.tick === 'follow' && host) host.postMessage('follow ' + (b.checked ? 1 : 0)); redraw(); }); all('[data-tab]').forEach(b => b.onclick = () => { S.folded = !S.folded && S.tab === b.dataset.tab; S.tab = b.dataset.tab; dirty = true; labels(); keep(); if (sim) readout(); if (S.tab === 'results') { plot(); analyse(); } }); all('[data-bg]').forEach(b => b.onclick = () => { S.bg = b.dataset.bg; redraw(); });
    for (const k of ['airField', 'sliceField', 'isoField', 'isoColor', 'partField', 'palette', 'units']) on(k, 'change', e => { S[k] = e.target.value; redraw(); if (k === 'units' && S.tab === 'results') plot(); }); on('bg', 'input', e => { S.bg = e.target.value; redraw(); });
    on('amount', 'input', e => { S.amount = +e.target.value; dirty = true; keep(); }); on('at', 'input', e => { S.at[S.axis] = +e.target.value; dirty = true; keep(); }); on('level', 'input', e => { S.level[S.isoField] = toLevel(S.isoField, +e.target.value); redraw(); });
    on('rangeOf', 'change', ranges); for (const id of ['rmin', 'rmax']) on(id, 'change', () => { const f = $('rangeOf').value, k = unitOf(f).k, a = +$('rmin').value / k, b = +$('rmax').value / k; if (b > a) { S.ranges[f] = [a, b]; redraw(); } }); on('rauto', 'click', () => { delete S.ranges[$('rangeOf').value]; redraw(); });
    on('speed', 'input', e => { S.speed = +e.target.value; if (sim) { setAir(sim); fresh(); } redraw(); }); on('fluid', 'change', e => { S.fluid = e.target.value; if (sim) { setAir(sim); fresh(); } redraw(); });
    on('cells', 'input', e => cellLabel(cellsOf(+e.target.value))); const cells = c => { if (!(c > 0)) return labels(); S.cells = nice(Math.max(LIMIT.least / 1e6, Math.min(most, c))); keep(); restart(true); }; on('cells', 'change', e => cells(cellsOf(+e.target.value))); on('cellsv', 'change', e => cells(+e.target.value)); on('cellsv', 'input', e => +e.target.value > 0 && cellLabel(Math.min(most, +e.target.value), 'number'));
    for (const k of ['flow', 'up', 'room']) on(k, 'change', e => { S[k] = e.target.value; keep(); restart(k === 'room'); }); for (const k of ['yaw', 'pitch']) { on(k, 'input', e => { $(k + 'v').textContent = e.target.value + '°'; }); on(k, 'change', e => { S[k] = +e.target.value; keep(); restart(true); }); } on('road', 'change', e => { S.road = e.target.checked; keep(); restart(true); });
    on('run', 'click', () => { S.run = !S.run; dirty = true; labels(); readout(); }); on('save', 'click', async () => { const r = reading(); if (!r) return; saved = { ...r, setup: setup(), dx: sim.dx, at: sim.at }; readout(); await analyse(true); if (saved) saved.plots = { ...plotData }; plot(); });
    on('again', 'click', () => host ? host.postMessage('refresh') : $('file').click()); if (!host) { $('again').textContent = 'Open STL'; $('again').title = 'Open another STL file'; } on('pop', 'click', () => host && host.postMessage('popout')); $('pop').hidden = !host; $('again').hidden = !host; $('look').hidden = true;
    on('look', 'change', e => { const v = e.target.value; e.target.value = ''; if (!sim || !v) return; v === 'fit' ? (cam.start = false, fit()) : look(v); $('view').focus(); }); on('plotOf', 'change', e => { S.plot = e.target.value; keep(); plot(); analyse(); });
    on('shot', 'click', async () => { if (sim) save(await (await fetch(await state.snapshot())).blob(), `flow ${title()}.png`); }); on('csv', 'click', async () => { if (sim) { await analyse(true); save(new Blob([csv()], { type: 'text/csv' }), `flow ${title()}.csv`); } }); on('vtk', 'click', async () => { if (!sim || saving) return; saving = true; try { save(await vtk(), `flow ${title()}.vtk`); } catch (e) { note(e.message, true); } finally { saving = false; } }); on('film', 'click', record);
    on('sample', 'click', () => load(sample(), 'Sample car')); pointer();
    addEventListener('resize', () => { dirty = true; if (S.tab === 'results') plot(); }); addEventListener('dragover', e => e.preventDefault());
    const take = async f => { if (!f) return; try { load(parseSTL(await f.arrayBuffer()), f.name.replace(/\.stl$/i, '')); } catch (x) { note(x.message, true); } };
    addEventListener('drop', e => { e.preventDefault(); take(e.dataTransfer.files[0]); }); on('file', 'change', e => { take(e.target.files[0]); e.target.value = ''; });
    on('open', 'click', () => $('file').click()); $('open').hidden = !!host; if (window.self !== window.top) document.querySelector('.btns').hidden = true; // an embedded page may not save files
    if (host) host.addEventListener('message', async e => { const m = e.data;
      if (m.type === 'beat') { beat = performance.now(); return; } if (m.type === 'busy') note('Reading ' + m.name + '…'); else if (m.type === 'sleep') { asleep = m.on; dirty = true; } else if (m.type === 'error') note(m.text, true);
      else if (m.type === 'prefs') { S.reverse = m.reverse; if (m.arrow > 0) arrowStep = m.arrow; labels(); } else if (m.type === 'view') { if (S.follow) follow(m.m); }
      else if (m.type === 'none') { job++; const s = sim; sim = null; mesh = null; probe = null; s && setTimeout(() => s.destroy(), 500); $('probe').hidden = true; $('empty').hidden = false; $('panel').hidden = true; $('look').hidden = true; $('name').textContent = ''; note(''); }
      else if (m.type === 'mesh') { try { const r = await fetch(m.url, { cache: 'no-store' }); await load(Object.assign(parseMesh(await r.arrayBuffer()), { up: m.up }), m.name, m.keep); if (m.warn) note(m.warn, true); if (S.follow) host.postMessage('follow 1'); } catch (x) { note(x.message, true); } } });
  }
  function pointer() {
    const c = $('view'); let hold = null, last = 0;
    c.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); }); // no autoscroll
    c.addEventListener('pointerdown', e => { if (!cam || !sim) return; c.focus({ preventScroll: true }); hold = { x: e.clientX, y: e.clientY, b: e.button, moved: 0 }; c.setPointerCapture(e.pointerId); });
    c.addEventListener('pointermove', e => { if (!hold || !sim) return; const dx = e.clientX - hold.x, dy = e.clientY - hold.y; hold.moved += Math.abs(dx) + Math.abs(dy); if (hold.moved < 4) return; hold.x = e.clientX; hold.y = e.clientY; c.classList.add('turning');
      if (e.ctrlKey || hold.b === 2) pan(dx, dy); else if (e.shiftKey) zoom(Math.exp(dy * 0.006)); else if (e.altKey) roll(dx * 0.008); else rotate(dx * 0.008, dy * 0.008); });
    const end = e => { const h = hold; hold = null; c.classList.remove('turning'); if (!h || !sim || h.moved >= 4 || e.type !== 'pointerup') return;
      if (h.b === 1) { const now = performance.now(); if (now - last < 350) { cam.start = false; fit(); pivot = null; last = 0; return; } last = now; const t = hit(e); pivot = t ? t.p.map((v, k) => (v - sim.o[k]) * sim.dx) : null; if (t) flash(e); }
      else if (h.b === 0) { const t = hit(e, true); probe = t ? { m: t.p.map((v, k) => (v - sim.o[k]) * sim.dx), n: t.n, thin: t.thin } : null; $('probe').lastElementChild.textContent = '…'; dirty = true; if (probe) setTimeout(readProbe, 60); place(); } };
    c.addEventListener('pointerup', end); c.addEventListener('pointercancel', end); c.addEventListener('contextmenu', e => e.preventDefault()); c.addEventListener('auxclick', e => e.preventDefault());
    c.addEventListener('wheel', e => { e.preventDefault(); if (cam && sim) zoom(Math.exp((S.reverse ? 1 : -1) * Math.max(-150, Math.min(150, e.deltaY)) * 0.0015), e); }, { passive: false });
    c.addEventListener('keydown', e => { if (!cam || !sim) return; const k = e.key, step = (e.shiftKey ? 90 : arrowStep) * Math.PI / 180, A = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[k];
      if (A) { if (e.ctrlKey) pan(A[0] * 30, A[1] * 30); else if (e.altKey) A[0] && roll(A[0] * step); else rotate(A[0] * step, A[1] * step); }
      else if (e.ctrlKey && k >= '1' && k <= '7') look(['front', 'back', 'left', 'right', 'top', 'bottom', 'iso'][k - 1]); else if (k === 'f' || k === 'F') { cam.start = false; fit(); } else if (k === 'z') zoom(1.25); else if (k === 'Z') zoom(0.8); else if (k === 'Escape') { probe = null; dirty = true; place(); } else return; e.preventDefault(); });
  }
  function flash(e) { const d = document.createElement('i'), b = $('stage').getBoundingClientRect(); d.style.cssText = `position:absolute;left:${e.clientX - b.left - 6}px;top:${e.clientY - b.top - 6}px;width:12px;height:12px;border-radius:50%;border:2px solid var(--hi);pointer-events:none`; $('stage').append(d); setTimeout(() => d.remove(), 700); }
  async function load(m, name, keepCam) { mesh = m; $('name').textContent = name; if (!keepCam) { probe = null; pivot = null; } await restart(keepCam && !!sim); }

  async function start() {
    wire(); labels(); $('hint').textContent = host ? 'Open a part or assembly and the air starts moving around it.' : 'Drop an STL file here to see the air move around it.';
    if (!navigator.gpu) return note('This computer does not offer WebGPU here. Update the graphics driver and Microsoft Edge, then reopen this pane.', true);
    const ad = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); if (!ad) return note('No graphics card was found for the simulation. Update the graphics driver.', true);
    const l = ad.limits; dev = await ad.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: l.maxStorageBufferBindingSize, maxBufferSize: l.maxBufferSize } });
    most = Math.min(40, Math.floor(Math.min(l.maxStorageBufferBindingSize, l.maxBufferSize) / 76 * 0.95 / 1e5) / 10); labels();
    dev.lost.then(i => { if (i.reason !== 'destroyed') { sim = null; note('The graphics card reset. Reloading…', true); setTimeout(() => location.reload(), 1500); } });
    dev.addEventListener('uncapturederror', e => { console.error(e.error.message); note('Graphics error: ' + e.error.message.slice(0, 140), true); });
    kernels = await Solver.LBM.kernels(dev); view = await Scene.View.create(dev, $('view'), navigator.gpu.getPreferredCanvasFormat()); state.ready = true;
    if (host) host.postMessage('ready'); if (mesh) restart();
  }
  start().catch(e => note(e.message || String(e), true));
})();
