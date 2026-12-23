// Small line and bar charts for the results tab.
'use strict';
const Plots = (() => {
  const NS = 'http://www.w3.org/2000/svg', el = (n, a, t) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); if (t !== undefined) e.textContent = t; return e; };
  function ticks(lo, hi, n) { const raw = (hi - lo) / n || 1, p = 10 ** Math.floor(Math.log10(raw)), k = raw / p, step = (k < 1.5 ? 1 : k < 3.5 ? 2 : k < 7.5 ? 5 : 10) * p, out = []; for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-6; v += step) out.push(Math.abs(v) < step * 1e-6 ? 0 : v); return out; }
  const show = v => { const a = Math.abs(v); return a === 0 ? '0' : a >= 1000 ? Math.round(v).toLocaleString('en') : String(+v.toPrecision(3)); };
  // d: { x: {name}, y: {name}, series: [{ name, color, faint, points: [[x, y]...] }], bars: true|false, across: true when y is the free variable }
  function draw(box, d) {
    box.replaceChildren(); const all = d ? d.series.flatMap(s => s.points) : []; if (all.length < 2) { const p = document.createElement('p'); p.className = 'why'; p.textContent = d && d.wait || 'This fills in once the flow has settled.'; box.append(p); return; }
    const W = Math.max(200, box.clientWidth), H = 178, m = { l: 40, r: 10, t: 8, b: 32 }, w = W - m.l - m.r, h = H - m.t - m.b;
    let [x0, x1, y0, y1] = [Math.min(...all.map(p => p[0])), Math.max(...all.map(p => p[0])), Math.min(...all.map(p => p[1])), Math.max(...all.map(p => p[1]))];
    if (d.zero !== false) { if (d.across) { x0 = Math.min(0, x0); x1 = Math.max(0, x1); } else { y0 = Math.min(0, y0); y1 = Math.max(0, y1); } } const padY = (y1 - y0 || 1) * 0.06; if (!d.across) { if (y1 > 0) y1 += padY; if (y0 < 0) y0 -= padY; } if (x1 === x0) x1 += 1; if (y1 === y0) y1 += 1;
    const X = v => m.l + (v - x0) / (x1 - x0) * w, Y = v => m.t + h - (v - y0) / (y1 - y0) * h, svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `${d.y.name} against ${d.x.name}` });
    for (const v of ticks(y0, y1, 4)) { svg.append(el('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'axis' : 'grid' }), el('text', { x: m.l - 5, y: Y(v) + 4, 'text-anchor': 'end' }, show(v))); }
    for (const v of ticks(x0, x1, Math.max(3, Math.round(w / 70)))) { if (d.across) svg.append(el('line', { x1: X(v), x2: X(v), y1: m.t, y2: m.t + h, class: v === 0 ? 'axis' : 'grid' })); svg.append(el('text', { x: X(v), y: H - 18, 'text-anchor': 'middle' }, show(v))); }
    svg.append(el('text', { x: m.l + w / 2, y: H - 4, 'text-anchor': 'middle' }, d.x.name));
    if (d.bars) { const s = d.series[0], bw = Math.max(1, w / s.points.length - 2); for (const [x, y] of s.points) { const a = Y(Math.max(0, y)), b = Y(Math.min(0, y)); svg.append(el('rect', { x: X(x) - bw / 2, y: a, width: Math.min(24, bw), height: Math.max(0.5, b - a), rx: Math.min(2, bw / 4), fill: s.color })); } }
    for (const s of d.bars ? d.series.slice(1) : d.series) svg.append(el('polyline', { points: s.points.map(p => X(p[0]).toFixed(1) + ',' + Y(p[1]).toFixed(1)).join(' '), fill: 'none', stroke: s.color, 'stroke-width': s.faint ? 1.5 : 2, 'stroke-opacity': s.faint ? 0.55 : 1, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', ...(s.faint ? { 'stroke-dasharray': '5 3' } : {}) }));
    const cross = el('line', { class: 'cross', visibility: 'hidden' }), tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true; svg.append(cross);
    const head = document.createElement('div'); head.className = 'plotkey'; head.append(Object.assign(document.createElement('span'), { textContent: d.y.name }));
    if (d.series.length > 1) for (const s of d.series) { const k = document.createElement('span'), i = document.createElement('i'); i.style.background = s.color; if (s.faint) i.style.opacity = 0.55; k.append(i, s.name); head.append(k); }
    svg.addEventListener('pointermove', e => { const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * W / r.width, py = (e.clientY - r.top) * H / r.height, at = p => d.across ? Math.abs(Y(p[1]) - py) : Math.abs(X(p[0]) - px);
      const near = d.series.map(s => s.points.length ? [s, s.points.reduce((a, b) => at(b) < at(a) ? b : a)] : null).filter(Boolean), [, p] = near[0];
      for (const [k, v] of Object.entries(d.across ? { x1: m.l, x2: W - m.r, y1: Y(p[1]), y2: Y(p[1]) } : { x1: X(p[0]), x2: X(p[0]), y1: m.t, y2: m.t + h })) cross.setAttribute(k, v); cross.setAttribute('visibility', 'visible');
      tip.replaceChildren(...[d.across ? `${d.y.name}: ${show(p[1])}` : `${d.x.name}: ${show(p[0])}`, ...near.map(([s, q]) => `${s.name}: ${show(d.across ? q[0] : q[1])}`)].map(t => Object.assign(document.createElement('div'), { textContent: t }))); tip.hidden = false;
      const tx = d.across ? px : X(p[0]); tip.style.left = Math.min(W - 130, Math.max(0, tx + (tx > W / 2 ? -140 : 10))) + 'px'; tip.style.top = '26px'; });
    svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); }); box.append(head, svg, tip);
  }
  return { draw };
})();
