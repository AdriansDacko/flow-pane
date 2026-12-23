const V=require('../web/voxel.js');
function sphere(cx,cy,cz,r,n=48,flip=false){const t=[];const p=(i,j)=>{const a=Math.PI*i/n,b=2*Math.PI*j/(2*n);return[cx+r*Math.sin(a)*Math.cos(b),cy+r*Math.sin(a)*Math.sin(b),cz+r*Math.cos(a)]};
for(let i=0;i<n;i++)for(let j=0;j<2*n;j++){const a=p(i,j),b=p(i+1,j),c=p(i+1,j+1),d=p(i,j+1);if(i<n-1)t.push(...(flip?[...a,...c,...b]:[...a,...b,...c]));if(i>0)t.push(...(flip?[...a,...d,...c]:[...a,...c,...d]))}return t}
function box(x0,y0,z0,x1,y1,z1){const v=[[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]];const q=[[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]];const t=[];for(const[a,b,c,d]of q)t.push(...v[a],...v[b],...v[c],...v[a],...v[c],...v[d]);return t}
const cnt=s=>s.reduce((a,b)=>a+b,0);
const run=(t,n=64)=>V.solidify(new Float32Array(t),n,n,n);
let r=20,ex=4/3*Math.PI*r**3;
console.log('sphere',(cnt(run(sphere(32,32,32,r)))/ex).toFixed(4));
console.log('sphere inverted normals',(cnt(run(sphere(32,32,32,r,48,true)))/ex).toFixed(4));
let a=sphere(32,32,32,r); for(let i=0;i<a.length;i+=27){const s=a.slice(i+3,i+6);for(let k=0;k<3;k++){a[i+3+k]=a[i+6+k];a[i+6+k]=s[k]}} console.log('sphere 1/3 flipped tris',(cnt(run(a))/ex).toFixed(4));
console.log('box 20x10x30',cnt(run(box(10,10,10,30,20,40))),'expected 6000');
console.log('two touching boxes',cnt(run([...box(10,10,10,20,20,20),...box(20,10,10,30,20,20)])),'expected 2000');
console.log('two overlapping boxes',cnt(run([...box(10,10,10,20,20,20),...box(15,10,10,30,20,20)])),'expected 2000');
let s=run(box(10.4,5,5,10.6,25,25)); console.log('0.2-cell thin plate',cnt(s),'expected ~400');
let h=[...box(10.4,10.4,10.4,30.6,30.6,30.6),...box(10.6,10.6,10.6,30.4,30.4,30.4)]; // inner box same orientation: make hollow by flipping
const inner=box(10.6,10.6,10.6,30.4,30.4,30.4);for(let i=0;i<inner.length;i+=9){for(let k=0;k<3;k++){const q=inner[i+3+k];inner[i+3+k]=inner[i+6+k];inner[i+6+k]=q}}
let hs=run([...box(10.4,10.4,10.4,30.6,30.6,30.6),...inner]);const shell=cnt(hs);const f=V.sealCavities(hs,64,64,64);console.log('hollow thin-wall box: wall',shell,'filled',f,'(leak-free if filled ~ 18^3..20^3)');
let open=box(10.4,10.4,10.4,30.6,30.6,30.6).slice(18);console.log('open box (one face missing) cells',cnt(run(open)));
// thin 45deg plate watertight? 
{const c=Math.SQRT1_2,o=[];const b=box(-15,-.1,5,15,.1,60);for(let i=0;i<b.length;i+=3){const x=b[i],y=b[i+1];o.push(32+c*x-c*y,32+c*x+c*y,b[i+2])}const q=run(o);let gap=0;for(let k=20;k<21;k++)for(let x=24;x<40;x++){let n=0;for(let y=0;y<64;y++)n+=q[x+64*(y+64*k)];if(!n)gap++}console.log('45deg thin plate gaps',gap)}
const n=256,big=sphere(128,64,64,40,500);console.log('tris',big.length/9);console.time('voxel 4.2M cells');const S=V.solidify(new Float32Array(big),256,128,128);console.timeEnd('voxel 4.2M cells');console.time('seal');V.sealCavities(S,256,128,128);console.timeEnd('seal');
