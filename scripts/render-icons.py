#!/usr/bin/env python3
"""Render assets/icon.svg to extension/icons/icon-{16,32,48,128}.png.

Uses Playwright's Chromium (pip install playwright && playwright install
chromium), which the UI tests need anyway, so no SVG rasterizer is required.
"""

from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SVG = (ROOT / "assets" / "icon.svg").read_text(encoding="utf-8")

with sync_playwright() as p:
    browser = p.chromium.launch()
    for size in (16, 32, 48, 128):
        page = browser.new_page(viewport={"width": size, "height": size}, device_scale_factor=1)
        page.set_content(
            "<style>html,body{margin:0;background:transparent}svg{display:block;width:%dpx;height:%dpx}</style>%s"
            % (size, size, SVG)
        )
        out = ROOT / "extension" / "icons" / ("icon-%d.png" % size)
        page.locator("svg").screenshot(path=str(out), omit_background=True)
        print("Wrote", out)
    (ROOT / "extension" / "icons" / "icon.svg").write_text(SVG, encoding="utf-8")
    browser.close()
