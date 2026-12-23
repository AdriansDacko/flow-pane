"""Checks that no wave can grow by itself in open air with the solver's collision rule.

Linear stability of the D3Q19 recursive regularised collision used in web/solver.js, next to the plain
second-order rule it replaced. That one lets waves about three cells long grow by more than 1% every step,
which shows up as sideways wobble of 20% of the air speed. Needs numpy.
"""
import numpy as np

C = np.array([[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1],[1,1,0],[-1,-1,0],[1,0,1],[-1,0,-1],
              [0,1,1],[0,-1,-1],[1,-1,0],[-1,1,0],[1,0,-1],[-1,0,1],[0,1,-1],[0,-1,1]], float)
s = np.abs(C).sum(1)
W = np.where(s == 0, 1/3, np.where(s == 1, 1/18, 1/36))
x, y, z = C.T
a, b, c = x*x - 1/3, y*y - 1/3, z*z - 1/3


def third(xxy, yzz, xyy, xzz, xxz, yyz):
    return (13.5*(a*y + c*y)*(xxy + yzz) + 4.5*(a*y - c*y)*(xxy - yzz) + 13.5*(b*x + c*x)*(xyy + xzz)
            + 4.5*(c*x - b*x)*(xzz - xyy) + 13.5*(a*z + b*z)*(xxz + yyz) + 4.5*(b*z - a*z)*(yyz - xxz))


def equilibrium(r, u, cubic):
    e = C @ u
    f = r*(1 + 3*e + 4.5*e*e - 1.5*u @ u)
    if cubic:
        p, q, t = u
        f = f + r*third(p*p*q, q*t*t, p*q*q, p*t*t, p*p*t, q*q*t)
    return W*f


def collide(f, nu, cubic):
    r = f.sum()
    u = C.T @ f / r
    P = (C.T*f) @ C - r*np.outer(u, u) - np.eye(3)*r/3
    P -= np.eye(3)*np.trace(P)/3
    g = 4.5*(P[0,0]*a + P[1,1]*b + P[2,2]*c + 2*(P[0,1]*x*y + P[0,2]*x*z + P[1,2]*y*z))
    if cubic:
        p, q, t = u
        g = g + third(2*p*P[0,1] + q*P[0,0], 2*t*P[1,2] + q*P[2,2], 2*q*P[0,1] + p*P[1,1],
                      2*t*P[0,2] + p*P[2,2], 2*p*P[0,2] + t*P[0,0], 2*q*P[1,2] + t*P[1,1])
    return equilibrium(r, u, cubic) + (1 - 1/(0.5 + 3*nu))*W*g


def growth(u, nu, cubic, waves):
    f, J, h = equilibrium(1.0, u, cubic), np.zeros((19, 19)), 1e-6
    for i in range(19):
        d = np.zeros(19)
        d[i] = h
        J[:, i] = (collide(f + d, nu, cubic) - collide(f - d, nu, cubic))/(2*h)
    return max(np.abs(np.linalg.eigvals(np.exp(-1j*(C @ k))[:, None]*J)).max() for k in waves) - 1


k = np.linspace(0, np.pi, 13)
waves = np.stack(np.meshgrid(k, k, k, indexing='ij'), -1).reshape(-1, 3)
ok = True
for u in ([0.1, 0, 0], [0.15, 0, 0]):
    old, new = (growth(np.array(u), 5e-4, cubic, waves) for cubic in (False, True))
    ok &= new < 1e-6
    print(f'air at {u[0]} cells per step: old rule {old:+.4f} per step, this solver {new:+.1e}')
print('stable' if ok else 'NOT STABLE')
raise SystemExit(0 if ok else 1)
