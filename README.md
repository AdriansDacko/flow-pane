# Flow Pane

Live air flow around the part or assembly you have open in SOLIDWORKS. It runs on the graphics card in a task pane: open a part and the air starts moving, with nothing to mesh or set up first.

![Smoke, wake, surface flow lines, slice, vortices and streamwise vorticity around a sample car](docs/views.png)

## Install

1. Download this folder (on GitHub: Code > Download ZIP) and extract it.
2. Double-click `install.cmd` and click Yes when Windows asks for permission. If Windows says "Windows protected your PC", click More info, then Run anyway.
3. Start SOLIDWORKS and open a part. Flow Pane opens on the right.

An update works the same way. If SOLIDWORKS is open, restart it afterwards. If the pane does not appear, tick Flow Pane under Tools > Add-Ins. `uninstall.cmd` removes it.

It needs SOLIDWORKS 2020 or newer on Windows 10 or 11 and a graphics card with a current driver. The installer compiles the add-in on your PC from `addin/FlowPane.cs` against your own SOLIDWORKS version.

Teammates without SOLIDWORKS can open `web/index.html` in Edge or Chrome and drop an STL file (in mm) on it.

## First checks on your car

- **Air toward** (Setup): the direction the air travels. For a car that points to -X, choose +X.
- **Up**: Auto reads it from the view when you open the model. Change it if the car lies on its side.
- **Surfaces** count too. An open surface body is a thin wall with air on both sides, and a closed one is solid. Hide construction surfaces you don't want in the air, then press Reload.
- **Moving road**: turn it on for the whole car, with the wheels at the lowest point.

## What it shows

| | |
|---|---|
| Layers | Smoke lines, particles, a slice (along, flat or across) with colours, arrows and contour lines, an iso-surface, and the part itself. They can all be on together. |
| Quantities | Speed, its three components, pressure, total pressure, vorticity, streamwise vorticity, Q-criterion and turbulence intensity. Each layer can show any of them. |
| Part | Coloured by any quantity, flow lines on the surface like oil paint in a wind tunnel, or see-through. |
| Colours | Any background, four colour maps, ranges you can type, and units in km/h, m/s or coefficients. |
| Results | Drag, lift, side force, Cd, Cl, moments, the pressure and friction shares, power and Reynolds number. |
| Charts | Forces over time, where along the length the drag comes from, pressure along the middle, and the speed behind the part. A saved version stays in the charts for comparison. |
| One spot | Click the part or the slice to read the values there. |
| Save | Picture, video, numbers as CSV, and the whole 3D flow as VTK for ParaView. |
| Setup | 0.2 million cells up to what the graphics card holds, 1 to 200 km/h, side wind, nose up, air or water, moving road, and how much air surrounds the part. |

Useful iso-surfaces: **total pressure** wraps the wake, **speed along the flow = 0** wraps the air that runs backwards, and **Q-criterion** shows the vortices.

## Moving the view

It works like SOLIDWORKS and uses your own wheel direction and arrow key settings from there.

| | |
|---|---|
| Middle button | Turn. Middle-click a spot first to turn around it. |
| Ctrl / Shift / Alt + middle | Move / zoom / roll |
| Wheel | Zoom at the pointer |
| F, or double middle-click | Zoom to fit |
| Arrow keys, with Shift for 90° | Turn in steps |
| Ctrl + 1 to 7 | Front, back, left, right, top, bottom, isometric |

The left button turns too, for laptops. "Turn with the SOLIDWORKS view" in Setup keeps both views at the same angle.

## How far to trust it

Checked against known cases at 0.7 million cells:

| Shape | Flow Pane | Textbook |
|---|---|---|
| Cube, face to the air | Cd 1.25 to 1.4 | 1.05 |
| Sphere at Reynolds number 100 | Cd 1.42 | 1.09 |
| Streamlined body, 3 times longer than wide | Cd 0.02 | about 0.05 |
| Smooth sphere at Reynolds number 100,000 | Cd 0.08 | 0.47 |

The last one is a known limit: the wall model treats the air along the surface as already turbulent, so on smooth round shapes at low speed it lets go too late. Readings also depend on the cell size. The sample car read 0.65 at 49 mm cells and 0.44 at 33 mm, so use as many cells as your graphics card runs comfortably.

- **Good for** seeing where air separates, how big the wake is and where pressure builds up.
- **Usable with care** for comparing two versions of a shape. Keep the same cells, speed and road setting, press "Save to compare", change the model and wait for "Steady". Changes under 10% (20% below 1.5 million cells) are marked "unsure".
- **Not for** the final drag number. Use Ansys Fluent or SOLIDWORKS Flow Simulation for numbers you report.

It covers air or water flowing past a shape. It does not do flow through pipes, heat, or spinning wheels.

## How it works

- `web/solver.js`: a D3Q19 lattice Boltzmann solver in WebGPU with recursive regularised collision, a Smagorinsky turbulence model, and walls that follow the real surface angle with friction from the 1/7 power law. A coarse grid gives the first picture, then its flow is carried over to the full grid.
- `web/voxel.js`: turns the triangles into cells and finds the wall angles.
- `web/fields.js`, `web/scene.js`, `web/plots.js`, `web/app.js`: quantities and colours, drawing, charts, and the pane itself.
- `addin/FlowPane.cs`: reads the triangles SOLIDWORKS already has and hosts the page. It never edits or saves your model, and nothing is sent over the internet.

Tests: `node test/voxel.test.js`, `node test/sheets.test.js` and `node test/normals.test.js` check the cells, surface bodies and wall angles. `python test/phys.py` runs a sphere and a cube through the GPU solver, and `test/stability.py` checks that no wave grows by itself in open air.

The flow rests between frames so SOLIDWORKS can draw, and nearly stops when SOLIDWORKS is busy ("Giving way to SOLIDWORKS"). If your PC still feels slow, press Pause or use fewer cells.

If something goes wrong, details are in `%LOCALAPPDATA%\FlowPane\log.txt`.

## Licence

MIT, see `LICENSE`. The exception is `lib`, which holds Microsoft's WebView2 files under their own licence (`lib/LICENSE.txt`).
