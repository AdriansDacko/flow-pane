// Draws the part, smoke lines, particles, slice, arrows, iso-surface and road.
'use strict';
const Scene = (() => {
  const U = `
struct View { vp:mat4x4f, inv:mat4x4f, eye:vec4f, toward:vec4f, dim:vec4f, seed:vec4f, screen:vec4f, opt:vec4f, slice:vec4f, look:vec4f, iso:vec4f, flag:vec4f, arrow:vec4f, range:array<vec4f, ${Fields.list.length}> };
@group(0) @binding(0) var<uniform> V : View;
@group(0) @binding(1) var field : texture_3d<f32>;
@group(0) @binding(2) var smp : sampler;
fn air(p:vec3f) -> vec4f { return textureSampleLevel(field, smp, p / V.dim.xyz, 0.0); }
`;
  const PTS = 220, MAX_LINES = 900, MAX_DOTS = 40000;
  const LINES = U + `
@group(0) @binding(3) var<storage, read_write> pts : array<vec4f>;
@compute @workgroup_size(16)
fn main(@builtin(global_invocation_id) g:vec3u) {
  let nl = u32(V.opt.z); let nw = u32(V.opt.w); if (g.x >= nl) { return; }
  let cy = f32(g.x % nw); let row = g.x / nw; let rows = f32(nl / nw);
  let fy = (cy + 0.5 + 0.25 * f32(row % 2u)) / f32(nw); let fz = (f32(row) + 0.5) / rows;
  var p = vec3f(V.look.w, V.seed.x + (fy - 0.5) * V.seed.z, V.seed.y + (fz - 0.5) * V.seed.w);
  let h = (V.dim.x - V.look.w) * 1.06 / ${PTS}.0; var alive = true;
  for (var i = 0u; i < ${PTS}u; i++) {
    let a = air(p); let s = length(a.xyz);
    if (alive && (s < 0.02 || p.x > V.dim.x - 1.0 || p.y < 1.0 || p.z < 1.0 || p.y > V.dim.y - 1.0 || p.z > V.dim.z - 1.0)) { alive = false; }
    pts[g.x * ${PTS}u + i] = vec4f(p, select(-1.0, s, alive));
    if (alive) { let k = a.xyz / max(s, 0.25); let b = air(p + k * h * 0.5).xyz; p += b / max(length(b), 0.25) * h; }
  }
}`;
  const DOTS = U + `
@group(0) @binding(3) var<storage, read_write> pts : array<vec4f>;
fn rnd(s:ptr<function,u32>) -> f32 { *s = *s * 747796405u + 2891336453u; let w = ((*s >> ((*s >> 28u) + 4u)) ^ *s) * 277803737u; return f32((w >> 22u) ^ w) / 4294967295.0; }
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) g:vec3u) {
  if (g.x >= arrayLength(&pts)) { return; }
  var q = pts[g.x]; var s = g.x * 1973u + bitcast<u32>(V.screen.z) * 9277u;
  let a = air(q.xyz); q = vec4f(q.xyz + a.xyz * V.screen.w, q.w - 1.0);
  let fresh = V.opt.y > 0.5;
  if (fresh) { // scatter over the whole box, but not inside the part, or they would all restart at the front together
    for (var i = 0; i < 6; i++) {
      q = vec4f(V.look.w + rnd(&s) * (V.dim.x - V.look.w), V.seed.x + (rnd(&s) - 0.5) * V.seed.z, V.seed.y + (rnd(&s) - 0.5) * V.seed.w, 80.0 + rnd(&s) * 500.0);
      if (length(air(q.xyz).xyz) > 0.05) { break; }
    }
  } else if (q.w < 0.0 || q.x > V.dim.x - 2.0 || q.z < 1.0 || length(a.xyz) < 0.01) {
    q = vec4f(V.look.w + select(rnd(&s) * 3.0, rnd(&s) * (V.dim.x - V.look.w), rnd(&s) < 0.25), V.seed.x + (rnd(&s) - 0.5) * V.seed.z, V.seed.y + (rnd(&s) - 0.5) * V.seed.w, 80.0 + rnd(&s) * 500.0);
  }
  pts[g.x] = q;
}`;
  const DRAW = U + `
@group(0) @binding(3) var<storage, read> pts : array<vec4f>;
@group(0) @binding(4) var extra : texture_3d<f32>;
@group(0) @binding(5) var ramps : texture_2d<f32>;
` + Fields.WGSL + `
fn facing(p:vec3f) -> vec3f { return select(normalize(V.eye.xyz - p), V.toward.xyz, V.toward.w > 0.5); }
fn still(p:vec3f) -> f32 { // how much of this spot lies inside the part
  let q = p - 0.5; let b = floor(q); let f = q - b; var s = 0.0;
  for (var i = 0; i < 8; i++) { let o = vec3i(i & 1, (i >> 1) & 1, i >> 2); let t = textureLoad(field, clamp(vec3i(b) + o, vec3i(0), vec3i(V.dim.xyz) - 1), 0).xyz;
    if (all(t == vec3f(0.0))) { let w = mix(1.0 - f, f, vec3f(o)); s += w.x * w.y * w.z; } }
  return s;
}
struct Ribbon { @builtin(position) pos:vec4f, @location(0) color:vec3f, @location(1) along:f32, @location(2) side:f32, @location(3) fade:f32 };
fn ribbon(a:vec3f, b:vec3f, w:f32, k:u32) -> vec4f {
  let q = array<vec2f, 6>(vec2f(0,-1), vec2f(1,-1), vec2f(1,1), vec2f(0,-1), vec2f(1,1), vec2f(0,1))[k];
  let A = V.vp * vec4f(a, 1.0); let B = V.vp * vec4f(b, 1.0);
  var d = (B.xy / B.w - A.xy / A.w) * V.screen.xy; let L = length(d); d = select(vec2f(1.0, 0.0), d / L, L > 1e-5);
  let c = mix(A, B, q.x); return vec4f(c.xy + vec2f(-d.y, d.x) * q.y * w / V.screen.xy * c.w, c.zw);
}
const SIDE = array<f32, 6>(-1.0, -1.0, 1.0, -1.0, 1.0, 1.0);
const END = array<u32, 6>(0u, 1u, 1u, 0u, 1u, 0u);
fn thread(p:vec3f) -> vec3f { let id = i32(V.flag.w); return paint(id, scalar(id, p)); }
// Pressure is carried into the wall, the rest is read just outside it. A thin surface holds the mix of both its sides, so there everything is read outside.
fn skin(id:i32, p:vec3f, n:vec3f, thin:bool) -> vec3f { return paint(id, scalar(id, p + n * select(2.0, 0.9, id == 4 && !thin))); }
fn tube(c:vec3f, side:f32) -> vec3f { return c * mix(1.0, select(0.75, 0.30, V.look.z > 0.5), side * side); } // darker edges, so pale lines still show on a light background
@vertex fn lineV(@builtin(vertex_index) v:u32, @builtin(instance_index) n:u32) -> Ribbon {
  let line = n / ${PTS - 1}u; let s = n % ${PTS - 1}u; let i = line * ${PTS}u + s;
  let a = pts[i]; let b = pts[i + 1u]; var o : Ribbon;
  if (a.w < 0.0 || b.w < 0.0) { o.pos = vec4f(2.0, 2.0, 2.0, 1.0); return o; }
  o.pos = ribbon(a.xyz, b.xyz, V.opt.x, v); let e = END[v];
  o.color = thread(select(a.xyz, b.xyz, e == 1u)); o.along = f32(s + e) + f32((line * 37u) % 41u); o.side = SIDE[v];
  o.fade = smoothstep(0.0, 14.0, f32(s + e)) * (1.0 - smoothstep(${PTS - 30}.0, ${PTS}.0, f32(s + e))); return o;
}
@fragment fn lineF(i:Ribbon) -> @location(0) vec4f {
  let pulse = 0.5 + 0.5 * sin(i.along * 0.32 - V.slice.w); let edge = 1.0 - smoothstep(select(0.5, 0.8, V.look.z > 0.5), 1.0, abs(i.side));
  return vec4f(tube(i.color, i.side), i.fade * edge * (0.5 + 0.5 * pulse * pulse));
}
@vertex fn dotV(@builtin(vertex_index) v:u32, @builtin(instance_index) n:u32) -> Ribbon {
  let q = pts[n]; let a = air(q.xyz).xyz; var o : Ribbon; o.pos = ribbon(q.xyz - a * V.dim.x * 0.012, q.xyz, V.opt.x, v);
  o.color = thread(q.xyz); o.side = SIDE[v]; o.along = f32(END[v]); o.fade = smoothstep(0.0, 40.0, q.w); return o;
}
@fragment fn dotF(i:Ribbon) -> @location(0) vec4f { return vec4f(tube(i.color, i.side), i.fade * i.along * 0.85 * (1.0 - smoothstep(0.5, 1.0, abs(i.side)))); }

struct Skin { @builtin(position) pos:vec4f, @location(0) p:vec3f, @location(1) n:vec3f };
@vertex fn bodyV(@location(0) p:vec3f, @location(1) n:vec3f) -> Skin { var o:Skin; o.pos = V.vp * vec4f(p, 1.0); o.p = p; o.n = n; return o; }
fn light(n:vec3f, e:vec3f) -> f32 { return 0.5 + 0.28 * n.z + 0.3 * max(dot(n, normalize(e + vec3f(0.0, 0.0, 0.6))), 0.0); }
fn grain(p:vec3f) -> f32 { var q = vec3u(vec3i(floor(p)) + 32768); q = q * 1664525u + 1013904223u; q.x += q.y * q.z; q.y += q.z * q.x; q.z += q.x * q.y; q = q ^ (q >> vec3u(16u)); q.x += q.y * q.z; return f32(q.x & 0xffffu) / 65535.0; }
fn brushed(p:vec3f, n:vec3f) -> f32 { // noise smeared along the air that touches the surface, like oil paint in a wind tunnel
  let size = max(V.dim.w * 1.7, 0.05); let h = size * 0.9; var s = grain(p / size); var w = 1.0;
  for (var d = -1.0; d < 2.0; d += 2.0) { var q = p;
    for (var i = 0; i < 11; i++) { let a = air(q + n * 2.0).xyz; let t = a - dot(a, n) * n; let l = length(t); if (l < 1e-4) { break; } q += t / l * h * d; s += grain(q / size); w += 1.0; } }
  return smoothstep(0.32, 0.68, s / w);
}
@fragment fn bodyF(i:Skin) -> @location(0) vec4f {
  let e = facing(i.p); let own = normalize(i.n); var n = own; if (dot(n, e) < 0.0) { n = -n; }
  var base = vec3f(0.70, 0.73, 0.76); let id = i32(V.look.x);
  let thin = length(i.n) > 1.5; let out = select(own, n, thin); // a surface body has air on both sides: read the side in view
  if (id >= 0) { base = skin(id, i.p, out, thin); }
  if (V.look.y > 0.5) { base *= mix(0.42, 1.12, brushed(i.p, out)); }
  return vec4f(base * light(n, e) + 0.10 * pow(max(dot(n, e), 0.0), 24.0), 1.0);
}
@fragment fn ghostF(i:Skin) -> @location(0) vec4f {
  let e = facing(i.p); let k = 1.0 - abs(dot(normalize(i.n), e)); let id = i32(V.look.x); var base = mix(vec3f(0.78, 0.82, 0.86), vec3f(0.18, 0.22, 0.26), V.look.z);
  let own = normalize(i.n); let thin = length(i.n) > 1.5; if (id >= 0) { base = skin(id, i.p, select(own, own * sign(dot(own, e)), thin), thin); } return vec4f(base, 0.07 + 0.5 * k * k);
}
struct Flat { @builtin(position) pos:vec4f, @location(0) p:vec3f };
const Q = array<vec2f, 6>(vec2f(0,0), vec2f(1,0), vec2f(1,1), vec2f(0,0), vec2f(1,1), vec2f(0,1));
fn onSlice(q:vec2f) -> vec3f { let k = V.slice.y; if (V.slice.x < 0.5) { return vec3f(k, q); } if (V.slice.x < 1.5) { return vec3f(q.x, k, q.y); } return vec3f(q, k); }
fn sliceSize() -> vec2f { let d = V.dim; if (V.slice.x < 0.5) { return d.yz; } if (V.slice.x < 1.5) { return d.xz; } return d.xy; }
@vertex fn sliceV(@builtin(vertex_index) v:u32) -> Flat { var o:Flat; o.p = onSlice(max(Q[v] * sliceSize(), vec2f(1.0))); o.pos = V.vp * vec4f(o.p, 1.0); return o; }
@fragment fn sliceF(i:Flat) -> @location(0) vec4f {
  let id = i32(V.slice.z); let x = scalar(id, i.p); let t = (x - V.range[id].x) * V.range[id].y * 20.0; let w = fwidth(t); let open = 1.0 - smoothstep(0.35, 0.65, still(i.p));
  var c = paint(id, x); var a = 0.94 * V.flag.x;
  if (V.flag.y > 0.5) { let l = (1.0 - smoothstep(0.6, 1.5, abs(fract(t - 0.5) - 0.5) / max(w, 1e-5))) * (1.0 - smoothstep(0.35, 0.8, w)) * select(0.0, 1.0, t > -0.5 && t < 20.5);
    c = mix(c, select(c, vec3f(0.05, 0.07, 0.09), a > 0.0), l * 0.65); a = max(a, l * 0.9); }
  return vec4f(c, a * open);
}
struct Arrow { @builtin(position) pos:vec4f, @location(0) color:vec3f };
@vertex fn arrowV(@builtin(vertex_index) v:u32, @builtin(instance_index) n:u32) -> Arrow {
  let g = V.arrow.x; let cols = u32(V.arrow.y); let p = onSlice((vec2f(f32(n % cols), f32(n / cols)) + 0.5) * g); var o:Arrow; o.pos = vec4f(2.0, 2.0, 2.0, 1.0);
  let k = onSlice(vec2f(0.0)) / max(V.slice.y, 1e-3); var a = air(p).xyz; a -= k * dot(a, k); let s = length(a); if (s < 0.02) { return o; }
  let h = a / s * g * 0.46 * min(s, 1.7) / 1.3; let A = V.vp * vec4f(p - h, 1.0); let B = V.vp * vec4f(p + h, 1.0);
  var d = (B.xy / B.w - A.xy / A.w) * V.screen.xy * 0.5; let L = length(d); if (L < 0.5) { return o; } d /= L; let side = vec2f(-d.y, d.x); let w = V.arrow.z; let head = min(w * 5.0, L * 0.5);
  var q = array<vec3f, 9>(vec3f(0,-1,0), vec3f(1,-1,0), vec3f(1,1,0), vec3f(0,-1,0), vec3f(1,1,0), vec3f(0,1,0), vec3f(1,-1,1), vec3f(1,1,1), vec3f(2,0,1))[v];
  var px = d * (min(q.x, 1.0) * (L - head) + select(0.0, head, q.x > 1.5)) + side * q.y * select(w * 0.5, head * 0.42, q.z > 0.5);
  let depth = mix(A, B, clamp(dot(px, d) / L, 0.0, 1.0)); o.pos = vec4f((A.xy / A.w + px * 2.0 / V.screen.xy) * depth.w, depth.zw);
  let id = i32(V.slice.z); o.color = select(paint(id, scalar(id, p)), vec3f(0.05, 0.07, 0.09), V.flag.x > 0.5); return o;
}
@fragment fn arrowF(i:Arrow) -> @location(0) vec4f { return vec4f(i.color, 0.85); }
@vertex fn roadV(@builtin(vertex_index) v:u32) -> Flat { let q = Q[v]; var o:Flat; o.p = vec3f(q * V.dim.xy, 0.98); o.pos = V.vp * vec4f(o.p, 1.0); return o; }
@fragment fn roadF(i:Flat) -> @location(0) vec4f {
  let g = V.dim.x / 14.0; let m = vec2f(i.p.x - V.screen.z * 0.35, i.p.y - V.dim.y * 0.5) / g; let w = fwidth(m) * 1.1;
  let l = 1.0 - min(min(abs(fract(m.x - 0.5) - 0.5) / w.x, abs(fract(m.y - 0.5) - 0.5) / w.y), 1.0);
  let c = i.p.xy / V.dim.xy; let f = smoothstep(0.0, 0.18, c.x) * smoothstep(0.0, 0.18, 1.0 - c.x) * smoothstep(0.0, 0.2, c.y) * smoothstep(0.0, 0.2, 1.0 - c.y);
  return vec4f(mix(vec3f(0.62, 0.70, 0.78), vec3f(0.20, 0.25, 0.30), V.look.z), (0.06 + 0.22 * l) * f);
}
// Iso-surface: walk along the view ray until the value crosses the level.
struct Ray { @builtin(position) pos:vec4f, @location(0) q:vec2f };
struct Hit { @location(0) c:vec4f, @builtin(frag_depth) z:f32 };
@vertex fn isoV(@builtin(vertex_index) v:u32) -> Ray { var o:Ray; o.q = vec2f(f32((v << 1u) & 2u), f32(v & 2u)) * 2.0 - 1.0; o.pos = vec4f(o.q, 0.5, 1.0); return o; }
fn over(p:vec3f) -> f32 { return scalar(i32(V.iso.x), p) - V.iso.y; }
@fragment fn isoF(i:Ray) -> Hit {
  let a = V.inv * vec4f(i.q, 0.0, 1.0); let b = V.inv * vec4f(i.q, 1.0, 1.0); let o = a.xyz / a.w; let far = b.xyz / b.w - o; let d = normalize(far);
  let lo = vec3f(2.0, 2.0, 1.2); let hi = V.dim.xyz - vec3f(V.dim.x * 0.04, 2.0, 2.0); let ta = (lo - o) / d; let tb = (hi - o) / d; let mn = min(ta, tb); let mx = max(ta, tb);
  var t = max(max(mn.x, max(mn.y, mn.z)), 0.0) + 0.01; let end = min(min(mx.x, min(mx.y, mx.z)), length(far)); var was = over(o + d * t); var found = false; var h:Hit;
  for (var n = 0; n < 900 && t < end; n++) {
    let next = min(t + 1.0, end); let f = over(o + d * next);
    if ((f > 0.0) != (was > 0.0)) {
      var x = t; var y = next; for (var k = 0; k < 5; k++) { let m = 0.5 * (x + y); if ((over(o + d * m) > 0.0) == (was > 0.0)) { x = m; } else { y = m; } }
      t = 0.5 * (x + y); if (still(o + d * t) < 0.001) { found = true; break; } // right at the wall it would only trace the part itself
    }
    was = f; t = next + 0.001;
  }
  if (!found) { discard; }
  let p = o + d * t; let s = 1.0; let g = vec3f(over(p + vec3f(s,0,0)) - over(p - vec3f(s,0,0)), over(p + vec3f(0,s,0)) - over(p - vec3f(0,s,0)), over(p + vec3f(0,0,s)) - over(p - vec3f(0,0,s)));
  var nrm = g / max(length(g), 1e-6); if (dot(nrm, d) > 0.0) { nrm = -nrm; } let id = i32(V.iso.z); let clip = V.vp * vec4f(p, 1.0);
  h.c = vec4f(paint(id, scalar(id, p)) * (light(nrm, -d) + 0.08) + 0.08 * pow(max(dot(nrm, -d), 0.0), 16.0), V.iso.w); h.z = clip.z / clip.w; return h;
}`;

  class View {
    static async create(dev, canvas, format) {
      const v = new View(); v.dev = dev; v.canvas = canvas; v.format = format;
      v.ctx = canvas.getContext('webgpu'); v.ctx.configure({ device: dev, format, alphaMode: 'opaque' });
      const module = dev.createShaderModule({ code: DRAW, label: 'draw' });
      const bad = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error');
      if (bad.length) throw new Error('draw: ' + bad.map(m => m.lineNum + ': ' + m.message).join('; '));
      const F = GPUShaderStage.FRAGMENT, X = GPUShaderStage.VERTEX;
      v.layout = dev.createBindGroupLayout({ entries: [{ binding: 0, visibility: F | X, buffer: {} }, { binding: 1, visibility: F | X, texture: { viewDimension: '3d' } },
        { binding: 2, visibility: F | X, sampler: {} }, { binding: 3, visibility: X, buffer: { type: 'read-only-storage' } }, { binding: 4, visibility: F | X, texture: { viewDimension: '3d' } }, { binding: 5, visibility: F | X, texture: {} }] });
      const layout = dev.createPipelineLayout({ bindGroupLayouts: [v.layout] });
      const blend = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } };
      const pipe = (name, solid, buffers, vert) => dev.createRenderPipelineAsync({ label: name, layout, vertex: { module, entryPoint: (vert || name) + 'V', buffers }, fragment: { module, entryPoint: name + 'F', targets: [{ format, blend: name === 'body' ? undefined : blend }] },
        primitive: { topology: 'triangle-list' }, depthStencil: { format: 'depth24plus', depthWriteEnabled: !!solid, depthCompare: 'less' }, multisample: { count: 4 } });
      const at = l => ({ arrayStride: 12, attributes: [{ shaderLocation: l, offset: 0, format: 'float32x3' }] });
      [v.body, v.ghost, v.line, v.dot, v.slice, v.arrow, v.road, v.iso, v.kLines, v.kDots] = await Promise.all([pipe('body', true, [at(0), at(1)]), pipe('ghost', false, [at(0), at(1)], 'body'), pipe('line'), pipe('dot'), pipe('slice'), pipe('arrow'), pipe('road'), pipe('iso', true),
        Solver.pipeline(dev, LINES, 'lines'), Solver.pipeline(dev, DOTS, 'dots')]);
      v.smp = dev.createSampler({ magFilter: 'linear', minFilter: 'linear' });
      const n = Fields.rows.length; v.ramps = dev.createTexture({ size: [256, n], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }); dev.queue.writeTexture({ texture: v.ramps }, Fields.pixels(), { bytesPerRow: 1024 }, [256, n]);
      v.none = dev.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING });
      v.ub = dev.createBuffer({ size: (76 + 4 * Fields.list.length) * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      v.time = 0; v.phase = 0; v.freshDots = true;
      v.dots = dev.createBuffer({ size: MAX_DOTS * 16, usage: GPUBufferUsage.STORAGE }); v.lines = dev.createBuffer({ size: MAX_LINES * PTS * 16, usage: GPUBufferUsage.STORAGE });
      return v;
    }
    // pos, nrm in cell units. box = [min, max] of the part.
    setPart(pos, nrm, box) {
      const dev = this.dev, mk = d => { const b = dev.createBuffer({ size: d.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST }); dev.queue.writeBuffer(b, 0, d); return b; };
      this.pos && this.pos.destroy(); this.nrm && this.nrm.destroy();
      this.pos = mk(pos); this.nrm = mk(nrm); this.verts = pos.length / 3; this.box = box; this.freshDots = true;
    }
    resize() {
      const c = this.canvas, r = Math.min(2, window.devicePixelRatio || 1), w = Math.max(2, Math.round(c.clientWidth * r)), h = Math.max(2, Math.round(c.clientHeight * r));
      if (this.depth && c.width === w && c.height === h) return;
      c.width = w; c.height = h; this.depth && this.depth.destroy(); this.msaa && this.msaa.destroy();
      const t = f => this.dev.createTexture({ size: [w, h], format: f, sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT }); this.depth = t('depth24plus'); this.msaa = t(this.format);
    }
    slicePlace(s, axis, share) { // cell position of the slice for a slider value of 0..1
      const B = this.box, n = [s.nx, s.ny, s.nz][axis]; if (axis === 0) return Math.max(2, Math.min(s.nx * 0.95, s.nx * share)); // lengthwise it may also cut the wake
      const lo = B[0][axis], hi = B[1][axis], pad = 0.15 * (hi - lo); return Math.min(n - 1.5, Math.max(1.5, lo - pad + (hi - lo + 2 * pad) * share));
    }
    // o: { sim, cam, bg, lines, dots, amount, seed, airField, slice: {axis, at, field, fill, contours, arrows} | null, iso: {field, level, color, alpha} | null,
    //      part: {field, brushed, ghost}, ranges: [[min, max, map]...], move } where move = cells travelled since the last frame
    draw(enc, o, target) {
      this.resize(); const { dev, canvas: c } = this, s = o.sim, B = this.box, id = f => Fields.index[f], u = new Float32Array(76 + 4 * Fields.list.length);
      this.phase += o.move / s.nx * 40; this.time += o.move;
      const m = matrix(o.cam, c.width / c.height), w = B[1][1] - B[0][1], h = B[1][2] - B[0][2], r = Math.min(2, window.devicePixelRatio || 1), bg = o.bg, pale = 0.3 * bg[0] + 0.59 * bg[1] + 0.11 * bg[2] > 0.45 ? 1 : 0;
      let z0 = B[0][2] - 0.18 * h, z1 = B[1][2] + 0.22 * h; if (s.road) z0 = 1.3; z0 = Math.max(1.3, z0); z1 = Math.min(s.nz - 1.5, z1);
      let seed = [(B[0][1] + B[1][1]) / 2, (z0 + z1) / 2, Math.min(w * 1.4, s.ny - 3), z1 - z0], x0 = 1.5, n = Math.round(60 + 540 * o.amount ** 2), cols = Math.max(4, Math.round(Math.sqrt(n * w / h))), rows = Math.max(4, Math.round(n / cols));
      const cut = o.slice; if (o.seed === 'slice' && cut) { // let the smoke out on the slice
        if (cut.axis === 0) x0 = cut.at; else { n = Math.round(14 + 90 * o.amount); if (cut.axis === 1) { seed[0] = cut.at; seed[2] = 0; cols = 1; rows = n; } else { seed[1] = cut.at; seed[3] = 0; cols = n; rows = 1; } } }
      n = Math.min(MAX_LINES, cols * rows); rows = Math.floor(n / cols); n = cols * rows; const dots = Math.round(MAX_DOTS * (0.08 + 0.92 * o.amount ** 2));
      u.set(m.vp, 0); u.set(m.inv, 16); u.set([...m.eye, 0], 32); u.set([...o.cam.z, o.cam.ortho ? 1 : 0], 36); u.set([s.nx, s.ny, s.nz, m.pixel / c.height], 40); u.set(seed, 44);
      u.set([c.width, c.height, this.time % 1e5, o.move], 48); u.set([(o.dots && !o.lines ? 1.5 : 1.7) * r, this.freshDots ? 1 : 0, n, cols], 52);
      u.set([cut ? cut.axis : 1, cut ? cut.at : 0, cut ? id(cut.field) : 0, this.phase % (2 * Math.PI)], 56);
      u.set([o.part.field ? id(o.part.field) : -1, o.part.brushed ? 1 : 0, pale, x0], 60); if (o.iso) u.set([id(o.iso.field), o.iso.level, id(o.iso.color), o.iso.alpha], 64);
      u.set([cut && cut.fill ? 1 : 0, cut && cut.contours ? 1 : 0, cut && cut.arrows ? 1 : 0, id(o.airField)], 68);
      const size = cut ? [[s.ny, s.nz], [s.nx, s.nz], [s.nx, s.ny]][cut.axis] : [1, 1], gap = Math.max(size[0], size[1]) / (cut && cut.axis === 0 ? 40 : 60), nc = Math.floor(size[0] / gap), nr = Math.floor(size[1] / gap); u.set([gap, nc, 1.4 * r, 0], 72);
      o.ranges.forEach(([a, b, map], i) => u.set([a, 1 / Math.max(b - a, 1e-9), Fields.rows.indexOf(map), 0], 76 + 4 * i));
      dev.queue.writeBuffer(this.ub, 0, u);
      const view = s.field.createView(), extra = (s.extra || this.none).createView();
      const run = (k, b, count) => { const p = enc.beginComputePass(); p.setPipeline(k); p.setBindGroup(0, dev.createBindGroup({ layout: k.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: this.ub } }, { binding: 1, resource: view }, { binding: 2, resource: this.smp }, { binding: 3, resource: { buffer: b } }] })); p.dispatchWorkgroups(count); p.end(); };
      if (o.lines) run(this.kLines, this.lines, Math.ceil(n / 16)); if (o.dots && (o.move > 0 || this.freshDots)) { run(this.kDots, this.dots, Math.ceil(MAX_DOTS / 64)); this.freshDots = false; }
      const E = b => dev.createBindGroup({ layout: this.layout, entries: [{ binding: 0, resource: { buffer: this.ub } }, { binding: 1, resource: view }, { binding: 2, resource: this.smp }, { binding: 3, resource: { buffer: b } }, { binding: 4, resource: extra }, { binding: 5, resource: this.ramps.createView() }] });
      const p = enc.beginRenderPass({ colorAttachments: [{ view: this.msaa.createView(), resolveTarget: target || this.ctx.getCurrentTexture().createView(), clearValue: { r: bg[0], g: bg[1], b: bg[2], a: 1 }, loadOp: 'clear', storeOp: 'discard' }],
        depthStencilAttachment: { view: this.depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' } });
      const lines = E(this.lines); p.setBindGroup(0, lines); p.setVertexBuffer(0, this.pos); p.setVertexBuffer(1, this.nrm);
      if (!o.part.ghost) { p.setPipeline(this.body); p.draw(this.verts); }
      if (s.road) { p.setPipeline(this.road); p.draw(6); }
      if (o.iso) { p.setPipeline(this.iso); p.draw(3); }
      if (cut && (cut.fill || cut.contours)) { p.setPipeline(this.slice); p.draw(6); }
      if (cut && cut.arrows) { p.setPipeline(this.arrow); p.draw(9, nc * nr); }
      if (o.lines) { p.setPipeline(this.line); p.draw(6, n * (PTS - 1)); }
      if (o.dots) { p.setBindGroup(0, E(this.dots)); p.setPipeline(this.dot); p.draw(6, dots); p.setBindGroup(0, lines); }
      if (o.part.ghost) { p.setPipeline(this.ghost); p.draw(this.verts); }
      p.end();
    }
  }

  const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2], cross = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]], norm = a => { const l = Math.hypot(...a) || 1; return a.map(v => v / l); };
  // Camera: { target, x, y, z, dist, reach, ortho }. x points right on the screen, y up, z toward the viewer. No axis is fixed, as in SOLIDWORKS.
  const T = Math.tan(0.33);
  function matrix(cam, aspect) {
    const { target, x, y, z, dist, reach } = cam, eye = target.map((v, i) => v + z[i] * dist), f = 1 / T, fx = aspect < 1 ? f : f / aspect, fy = aspect < 1 ? f * aspect : f; // keep the part in view in a tall narrow pane
    const M = [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1], n = Math.max(dist * 0.02, dist - reach * 2), r = dist + reach * 2;
    const P = cam.ortho ? [fx / dist, 0, 0, 0, 0, fy / dist, 0, 0, 0, 0, -1 / (4 * reach), 0, 0, 0, (2 * reach - dist) / (4 * reach), 1] : [fx, 0, 0, 0, 0, fy, 0, 0, 0, 0, r / (n - r), -1, 0, 0, n * r / (n - r), 0];
    const vp = new Array(16).fill(0); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) for (let k = 0; k < 4; k++) vp[i * 4 + j] += P[k * 4 + j] * M[i * 4 + k];
    return { vp, inv: invert(vp), eye, pixel: 2 * dist / fy }; // pixel: height of the view at the target, in cells
  }
  function invert(m) {
    const a = [0, 1, 2, 3].map(r => [0, 1, 2, 3].map(c => m[c * 4 + r]).concat([0, 1, 2, 3].map(c => +(c === r))));
    for (let i = 0; i < 4; i++) { let p = i; for (let r = i; r < 4; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r; [a[i], a[p]] = [a[p], a[i]]; const k = a[i][i] || 1e-30; a[i] = a[i].map(v => v / k); for (let r = 0; r < 4; r++) if (r !== i) { const q = a[r][i]; a[r] = a[r].map((v, c) => v - q * a[i][c]); } }
    const o = new Array(16); for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) o[c * 4 + r] = a[r][4 + c]; return o;
  }
  const mul = (m, v) => [0, 1, 2, 3].map(r => m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * v[3]);
  function ray(cam, aspect, qx, qy) { const m = matrix(cam, aspect).inv, a = mul(m, [qx, qy, 0, 1]), b = mul(m, [qx, qy, 1, 1]), o = a.slice(0, 3).map(v => v / a[3]), e = b.slice(0, 3).map(v => v / b[3]); return { o, d: norm(e.map((v, i) => v - o[i])) }; }
  function project(cam, aspect, p) { const q = mul(matrix(cam, aspect).vp, [...p, 1]); return [q[0] / q[3], q[1] / q[3], q[3] > 0]; }
  function spin(v, axis, angle) { const c = Math.cos(angle), s = Math.sin(angle), k = cross(axis, v), d = dot(axis, v) * (1 - c); return v.map((q, i) => q * c + k[i] * s + axis[i] * d); }
  // Turns the camera around a point. The model then appears to turn the other way.
  function turn(cam, axis, angle, pivot) {
    for (const k of ['x', 'y', 'z']) cam[k] = spin(cam[k], axis, angle);
    cam.target = spin(cam.target.map((v, i) => v - pivot[i]), axis, angle).map((v, i) => v + pivot[i]);
    cam.z = norm(cam.z); cam.x = norm(cross(cam.y, cam.z)); cam.y = cross(cam.z, cam.x);
  }
  return { View, matrix, ray, project, turn, dot, cross, norm, T };
})();
