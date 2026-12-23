// Everything that can be coloured: its name, colours, range and unit, and the shader code that reads it.
'use strict';
const Fields = (() => {
  // range is in free-stream terms: speeds as a share of the free speed U, pressures as a share of ½ρU²,
  // spin as a share of U/D and U²/D², where D is the size of the part seen from the front.
  const list = [
    { id: 'speed', name: 'Speed', range: [0, 1.6], map: 'flow', unit: 'speed' },
    { id: 'u', name: 'Speed along the flow', range: [-0.6, 1.6], map: 'along', unit: 'speed', signed: true },
    { id: 'v', name: 'Sideways speed', range: [-0.6, 0.6], map: 'swing', unit: 'speed', signed: true },
    { id: 'w', name: 'Vertical speed', range: [-0.6, 0.6], map: 'swing', unit: 'speed', signed: true },
    { id: 'cp', name: 'Pressure', range: [-1.2, 1], map: 'press', unit: 'pressure', signed: true },
    { id: 'cp0', name: 'Total pressure', range: [-0.2, 1], map: 'loss', unit: 'pressure', signed: true },
    { id: 'vort', name: 'Vorticity', range: [0, 12], map: 'heat', unit: 'spin', extra: true },
    { id: 'vortx', name: 'Streamwise vorticity', range: [-6, 6], map: 'swing', unit: 'spin', signed: true, extra: true },
    { id: 'q', name: 'Q-criterion (vortices)', range: [0, 20], map: 'heat', unit: 'spin2', extra: true },
    { id: 'turb', name: 'Turbulence intensity', range: [0, 0.3], map: 'heat', unit: 'percent', extra: true },
  ];
  const index = Object.fromEntries(list.map((f, i) => [f.id, i]));

  const even = s => s.split(' ').map((h, i, a) => [i / (a.length - 1), h]);
  const maps = {
    flow: [[0, '244ac8'], [0.28, '4f9be8'], [0.594, 'e6ecee'], [0.656, 'e6ecee'], [0.81, 'ffa855'], [1, 'e84a1c']], // white is the free speed
    along: [[0, '7a1f8f'], [0.26, 'e79be0'], [0.274, '1d3da8'], [0.5, '4f9be8'], [0.705, 'e6ecee'], [0.75, 'e6ecee'], [0.86, 'ffa855'], [1, 'e84a1c']], // purple flows backwards
    swing: [[0, '1c43b8'], [0.27, '5f9fe6'], [0.5, 'd9dcdf'], [0.73, 'f2a058'], [1, 'c93f12']],
    press: [[0, '0b7a62'], [0.386, '62bda3'], [0.545, 'd9dcdf'], [0.705, 'e28fb8'], [1, 'b81d70']], // green sucks, magenta pushes
    loss: [[0, '3b0f5c'], [0.35, 'a0337a'], [0.65, 'ee7a5a'], [0.9, 'fbd9a5'], [1, 'e6ecee']],
    heat: [[0, '101820'], [0.12, '233b66'], [0.35, '7a3a8c'], [0.6, 'd8546a'], [0.82, 'f9a35a'], [1, 'fdf3c4']],
    rainbow: even('30123b 4145ab 4675ed 39a2fc 1bcfd4 24eca6 61fc6c a4fc3b d1e834 f3c63a fe9b2d f36315 d93806 b11901 7a0402'),
    viridis: even('440154 482878 3e4989 31688e 26828e 1f9e89 35b779 6ece58 b5de2b fde725'),
    grey: [[0, '1a1f24'], [1, 'f4f6f7']],
  };
  const rows = Object.keys(maps), rgb = h => [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
  const css = name => `linear-gradient(90deg,${maps[name].map(([t, h]) => `#${h} ${(t * 100).toFixed(1)}%`).join(',')})`;
  function pixels() { // one row of 256 colours per map
    const d = new Uint8Array(256 * rows.length * 4);
    rows.forEach((r, y) => { const m = maps[r]; for (let x = 0; x < 256; x++) { const t = x / 255; let i = 1; while (i < m.length - 1 && t > m[i][0]) i++;
      const k = Math.max(0, Math.min(1, (t - m[i - 1][0]) / (m[i][0] - m[i - 1][0]))), a = rgb(m[i - 1][1]), b = rgb(m[i][1]); d.set([...a.map((v, c) => Math.round(v + (b[c] - v) * k)), 255], (y * 256 + x) * 4); } });
    return d;
  }

  const WGSL = `
fn scalar(id:i32, p:vec3f) -> f32 {
  if (id > 5) { let e = textureSampleLevel(extra, smp, p / V.dim.xyz, 0.0); switch id { case 6: { return e.y; } case 7: { return e.x; } case 8: { return e.z; } default: { return e.w; } } }
  let a = air(p);
  switch id { case 0: { return length(a.xyz); } case 1: { return a.x; } case 2: { return a.y; } case 3: { return a.z; } case 4: { return a.w; } default: { return a.w + dot(a.xyz, a.xyz); } }
}
fn level(id:i32, v:f32) -> f32 { let r = V.range[id]; return clamp((v - r.x) * r.y, 0.0, 1.0); }
fn paint(id:i32, v:f32) -> vec3f { return textureSampleLevel(ramps, smp, vec2f((level(id, v) * 255.0 + 0.5) / 256.0, (V.range[id].z + 0.5) / ${rows.length}.0), 0.0).rgb; }
`;

  // Turns a stored value into the unit on screen. c: { speed (km/h), rho, D (m), units: 'kmh' | 'ms' | 'coef' }
  function unit(id, c) {
    const u = list[index[id]].unit, ms = c.speed / 3.6, coef = c.units === 'coef';
    if (u === 'percent') return { k: 100, name: '%' };
    if (u === 'speed') return coef ? { k: 1, name: '× free speed' } : c.units === 'ms' ? { k: ms, name: 'm/s' } : { k: c.speed, name: 'km/h' };
    if (u === 'pressure') return coef ? { k: 1, name: id === 'cp' ? 'Cp' : 'Cp total' } : { k: 0.5 * c.rho * ms * ms, name: 'Pa' };
    if (u === 'spin') return coef ? { k: 1, name: 'U/D' } : { k: ms / c.D, name: '1/s' };
    return coef ? { k: 1, name: '(U/D)²' } : { k: (ms / c.D) ** 2, name: '1/s²' };
  }
  return { list, index, maps, rows, css, pixels, WGSL, unit, get: id => list[index[id]] };
})();
if (typeof module !== 'undefined') module.exports = Fields;
