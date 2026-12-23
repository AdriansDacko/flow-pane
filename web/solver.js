// Lattice Boltzmann flow solver on the GPU (WebGPU).
// D3Q19, recursive regularised collision (third order) with strong bulk damping, Smagorinsky turbulence model, and walls that
// bounce the air back along the real surface angle, with friction from the 1/7 power law.
'use strict';
const Solver = (() => {
  const C = [[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],[1,1,0],[-1,-1,0],[1,0,1],[-1,0,-1],
             [0,1,1],[0,-1,-1],[1,-1,0],[-1,1,0],[1,0,-1],[-1,0,1],[0,1,-1],[0,-1,1]];
  const W = C.map(c => { const s = c[0]*c[0]+c[1]*c[1]+c[2]*c[2]; return s === 0 ? 1/3 : s === 1 ? 1/18 : 1/36; });
  const opp = i => i === 0 ? 0 : (i % 2 ? i + 1 : i - 1);
  const FLUID = 0, SOLID = 1, INFLOW = 2, OUTLET = 3;
  const fl = v => { const s = String(v); return /[.e]/.test(s) ? s : s + '.0'; };
  const range = n => [...Array(n).keys()];

  // Sum of coefficient*name terms, skipping zeros.
  const lin = (coef, name) => coef.map((k, i) => k === 0 ? '' : (k > 0 ? '+' : '-') + (Math.abs(k) === 1 ? '' : fl(Math.abs(k)) + '*') + name(i)).join('').replace(/^\+/, '') || '0.0';

  const HEAD = `
struct Params { nx:u32, ny:u32, nz:u32, n:u32, U:f32, tau:f32, sponge:f32, road:u32, alpha:f32, les:f32, nur:f32, beta:f32 };
@group(0) @binding(0) var<uniform> P : Params;
@group(0) @binding(1) var<storage, read> mask : array<u32>;
@group(0) @binding(2) var<storage, read> A : array<f32>;
`;
  // Moments from f0..f18 (stored as the difference from the rest state).
  const MOMENTS = `
  let dr = ${range(19).map(i => 'f' + i).join('+')};
  let rho = 1.0 + dr;
  let u = vec3f(${[0,1,2].map(a => lin(C.map(c => c[a]), i => 'f' + i)).join(',')}) / rho;`;
  const cu = i => lin(C[i], a => 'u.' + 'xyz'[a]);

  // Third-order terms. Without them, waves about three cells long grow by themselves in the open air.
  // H3 holds, for every direction, the combinations of third-order Hermite polynomials that 19 directions can carry.
  const H3 = C.map(([x, y, z]) => { const a = x*x - 1/3, b = y*y - 1/3, c = z*z - 1/3; return [a*y + c*y, a*y - c*y, b*x + c*x, c*x - b*x, a*z + b*z, b*z - a*z]; });
  const cubic = (u, rho, neq) => { const t = (n, eq, k) => `let t${n} = ${rho ? rho + '*' : ''}${eq}${neq ? ` + keep*(${k})` : ''};`; const [x, y, z] = ['x', 'y', 'z'].map(a => `${u}.${a}`); return `
    ${t('xxy', `${x}*${x}*${y}`, `2.0*${x}*xy + ${y}*xx`)} ${t('yzz', `${y}*${z}*${z}`, `2.0*${z}*yz + ${y}*zz`)} ${t('xyy', `${x}*${y}*${y}`, `2.0*${y}*xy + ${x}*yy`)}
    ${t('xzz', `${x}*${z}*${z}`, `2.0*${z}*xz + ${x}*zz`)} ${t('xxz', `${x}*${x}*${z}`, `2.0*${x}*xz + ${z}*xx`)} ${t('yyz', `${y}*${y}*${z}`, `2.0*${y}*yz + ${z}*yy`)}
    let h0 = 13.5*(txxy + tyzz); let h1 = 4.5*(txxy - tyzz); let h2 = 13.5*(txyy + txzz); let h3 = 4.5*(txzz - txyy); let h4 = 13.5*(txxz + tyyz); let h5 = 4.5*(tyyz - txxz);`; };
  const third = i => { const e = lin(H3[i].map(v => Math.abs(v) < 1e-9 ? 0 : +v.toFixed(8)), j => 'h' + j); return e === '0.0' ? '' : ' + ' + e; };

  // Speed at which the air slides along the wall: the speed beside it, less what friction takes.
  // Falls back to a plain no-slip wall at sharp edges and where the grid already resolves the boundary layer.
  const SLIDE = `
fn slide(v:vec3f, n:vec4f) -> vec3f {
  let t = v - dot(v, n.xyz) * n.xyz; let s = length(t) + 1e-9;
  let cf = 0.0225 * pow(P.nur / (0.5 * s), 0.25); let yplus = sqrt(cf) * 0.5 * s / P.nur;
  return t * max(1.0 - 3.0 * cf * s, 0.0) * clamp((yplus - 3.0) / 12.0, 0.0, 1.0) * n.w * min(1.0, 1.6 * P.U / s);
}`;
  const STEP = HEAD + `
@group(0) @binding(3) var<storage, read_write> B : array<f32>;
@group(0) @binding(4) var<storage, read> index : array<u32>;
@group(0) @binding(5) var<storage, read> normal : array<vec4f>;
@group(0) @binding(6) var<storage, read_write> memory : array<vec4f>;
${SLIDE}
@compute @workgroup_size(16, 4, 2)
fn main(@builtin(global_invocation_id) g : vec3u) {
  if (g.x >= P.nx || g.y >= P.ny || g.z >= P.nz) { return; }
  let N = P.n; let nx = P.nx; let nxy = P.nx * P.ny;
  let c = g.x + nx * g.y + nxy * g.z;
  let m = mask[c]; let kind = m >> 28u;
  if (kind == ${SOLID}u || kind == ${INFLOW}u) { return; }
  if (kind == ${OUTLET}u) {
    let q = c - 1u;
${range(19).map(i => `    let f${i} = A[${i}u*N + q];`).join('\n')}
${MOMENTS.replace(/^/gm, '  ')}
    let v = vec3f(max(u.x, 0.0), u.y, u.z);
    let vv = 1.5 * dot(v, v);${cubic('v')}
${range(19).map(i => `    { let e = ${cu(i).replace(/u\./g, 'v.')}; B[${i}u*N + c] = ${fl(W[i])} * (3.0*e + 4.5*e*e - vv${third(i)}); }`).join('\n')}
    return;
  }
  // Pull each population from its neighbour, or bounce it back if the neighbour is a wall.
  let f0 = A[c];
${range(18).map(k => { const i = k + 1, d = C[i];
    const off = ['1u', 'nx', 'nxy'].map((s, a) => d[a] === 0 ? '' : (d[a] > 0 ? ' - ' : ' + ') + s).join('');
    return `  var f${i} = A[select(${i}u*N + c${off}, ${opp(i)}u*N + c, (m & ${1 << i}u) != 0u)];`; }).join('\n')}
  if (P.road != 0u && g.z == 1u) { // the road moves with the air, so it reflects without friction
${range(19).filter(i => C[i][2] > 0).map(i => { const d = C[i], j = C.findIndex(e => e[0] === d[0] && e[1] === d[1] && e[2] === -d[2]);
    const off = (d[0] ? (d[0] > 0 ? ' - 1u' : ' + 1u') : '') + (d[1] ? (d[1] > 0 ? ' - nx' : ' + nx') : '');
    return `    if ((m & ${1 << i}u) == 0u) { f${i} = A[${j}u*N + c${off}]; }`; }).join('\n')}
  }
  if ((m & 0x7ffffu) != 0u) { // beside the part
    let w = index[c];
    if (w != 0u) {
${range(19).map(i => `      let a${i} = A[${i}u*N + c];`).join('\n')}
      let v = vec3f(${[0,1,2].map(a => lin(C.map(c => c[a]), i => 'a' + i)).join(',')}) / (1.0 + ${range(19).map(i => 'a' + i).join('+')});
      let was = memory[w - 1u].xyz; let avg = was + 0.1 * (v - was); memory[w - 1u] = vec4f(avg, 0.0);
      let s = slide(avg, normal[w - 1u]);
${range(18).map(k => { const i = k + 1; return `      if ((m & ${1 << i}u) != 0u) { f${i} += ${fl(6 * W[i])} * (${cu(i).replace(/u\./g, 's.')}); }`; }).join('\n')}
    }
  }
${MOMENTS.replace('let dr', 'let d0').replace('1.0 + dr', '1.0 + d0').replace('let rho', 'let r0').replace('let u =', 'let v0 =').replace('/ rho', '/ r0')}
  // Safety net: no cell may run away and spoil the whole box. Normal flow never gets near these limits.
  let dr = clamp(d0, -0.15, 0.15); let rho = 1.0 + dr; let u = v0 * min(1.0, 3.0 * P.U / (length(v0) + 1e-9));
  let uu = 1.5 * dot(u, u);
  let p = d0 / 3.0;
  let ax = ${lin(C.map(c => c[0]*c[0]), i => 'f' + i)} - r0*v0.x*v0.x - p;
  let ay = ${lin(C.map(c => c[1]*c[1]), i => 'f' + i)} - r0*v0.y*v0.y - p;
  let az = ${lin(C.map(c => c[2]*c[2]), i => 'f' + i)} - r0*v0.z*v0.z - p;
  let tr = (ax + ay + az) / 3.0; // dropping this part damps sound waves in the box
  let xx = ax - tr; let yy = ay - tr; let zz = az - tr;
  let xy = ${lin(C.map(c => c[0]*c[1]), i => 'f' + i)} - r0*v0.x*v0.y;
  let xz = ${lin(C.map(c => c[0]*c[2]), i => 'f' + i)} - r0*v0.x*v0.z;
  let yz = ${lin(C.map(c => c[1]*c[2]), i => 'f' + i)} - r0*v0.y*v0.z;
  let q2 = xx*xx + yy*yy + zz*zz + 2.0*(xy*xy + xz*xz + yz*yz);
  let sp = clamp((f32(g.x) - P.sponge) / (f32(nx) - P.sponge), 0.0, 1.0);
  let tau0 = P.tau + 0.15 * sp * sp;
  let tau = 0.5 * (tau0 + sqrt(tau0*tau0 + P.les * sqrt(q2) / rho));
  let keep = 1.0 - 1.0 / tau; let k = keep * 4.5;${cubic('u', 'rho', true)}
${range(19).map(i => { const d = C[i];
    const Q = lin([d[0]*d[0], d[1]*d[1], d[2]*d[2], 2*d[0]*d[1], 2*d[0]*d[2], 2*d[1]*d[2]], j => ['xx','yy','zz','xy','xz','yz'][j]);
    return `  { let e = ${cu(i)}; B[${i}u*N + c] = ${fl(W[i])} * (dr + rho*(3.0*e + 4.5*e*e - uu) + k*(${Q})${third(i)}); }`; }).join('\n')}
}`;

  // Velocity and pressure to a texture for drawing. alpha < 1 blends into a running average.
  const FIELD = HEAD + `
@group(0) @binding(3) var prev : texture_3d<f32>;
@group(0) @binding(4) var next : texture_storage_3d<rgba16float, write>;
fn density(c:u32) -> f32 { let N = P.n; return ${range(19).map(i => `A[${i}u*N + c]`).join(' + ')}; }
@compute @workgroup_size(16, 4, 2)
fn main(@builtin(global_invocation_id) g : vec3u) {
  if (g.x >= P.nx || g.y >= P.ny || g.z >= P.nz) { return; }
  let N = P.n; let nx = P.nx; let nxy = P.nx * P.ny;
  let c = g.x + nx * g.y + nxy * g.z;
  let m = mask[c]; let kind = m >> 28u;
  var v = vec4f(0.0);
  if (P.road != 0u && g.z == 0u) { v = vec4f(1.0, 0.0, 0.0, density(c + nxy) / 1.5 / (P.U*P.U)); }
  else if (kind == ${SOLID}u) {
    // Carry the pressure of the touching air into the wall so the surface colours read cleanly.
    var s = 0.0; var w = 0.0;
    if ((m & 1u) != 0u) { s += density(c + 1u); w += 1.0; }
    if ((m & 2u) != 0u) { s += density(c - 1u); w += 1.0; }
    if ((m & 4u) != 0u) { s += density(c + nx); w += 1.0; }
    if ((m & 8u) != 0u) { s += density(c - nx); w += 1.0; }
    if ((m & 16u) != 0u) { s += density(c + nxy); w += 1.0; }
    if ((m & 32u) != 0u) { s += density(c - nxy); w += 1.0; }
    v = vec4f(0.0, 0.0, 0.0, s / max(w, 1.0) / 1.5 / (P.U*P.U));
  } else {
${range(19).map(i => `    let f${i} = A[${i}u*N + c];`).join('\n')}
${MOMENTS.replace(/^/gm, '  ')}
    v = vec4f(u / P.U, dr / 1.5 / (P.U*P.U));
  }
  if (P.alpha < 1.0) { v = mix(textureLoad(prev, g, 0), v, P.alpha); }
  textureStore(next, g, v);
}`;

  // Force on the part from the momentum of every population that hits it.
  const FORCE = HEAD + `
@group(0) @binding(3) var<storage, read> cells : array<u32>;
@group(0) @binding(4) var<storage, read_write> out : array<vec4f>;
@group(0) @binding(5) var<storage, read> normal : array<vec4f>;
@group(0) @binding(6) var<storage, read> memory : array<vec4f>;
@group(0) @binding(7) var<storage, read_write> mean : array<vec4f>; // running average for every wall cell; w is its weight
${SLIDE}
var<workgroup> part : array<vec3f, 64>;
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) l : u32, @builtin(workgroup_id) w : vec3u, @builtin(global_invocation_id) g : vec3u) {
  var F = vec3f(0.0);
  if (g.x < arrayLength(&cells)) {
    let c = cells[g.x]; let N = P.n; let m = mask[c];
    let onRoad = P.road != 0u && c / (P.nx * P.ny) == 1u; let s = slide(memory[g.x].xyz, normal[g.x]);
${range(18).map(k => { const i = k + 1, o = opp(i), d = C[o];
    return `    if ((m & ${1 << i}u) != 0u${d[2] < 0 ? ' && !onRoad' : ''}) { F += (2.0 * A[${o}u*N + c] + ${fl(6 * W[i])} * (${cu(i).replace(/u\./g, 's.')})) * vec3f(${d.map(fl).join(',')}); }`; }).join('\n')}
    mean[g.x] = mix(mean[g.x], vec4f(F, 1.0), P.beta);
  }
  part[l] = F;
  workgroupBarrier();
  if (l == 0u) { var t = vec3f(0.0); for (var i = 0u; i < 64u; i++) { t += part[i]; } out[w.x] = vec4f(t, 0.0); }
}`;

  // Spin, vortex strength and turbulence from the velocity picture. swirl = (streamwise spin, spin, Q, turbulence).
  const DERIVE = `
@group(0) @binding(0) var<uniform> D : vec4f; // cells per reference length, weight of this sample
@group(0) @binding(1) var field : texture_3d<f32>;
@group(0) @binding(2) var before : texture_3d<f32>;
@group(0) @binding(3) var after : texture_storage_3d<rgba32float, write>;
@group(0) @binding(4) var swirl : texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(16, 4, 2)
fn main(@builtin(global_invocation_id) g : vec3u) {
  let n = vec3i(textureDimensions(field)); let c = vec3i(g); if (any(c >= n)) { return; }
  let u = textureLoad(field, c, 0).xyz;
  if (all(u == vec3f(0.0))) { textureStore(after, g, vec4f(0.0)); textureStore(swirl, g, vec4f(0.0)); return; }
  // Slopes over a 3 x 3 x 3 block, so noise from one cell to the next does not look like vortices.
  var dx = vec3f(0.0); var dy = vec3f(0.0); var dz = vec3f(0.0); var wall = false;
  for (var k = 0; k < 27; k++) {
    let o = vec3i(k % 3, (k / 3) % 3, k / 9) - 1; if (all(o == vec3i(0))) { continue; }
    let v = textureLoad(field, clamp(c + o, vec3i(0), n - 1), 0).xyz; let f = vec3f(o); let w = 2.0 - abs(f); if (all(v == vec3f(0.0))) { wall = true; }
    dx += v * f.x * w.y * w.z; dy += v * f.y * w.x * w.z; dz += v * f.z * w.x * w.y;
  }
  let m = D.x / 32.0; dx *= m; dy *= m; dz *= m;
  let spin = vec3f(dy.z - dz.y, dz.x - dx.z, dx.y - dy.x);
  var q = -0.5 * (dx.x * dx.x + dy.y * dy.y + dz.z * dz.z) - (dy.x * dx.y + dz.x * dx.z + dz.y * dy.z);
  for (var k = 0; k < 6 && !wall; k++) { let o = vec3i(select(0, 1, k / 2 == 0), select(0, 1, k / 2 == 1), select(0, 1, k / 2 == 2)) * select(-3, 3, k % 2 == 0); if (all(textureLoad(field, clamp(c + o, vec3i(0), n - 1), 0).xyz == vec3f(0.0))) { wall = true; } }
  if (wall) { q = 0.0; } // the stepped cell walls make false vortices right beside the part
  var s = textureLoad(before, c, 0);
  if (D.y > 0.0) { let w = u - s.xyz; s = vec4f(s.xyz + D.y * w, (1.0 - D.y) * (s.w + D.y * dot(w, w))); textureStore(after, g, s); }
  textureStore(swirl, g, vec4f(spin.x, length(spin), q, sqrt(max(s.w, 0.0) / 3.0)));
}`;

  // Start a fine grid from a finished coarse one, so the finer picture appears without a new wait.
  const REFINE = `
struct Map { nx:u32, ny:u32, nz:u32, n:u32, scale:vec4f, shift:vec4f, U:f32, a:f32, b:f32, c:f32 };
@group(0) @binding(0) var<uniform> M : Map;
@group(0) @binding(1) var src : texture_3d<f32>;
@group(0) @binding(2) var smp : sampler;
@group(0) @binding(3) var<storage, read_write> B0 : array<f32>;
@group(0) @binding(4) var<storage, read_write> B1 : array<f32>;
@compute @workgroup_size(16, 4, 2)
fn main(@builtin(global_invocation_id) g : vec3u) {
  if (g.x >= M.nx || g.y >= M.ny || g.z >= M.nz) { return; }
  if (g.x == 0u || g.y == 0u || g.z == 0u || g.y == M.ny - 1u || g.z == M.nz - 1u) { return; }
  let c = g.x + M.nx * (g.y + M.ny * g.z); let N = M.n;
  let v = textureSampleLevel(src, smp, (vec3f(g) + 0.5) * M.scale.xyz + M.shift.xyz, 0.0);
  let u = v.xyz * M.U; let dr = v.w * 1.5 * M.U * M.U; let rho = 1.0 + dr; let uu = 1.5 * dot(u, u);${cubic('u', 'rho')}
${range(19).map(i => `  { let e = ${cu(i)}; let f = ${fl(W[i])} * (dr + rho*(3.0*e + 4.5*e*e - uu)${third(i)}); B0[${i}u*N + c] = f; B1[${i}u*N + c] = f; }`).join('\n')}
}`;

  // The whole box moving at the free speed.
  const FILL = `
struct Params { nx:u32, ny:u32, nz:u32, n:u32, U:f32, tau:f32, sponge:f32, road:u32, alpha:f32, les:f32, nur:f32, p2:f32 };
@group(0) @binding(0) var<uniform> P : Params;
@group(0) @binding(1) var<storage, read_write> B0 : array<f32>;
@group(0) @binding(2) var<storage, read_write> B1 : array<f32>;
@compute @workgroup_size(16, 4, 2)
fn main(@builtin(global_invocation_id) g : vec3u) {
  if (g.x >= P.nx || g.y >= P.ny || g.z >= P.nz) { return; }
  let c = g.x + P.nx * (g.y + P.ny * g.z); let N = P.n; let U = P.U;
${range(19).map(i => `  { let f = ${fl(W[i])} * (${fl(3 * C[i][0])}*U + ${fl(4.5 * C[i][0] * C[i][0] - 1.5)}*U*U); B0[${i}u*N + c] = f; B1[${i}u*N + c] = f; }`).join('\n')}
}`;

  async function pipeline(dev, code, label) {
    const module = dev.createShaderModule({ code, label });
    const info = await module.getCompilationInfo();
    const bad = info.messages.filter(m => m.type === 'error');
    if (bad.length) throw new Error(label + ': ' + bad.map(m => m.lineNum + ': ' + m.message).join('; '));
    return dev.createComputePipelineAsync({ label, layout: 'auto', compute: { module, entryPoint: 'main' } });
  }

  let table = null; // half-size numbers to normal ones
  function half() {
    if (table) return table; table = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) { const s = i >> 15 ? -1 : 1, e = i >> 10 & 31, m = i & 1023; table[i] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15); }
    return table;
  }

  class LBM {
    static async kernels(dev) {
      const [step, field, force, refine, fill, derive] = await Promise.all([pipeline(dev, STEP, 'step'), pipeline(dev, FIELD, 'field'), pipeline(dev, FORCE, 'force'), pipeline(dev, REFINE, 'refine'), pipeline(dev, FILL, 'fill'), pipeline(dev, DERIVE, 'derive')]);
      return { step, field, force, refine, fill, derive, smp: dev.createSampler({ magFilter: 'linear', minFilter: 'linear' }) };
    }

    // solid: Uint8Array of the grid. road: true if layer z=0 is a moving road. tri: the part's triangles in cells.
    constructor(dev, kernels, nx, ny, nz, solid, road, tri) {
      this.dev = dev; this.k = kernels; Object.assign(this, { nx, ny, nz, road });
      const N = this.n = nx * ny * nz, nxy = nx * ny;
      const mask = new Uint32Array(N);
      // Outer shell of the box: undisturbed air on all sides, open at the back.
      for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) {
        const edge = y === 0 || y === ny - 1 || z === 0 || z === nz - 1, r = nx * y + nxy * z;
        if (edge) mask.fill((road && z === 0 ? SOLID : INFLOW) << 28, r, r + nx);
        else { mask[r] = INFLOW << 28; mask[r + nx - 1] = OUTLET << 28; }
      }
      const inside = i => { const x = i % nx, y = ((i / nx) | 0) % ny, z = (i / nxy) | 0; return x > 0 && y > 0 && z > 0 && x < nx - 1 && y < ny - 1 && z < nz - 1; };
      const off = C.map(c => c[0] + nx * c[1] + nxy * c[2]);
      const front = new Uint8Array(ny * nz); let area = 0;
      for (let i = 0; i < N; i++) if (solid[i]) { if (!inside(i)) solid[i] = 0; else mask[i] = SOLID << 28; }
      const near = new Uint8Array(N); let count = 0;
      for (let i = 0; i < N; i++) if (solid[i]) {
        const yz = (i / nx) | 0; if (!front[yz]) { front[yz] = 1; area++; }
        for (let d = 1; d < 19; d++) { const q = i + off[d]; // q sees a wall when it pulls along d
          if ((mask[q] >>> 28) === FLUID) { mask[q] |= 1 << d; if (!near[q]) { near[q] = 1; count++; } } }
        let b = 0;
        if (!solid[i+1]) b |= 1; if (!solid[i-1]) b |= 2; if (!solid[i+nx]) b |= 4; if (!solid[i-nx]) b |= 8; if (!solid[i+nxy]) b |= 16;
        if (!solid[i-nxy] && !(road && i < 2 * nxy)) b |= 32;
        mask[i] |= b;
      }
      const cells = new Uint32Array(Math.max(1, count)), index = new Uint32Array(N); let k = 0;
      for (let i = 0; i < N; i++) if (near[i]) { index[i] = k + 1; cells[k++] = i; }
      if (road) for (let q = 0; q < count; q++) { const i = cells[q]; if (((i / nxy) | 0) !== 1) continue; // beside a wheel the road cannot reflect
        for (let d = 1; d < 19; d++) if (C[d][2] > 0 && (C[d][0] || C[d][1]) && solid[i - C[d][0] - nx * C[d][1]]) mask[i] |= 1 << d; }
      const normals = tri ? Voxel.wallNormals(tri, index, Math.max(1, count), nx, ny, nz) : new Float32Array(cells.length * 4);
      // Air squeezed between two walls just sticks. Letting it slide there makes the solver unstable.
      for (let q = 0; q < count; q++) { let b = mask[cells[q]] & 0x7ffff, links = 0; while (b) { links++; b &= b - 1; } if (links >= 10) normals[q * 4 + 3] = 0; }
      this.frontalCells = area; this.wallCells = count;

      const buf = (size, usage, data) => { const b = dev.createBuffer({ size: Math.max(16, Math.ceil(size / 4) * 4), usage, mappedAtCreation: false }); if (data) dev.queue.writeBuffer(b, 0, data); return b; };
      const S = GPUBufferUsage.STORAGE, D = GPUBufferUsage.COPY_DST, R = GPUBufferUsage.COPY_SRC;
      this.params = buf(48, GPUBufferUsage.UNIFORM | D);
      this.mask = buf(N * 4, S | D, mask);
      this.f = [buf(N * 76, S | D | R), buf(N * 76, S | D | R)];
      this.cells = buf(cells.byteLength, S | D, cells);
      this.index = buf(N * 4, S | D, index); this.normals = buf(normals.byteLength, S | D, normals); this.memory = buf(normals.byteLength, S | D | R);
      this.mean = buf(normals.byteLength, S | D | R); this.wall = { cells, normals }; this.beta = 0.01;
      this.groups = Math.ceil(cells.length / 64);
      this.out = buf(this.groups * 16, S | R);
      this.read = [0, 1, 2].map(() => ({ b: buf(this.groups * 32, GPUBufferUsage.MAP_READ | D), busy: false }));
      const tex = () => dev.createTexture({ size: [nx, ny, nz], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
      this.tex = [tex(), tex()]; this.cur = 0;
      const bg = (p, list) => dev.createBindGroup({ layout: p.getBindGroupLayout(0), entries: list.map((r, i) => ({ binding: i, resource: r })) });
      const B = b => ({ buffer: b }), base = i => [B(this.params), B(this.mask), B(this.f[i])];
      this.bgStep = [0, 1].map(i => bg(kernels.step, [...base(i), B(this.f[1 - i]), B(this.index), B(this.normals), B(this.memory)]));
      this.bgField = [0, 1].map(i => [0, 1].map(t => bg(kernels.field, [...base(i), this.tex[t].createView(), this.tex[1 - t].createView()])));
      this.bgForce = [0, 1].map(i => bg(kernels.force, [...base(i), B(this.cells), B(this.out), B(this.normals), B(this.memory), B(this.mean)]));
      this.dummy = [dev.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING }), dev.createTexture({ size: [1, 1, 1], dimension: '3d', format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING })];
      this.extra = null; this.stats = null; this.samples = 0; this.dub = buf(16, GPUBufferUsage.UNIFORM | D);
      this.side = 0; this.steps = 0; this.U = 0.1; this.nu = 1e-3; this.nuReal = 0; this.alpha = 1; this.les = 0.76421222; // Smagorinsky constant 0.173
      this.reset();
    }

    get field() { return this.tex[this.cur]; }

    writeParams() {
      const a = new ArrayBuffer(48), u = new Uint32Array(a), f = new Float32Array(a);
      u[0] = this.nx; u[1] = this.ny; u[2] = this.nz; u[3] = this.n;
      f[4] = this.U; f[5] = 0.5 + 3 * this.nu; f[6] = this.nx * 0.88; u[7] = this.road ? 1 : 0; f[8] = this.alpha; f[9] = this.les; f[10] = Math.max(1e-9, this.nuReal || this.nu); f[11] = this.beta;
      this.dev.queue.writeBuffer(this.params, 0, a);
    }

    // Start with the whole box moving at the free speed.
    reset() {
      const { U, dev } = this; this.writeParams();
      const bg = dev.createBindGroup({ layout: this.k.fill.getBindGroupLayout(0), entries: [this.params, ...this.f].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
      const enc = dev.createCommandEncoder(), p = enc.beginComputePass(); p.setPipeline(this.k.fill); p.setBindGroup(0, bg);
      p.dispatchWorkgroups(Math.ceil(this.nx / 16), Math.ceil(this.ny / 4), Math.ceil(this.nz / 2)); p.end(); dev.queue.submit([enc.finish()]);
      const v = new Float32Array(this.memory.size / 4); for (let i = 0; i < v.length; i += 4) v[i] = U; dev.queue.writeBuffer(this.memory, 0, v); this.steps = 0; this.side = 0; this.forget();
    }

    // Start the averages again, after the speed or the fluid changed.
    forget() { const e = this.dev.createCommandEncoder(); e.clearBuffer(this.mean); this.dev.queue.submit([e.finish()]); this.samples = 0; }

    // scale, shift: this grid's cell coordinates to the other grid's 0..1 texture coordinates.
    refineFrom(other, scale, shift) {
      const a = new ArrayBuffer(64), u = new Uint32Array(a), f = new Float32Array(a), dev = this.dev;
      u.set([this.nx, this.ny, this.nz, this.n]); f.set(scale, 4); f.set(shift, 8); f[12] = this.U;
      const ub = dev.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); dev.queue.writeBuffer(ub, 0, a);
      const bg = dev.createBindGroup({ layout: this.k.refine.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ub } }, { binding: 1, resource: other.field.createView() },
        { binding: 2, resource: this.k.smp }, { binding: 3, resource: { buffer: this.f[0] } }, { binding: 4, resource: { buffer: this.f[1] } }] });
      const enc = dev.createCommandEncoder(), p = enc.beginComputePass(); p.setPipeline(this.k.refine); p.setBindGroup(0, bg);
      p.dispatchWorkgroups(Math.ceil(this.nx / 16), Math.ceil(this.ny / 4), Math.ceil(this.nz / 2)); p.end(); dev.queue.submit([enc.finish()]);
    }

    step(enc, count) {
      const p = enc.beginComputePass(); p.setPipeline(this.k.step);
      const gx = Math.ceil(this.nx / 16), gy = Math.ceil(this.ny / 4), gz = Math.ceil(this.nz / 2);
      for (let i = 0; i < count; i++) { p.setBindGroup(0, this.bgStep[this.side]); p.dispatchWorkgroups(gx, gy, gz); this.side ^= 1; }
      p.end(); this.steps += count;
    }

    updateField(enc) {
      const p = enc.beginComputePass(); p.setPipeline(this.k.field); p.setBindGroup(0, this.bgField[this.side][this.cur]);
      p.dispatchWorkgroups(Math.ceil(this.nx / 16), Math.ceil(this.ny / 4), Math.ceil(this.nz / 2)); p.end(); this.cur ^= 1;
    }

    // Fills the spin, vortex and turbulence picture. D: reference length in cells. sample: count this moment into the turbulence statistics.
    derive(enc, D, turbulence, sample) {
      const dev = this.dev, tex = (format, usage) => dev.createTexture({ size: [this.nx, this.ny, this.nz], dimension: '3d', format, usage: usage | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
      if (!this.extra) this.extra = tex('rgba16float', GPUTextureUsage.COPY_SRC);
      if (turbulence && !this.stats) { this.stats = [tex('rgba32float', 0), tex('rgba32float', 0)]; this.samples = 0; }
      const count = !!(sample && this.stats && turbulence); if (count) this.samples++;
      dev.queue.writeBuffer(this.dub, 0, new Float32Array([D, count ? Math.max(1 / this.samples, 0.004) : 0, 0, 0]));
      const [from, to] = this.stats || this.dummy;
      const bg = dev.createBindGroup({ layout: this.k.derive.getBindGroupLayout(0), entries: [{ buffer: this.dub }, this.field.createView(), from.createView(), (count ? to : this.dummy[1]).createView(), this.extra.createView()].map((r, i) => ({ binding: i, resource: r })) });
      const p = enc.beginComputePass(); p.setPipeline(this.k.derive); p.setBindGroup(0, bg);
      p.dispatchWorkgroups(Math.ceil(this.nx / 16), Math.ceil(this.ny / 4), Math.ceil(this.nz / 2)); p.end(); if (count) this.stats.reverse();
    }

    // Copies a block of a picture (this.field or this.extra) back: four numbers per cell, x first.
    async pull(tex, origin, size) {
      const dev = this.dev, [w, h, d] = size, row = Math.ceil(w * 8 / 256) * 256, b = dev.createBuffer({ size: row * h * d, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), e = dev.createCommandEncoder();
      e.copyTextureToBuffer({ texture: tex, origin }, { buffer: b, bytesPerRow: row, rowsPerImage: h }, [w, h, d]); dev.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ);
      const src = new Uint16Array(b.getMappedRange()), out = new Float32Array(w * h * d * 4), H = half();
      for (let r = 0, o = 0; r < h * d; r++) { let i = r * row / 2; for (let x = 0; x < w * 4; x++) out[o++] = H[src[i++]]; }
      b.destroy(); return out;
    }

    // The averaged force on every wall cell, in lattice units: x, y, z and the weight of the average.
    async wallForces() {
      const dev = this.dev, b = dev.createBuffer({ size: this.mean.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), e = dev.createCommandEncoder();
      e.copyBufferToBuffer(this.mean, 0, b, 0, b.size); dev.queue.submit([e.finish()]); await b.mapAsync(GPUMapMode.READ); const out = new Float32Array(b.getMappedRange()).slice(); b.destroy(); return out;
    }

    // Queues a force reading. Call the returned function after submit; it resolves to [Fx,Fy,Fz] in lattice units.
    force(enc) {
      const slot = this.read.find(r => !r.busy); if (!slot || !this.wallCells) return null; const half = this.groups * 16;
      const p = enc.beginComputePass(); p.setPipeline(this.k.force); p.setBindGroup(0, this.bgForce[this.side]); p.dispatchWorkgroups(this.groups); p.end();
      enc.copyBufferToBuffer(this.out, 0, slot.b, 0, half); this.step(enc, 1); // the solver flips slightly every other step, so average a pair
      const q = enc.beginComputePass(); q.setPipeline(this.k.force); q.setBindGroup(0, this.bgForce[this.side]); q.dispatchWorkgroups(this.groups); q.end();
      enc.copyBufferToBuffer(this.out, 0, slot.b, half, half); slot.busy = true;
      return async () => {
        try {
          await slot.b.mapAsync(GPUMapMode.READ); const d = new Float32Array(slot.b.getMappedRange()); let x = 0, y = 0, z = 0;
          for (let i = 0; i < d.length; i += 4) { x += d[i]; y += d[i + 1]; z += d[i + 2]; }
          slot.b.unmap(); return [x / 2, y / 2, z / 2];
        } catch (e) { return null; } finally { slot.busy = false; }
      };
    }

    // Drag coefficient from a lattice force and the frontal area of the cells.
    coefficient(F) { return F / (0.5 * this.U * this.U * Math.max(1, this.frontalCells)); }

    destroy() { [this.params, this.mask, ...this.f, this.cells, this.index, this.normals, this.memory, this.mean, this.dub, this.out, ...this.read.map(r => r.b), ...this.tex, ...this.dummy, ...(this.stats || []), ...(this.extra ? [this.extra] : [])].forEach(o => o.destroy()); }
  }
  return { LBM, C, W, STEP, FIELD, FORCE, DERIVE, pipeline };
})();
if (typeof module !== 'undefined') module.exports = Solver;
