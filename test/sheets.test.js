// Surface bodies: thin walls that hold the air back, hollow when open and solid when closed.
const V = require('../web/voxel.js'), n = 64, at = (x, y, z) => x + n * (y + n * z); let bad = 0;
const check = (name, ok, say) => { console.log((ok ? 'ok    ' : 'WRONG ') + name + (say === undefined ? '' : ': ' + say)); if (!ok) bad++; };
function dome(r, from, to, m = 60) { const t = [], p = (i, j) => { const a = from + (to - from) * i / m, b = Math.PI * j / m; return [32 + r * Math.sin(a) * Math.cos(b), 32 + r * Math.sin(a) * Math.sin(b), 32 + r * Math.cos(a)]; };
  for (let i = 0; i < m; i++) for (let j = 0; j < 2 * m; j++) t.push(...p(i, j), ...p(i + 1, j), ...p(i + 1, j + 1), ...p(i, j), ...p(i + 1, j + 1), ...p(i, j + 1)); return new Float32Array(t); }
function flood(solid, start, diagonal) { // every cell air can reach, also through edges when diagonal
  const seen = new Uint8Array(n ** 3), todo = [start], step = []; seen[start] = 1; for (let c = 0; c < 27; c++) { const d = [c % 3 - 1, ((c / 3) | 0) % 3 - 1, ((c / 9) | 0) - 1], s = Math.abs(d[0]) + Math.abs(d[1]) + Math.abs(d[2]); if (s === 1 || diagonal && s === 2) step.push(d); }
  while (todo.length) { const i = todo.pop(), x = i % n, y = ((i / n) | 0) % n, z = (i / n / n) | 0; for (const [a, b, c] of step) { const X = x + a, Y = y + b, Z = z + c; if (X < 0 || Y < 0 || Z < 0 || X >= n || Y >= n || Z >= n) continue; const k = at(X, Y, Z); if (!seen[k] && !solid[k]) { seen[k] = 1; todo.push(k); } } } return seen; }
const make = tri => { const s = new Uint8Array(n ** 3); V.addSheets(tri, s, n, n, n); return s; }, count = s => s.reduce((a, b) => a + b, 0), r = 20.3;

let s = make(dome(r, 0, Math.PI));
check('surfaces all around keep air out, also diagonally', !flood(s, at(32, 32, 32), true)[0]);
V.sealCavities(s, n, n, n); check('and the space inside is filled', s[at(32, 32, 32)] === 1, (count(s) / (4 / 3 * Math.PI * r ** 3)).toFixed(3) + ' of the true volume');
s = make(dome(r, 0, Math.PI / 2)); const wall = count(s); V.sealCavities(s, n, n, n);
check('open dome stays hollow', s[at(32, 32, 40)] === 0 && count(s) === wall, wall + ' wall cells, area ' + Math.round(2 * Math.PI * r * r));
check('open dome lets air in from below only', flood(s, 0, true)[at(32, 32, 40)] === 1 && !flood((() => { const q = s.slice(); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) q[at(x, y, 31)] = 1; return q; })(), at(32, 32, 40), true)[at(1, 1, 60)]);
check('the old way filled that dome', V.solidify(dome(r, 0, Math.PI / 2), n, n, n)[at(32, 32, 40)] === 1);
for (const deg of [0, 17, 45, 60, 90]) { // a tilted sheet across the whole box must split it in two
  const c = Math.cos(deg * Math.PI / 180), q = Math.sin(deg * Math.PI / 180), P = (u, v) => [32.2 + u * c * 60, 32.3 + u * q * 60, 32 + v * 60], t = new Float32Array([...P(-1, -1), ...P(1, -1), ...P(1, 1), ...P(-1, -1), ...P(1, 1), ...P(-1, 1)]), w = make(t), side = [Math.round(32 + 14 * q), Math.round(32 - 14 * c), 32], other = [Math.round(32 - 14 * q), Math.round(32 + 14 * c), 32];
  check(`flat sheet at ${deg} degrees has no gap`, !flood(w, at(...side), true)[at(...other)], count(w) + ' cells'); }
console.log(bad ? bad + ' WRONG' : 'all right'); process.exit(bad ? 1 : 0);
