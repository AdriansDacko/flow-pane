"""Runs a sphere and a cube through the GPU solver in a browser and prints the drag coefficients.

Needs `pip install playwright` and `playwright install chromium`. Without a graphics card it falls back to a slow
software one, so the shapes here are small.
"""
import asyncio
import json
import pathlib

from playwright.async_api import async_playwright

CASES = {
    'sphere at Reynolds number 100': {'nx': 64, 'ny': 48, 'nz': 48, 'sphere': [22, 24, 24, 6], 'nu': 0.012, 'nur': 0.012, 'batches': 12, 'per': 100},
    'cube at Reynolds number 100,000': {'nx': 64, 'ny': 40, 'nz': 40, 'box': [18, 14, 14, 30, 26, 26], 'nu': 5e-4, 'nur': 1.2e-5, 'batches': 8, 'per': 100},
}


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=['--enable-unsafe-webgpu', '--use-webgpu-adapter=swiftshader', '--allow-file-access-from-files'])
        page = await browser.new_page()
        page.on('console', lambda m: print('  log', m.text[:400]))
        await page.goto(pathlib.Path(__file__).with_name('phys.html').resolve().as_uri())
        for name, case in CASES.items():
            r = await page.evaluate('c => run(c)', case)
            print(f"{name}: Cd {r['cd'][-1]} on {r['cells']} cells, {r['mlups']} million cell updates per second", json.dumps(r['cd']), flush=True)
        await browser.close()

asyncio.run(main())
