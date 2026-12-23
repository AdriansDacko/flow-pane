// Turns a triangle mesh into solid cells for the solver.
// Works on closed parts, overlapping bodies in assemblies, and thin or open sheets.
'use strict';
const Voxel = (() => {

  // tri: Float32Array, 9 numbers per triangle, already in cell units.
  // Returns Uint8Array(nx*ny*nz), 1 = solid.
  function solidify(tri, nx, ny, nz) {
    const N = nx * ny * nz, votes = new Uint8Array(N);
    const dim = [nx, ny, nz], stride = [1, nx, nx * ny];
    for (let a = 0; a < 3; a++) sweep(tri, a, dim, stride, votes);
    const solid = new Uint8Array(N);
    for (let i = 0; i < N; i++) solid[i] = votes[i] >= 2 ? 1 : 0;
    return solid;
  }

  // Shoot one ray along axis a through the centre of every column and mark what is inside.
  function sweep(tri, a, dim, stride, votes) {
    const b = (a + 1) % 3, c = (a + 2) % 3;
    const nb = dim[b], nc = dim[c], na = dim[a];
    // Tiny offset so rays do not run exactly along model edges.
    const jb = 0.5 + 1.3717e-4, jc = 0.5 + 2.1931e-4;
    let cap = 1 << 16, n = 0;
    let col = new Int32Array(cap), pos = new Float32Array(cap), sgn = new Int8Array(cap);
    const count = new Int32Array(nb * nc + 1);
    for (let t = 0; t < tri.length; t += 9) {
      const ax = tri[t + a], bx = tri[t + b], cx = tri[t + c];
      const ay = tri[t + 3 + a], by = tri[t + 3 + b], cy = tri[t + 3 + c];
      const az = tri[t + 6 + a], bz = tri[t + 6 + b], cz = tri[t + 6 + c];
      const area = (by - bx) * (cz - cx) - (bz - bx) * (cy - cx);
      if (!(Math.abs(area) > 1e-12)) continue;
      const b0 = Math.max(0, Math.ceil(Math.min(bx, by, bz) - jb)), b1 = Math.min(nb - 1, Math.floor(Math.max(bx, by, bz) - jb));
      if (b0 > b1) continue;
      const c0 = Math.max(0, Math.ceil(Math.min(cx, cy, cz) - jc)), c1 = Math.min(nc - 1, Math.floor(Math.max(cx, cy, cz) - jc));
      const s = area > 0 ? 1 : -1;
      for (let j = c0; j <= c1; j++) {
        const q = j + jc;
        for (let i = b0; i <= b1; i++) {
          const p = i + jb;
          const w0 = ((by - p) * (cz - q) - (bz - p) * (cy - q)) * s;
          const w1 = ((bz - p) * (cx - q) - (bx - p) * (cz - q)) * s;
          const w2 = ((bx - p) * (cy - q) - (by - p) * (cx - q)) * s;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          if (n === cap) {
            cap *= 2;
            const c2 = new Int32Array(cap); c2.set(col); col = c2;
            const p2 = new Float32Array(cap); p2.set(pos); pos = p2;
            const s2 = new Int8Array(cap); s2.set(sgn); sgn = s2;
          }
          const k = i + nb * j;
          col[n] = k; pos[n] = (w0 * ax + w1 * ay + w2 * az) / (w0 + w1 + w2); sgn[n] = s;
          count[k + 1]++; n++;
        }
      }
    }
    for (let k = 0; k < nb * nc; k++) count[k + 1] += count[k];
    const fill = count.slice(), P = new Float32Array(n), S = new Int8Array(n);
    for (let i = 0; i < n; i++) { const d = fill[col[i]]++; P[d] = pos[i]; S[d] = sgn[i]; }

    for (let j = 0; j < nc; j++) for (let i = 0; i < nb; i++) {
      const k = i + nb * j, lo = count[k], hi = count[k + 1];
      if (lo === hi) continue;
      for (let m = lo + 1; m < hi; m++) { // insertion sort, columns are short
        const pv = P[m], sv = S[m]; let q = m - 1;
        while (q >= lo && P[q] > pv) { P[q + 1] = P[q]; S[q + 1] = S[q]; q--; }
        P[q + 1] = pv; S[q + 1] = sv;
      }
      const base = i * stride[b] + j * stride[c];
      let sum = 0; for (let m = lo; m < hi; m++) sum += S[m];
      const mode = sum === 0 ? 0 : ((hi - lo) % 2 === 0 ? 1 : 2); // 0 normals agree, 1 odd-even, 2 open sheet
      if (mode === 2) {
        for (let m = lo; m < hi; m++) mark(Math.floor(P[m]), base);
        continue;
      }
      let wind = 0, start = 0;
      for (let m = lo; m < hi; m++) {
        const was = wind;
        if (mode === 0) wind -= S[m]; else wind = wind ? 0 : 1;
        if (was === 0 && wind !== 0) start = P[m];
        else if (was !== 0 && wind === 0) {
          const s0 = Math.max(0, Math.ceil(start - 0.5)), s1 = Math.min(na - 1, Math.floor(P[m] - 0.5));
          if (s0 > s1) { if (P[m] - start > 1e-3) mark(Math.floor((start + P[m]) / 2), base); }
          else for (let q = s0; q <= s1; q++) votes[base + q * stride[a]]++;
        }
      }
    }
    // Walls thinner than a cell must still block the flow, so they always count.
    function mark(q, base) { if (q >= 0 && q < na) votes[base + q * stride[a]] = 8; }
  }

  // Surface bodies have no inside, so they become a wall one cell thick with air on both sides.
  // Every triangle marks the cells it crosses, seen along all three axes. Adds to solid.
  // Closed surface bodies come in as solids instead. Several open ones that enclose a space are filled by sealCavities.
  function addSheets(tri, solid, nx, ny, nz) {
    const dim = [nx, ny, nz], stride = [1, nx, nx * ny], sheet = new Set();
    for (let a = 0; a < 3; a++) {
      const b = (a + 1) % 3, c = (a + 2) % 3, nb = dim[b], nc = dim[c], na = dim[a], jb = 0.5 + 1.3717e-4, jc = 0.5 + 2.1931e-4;
      for (let t = 0; t < tri.length; t += 9) {
        const ax = tri[t + a], bx = tri[t + b], cx = tri[t + c], ay = tri[t + 3 + a], by = tri[t + 3 + b], cy = tri[t + 3 + c], az = tri[t + 6 + a], bz = tri[t + 6 + b], cz = tri[t + 6 + c];
        const area = (by - bx) * (cz - cx) - (bz - bx) * (cy - cx); if (!(Math.abs(area) > 1e-12)) continue; const s = area > 0 ? 1 : -1;
        const b0 = Math.max(0, Math.ceil(Math.min(bx, by, bz) - jb)), b1 = Math.min(nb - 1, Math.floor(Math.max(bx, by, bz) - jb)), c0 = Math.max(0, Math.ceil(Math.min(cx, cy, cz) - jc)), c1 = Math.min(nc - 1, Math.floor(Math.max(cx, cy, cz) - jc));
        for (let j = c0; j <= c1; j++) for (let i = b0; i <= b1; i++) {
          const p = i + jb, q = j + jc, w0 = ((by - p) * (cz - q) - (bz - p) * (cy - q)) * s, w1 = ((bz - p) * (cx - q) - (bx - p) * (cz - q)) * s, w2 = ((bx - p) * (cy - q) - (by - p) * (cx - q)) * s;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue; const h = Math.floor((w0 * ax + w1 * ay + w2 * az) / (w0 + w1 + w2)); if (h < 0 || h >= na) continue;
          const k = i * stride[b] + j * stride[c] + h * stride[a]; sheet.add(k); solid[k] = 1;
        }
      }
    }
    // Where two wall cells only touch along an edge, air could slip through diagonally. Fill one of the two corners.
    for (const k of sheet) {
      const at = [k % nx, ((k / nx) | 0) % ny, (k / (nx * ny)) | 0];
      for (let a = 0; a < 2; a++) for (let b = a + 1; b < 3; b++) for (const s of [1, -1]) {
        const y = at[b] + s; if (at[a] + 1 >= dim[a] || y < 0 || y >= dim[b]) continue; const i = k + stride[a], j = k + s * stride[b];
        if (solid[i + s * stride[b]] && !solid[i] && !solid[j]) solid[i] = 1;
      }
    }
  }

  // Fill closed cavities: the flow can never get in, so do not waste cells on them.
  function sealCavities(solid, nx, ny, nz) {
    const N = nx * ny * nz, seen = new Uint8Array(N), stack = new Int32Array(N);
    let sp = 0; const nxy = nx * ny;
    stack[sp++] = N - 1; seen[N - 1] = 1;
    while (sp) {
      const i = stack[--sp], x = i % nx, y = ((i / nx) | 0) % ny, z = (i / nxy) | 0;
      if (x > 0 && !seen[i - 1] && !solid[i - 1]) { seen[i - 1] = 1; stack[sp++] = i - 1; }
      if (x < nx - 1 && !seen[i + 1] && !solid[i + 1]) { seen[i + 1] = 1; stack[sp++] = i + 1; }
      if (y > 0 && !seen[i - nx] && !solid[i - nx]) { seen[i - nx] = 1; stack[sp++] = i - nx; }
      if (y < ny - 1 && !seen[i + nx] && !solid[i + nx]) { seen[i + nx] = 1; stack[sp++] = i + nx; }
      if (z > 0 && !seen[i - nxy] && !solid[i - nxy]) { seen[i - nxy] = 1; stack[sp++] = i - nxy; }
      if (z < nz - 1 && !seen[i + nxy] && !solid[i + nxy]) { seen[i + nxy] = 1; stack[sp++] = i + nxy; }
    }
    let filled = 0;
    for (let i = 0; i < N; i++) if (!seen[i] && !solid[i]) { solid[i] = 1; filled++; }
    return filled;
  }

  // True surface direction beside every wall cell, taken from the triangles around it.
  // index: cell -> wall number + 1. Returns [nx, ny, nz, smooth] per wall cell; smooth is 0 at sharp edges.
  function wallNormals(tri, index, count, nx, ny, nz) {
    const out = new Float32Array(count * 4), same = new Float32Array(count), bend = new Float32Array(count), R = 1.8; let vol = 0;
    for (let t = 0; t < tri.length; t += 9) vol += tri[t] * (tri[t+4]*tri[t+8] - tri[t+5]*tri[t+7]) - tri[t+1] * (tri[t+3]*tri[t+8] - tri[t+5]*tri[t+6]) + tri[t+2] * (tri[t+3]*tri[t+7] - tri[t+4]*tri[t+6]);
    const turn = vol < 0 ? -1 : 1; // some meshes are inside out
    // Pass 1 averages the surfaces that face the cell. Pass 2 asks how much of the nearby surface bends away from that.
    for (let pass = 1; pass <= 2; pass++) {
      for (let t = 0; t < tri.length; t += 9) {
        const ax = tri[t], ay = tri[t+1], az = tri[t+2], ux = tri[t+3]-ax, uy = tri[t+4]-ay, uz = tri[t+5]-az, vx = tri[t+6]-ax, vy = tri[t+7]-ay, vz = tri[t+8]-az;
        let mx = uy*vz-uz*vy, my = uz*vx-ux*vz, mz = ux*vy-uy*vx; const len = Math.sqrt(mx*mx + my*my + mz*mz); if (!(len > 1e-10)) continue;
        const k = turn / len; mx *= k; my *= k; mz *= k;
        const n = Math.max(1, Math.min(2000, Math.ceil(Math.sqrt(Math.max(ux*ux+uy*uy+uz*uz, vx*vx+vy*vy+vz*vz, (ux-vx)**2+(uy-vy)**2+(uz-vz)**2)) / 0.7))), a = len / 2 / (n * n);
        for (let i = 0; i < n; i++) for (let j = 0; j < 2 * (n - i) - 1; j++) { // centres of n*n equal small triangles
          const h = j >> 1, o = j & 1 ? 2 / 3 : 1 / 3, p = (i + o) / n, q = (h + o) / n, x = ax + ux*p + vx*q, y = ay + uy*p + vy*q, z = az + uz*p + vz*q;
          const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z);
          for (let dz = -1; dz <= 1; dz++) { const Z = cz + dz; if (Z < 0 || Z >= nz) continue; for (let dy = -1; dy <= 1; dy++) { const Y = cy + dy; if (Y < 0 || Y >= ny) continue; for (let dx = -1; dx <= 1; dx++) {
            const X = cx + dx; if (X < 0 || X >= nx) continue; const w = index[X + nx * (Y + ny * Z)] - 1; if (w < 0) continue;
            const ex = X + 0.5 - x, ey = Y + 0.5 - y, ez = Z + 0.5 - z, g = (R - Math.sqrt(ex*ex + ey*ey + ez*ez)) * a; if (g <= 0) continue; const b = w * 4;
            if (pass === 1) { if (ex*mx + ey*my + ez*mz > 0) { out[b] += mx*g; out[b+1] += my*g; out[b+2] += mz*g; } continue; }
            const c = mx*out[b] + my*out[b+1] + mz*out[b+2];
            if (c > 0.9) same[w] += g; else if (c > -0.5) bend[w] += g * Math.min(1, (0.9 - c) / 0.2); // the far side of a thin panel does not count as an edge
          } } }
        }
      }
      for (let w = 0, b = 0; w < count; w++, b += 4) {
        if (pass === 1) { const l = Math.hypot(out[b], out[b+1], out[b+2]); if (l > 0) { out[b] /= l; out[b+1] /= l; out[b+2] /= l; } }
        else { const e = bend[w] / (same[w] + bend[w] + 1e-9), c = Math.max(0, Math.min(1, (e - 0.04) / 0.14)); out[b+3] = same[w] > 0 ? 1 - c * c * (3 - 2 * c) : 0; }
      }
    }
    return out;
  }

  return { solidify, addSheets, sealCavities, wallNormals };
})();
if (typeof module !== 'undefined') module.exports = Voxel;
