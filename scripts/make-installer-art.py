"""Draw the NSIS installer artwork in the player's own colours.

The stock electron-builder installer is a white wizard with a blue progress
bar, which reads as "some other program" the moment it opens. This script
paints two bitmaps that NSIS accepts so the first window a user sees already
looks like Aurora:

  installerHeader.bmp   150x57   the strip along the top of every page
  installerSidebar.bmp  164x314  the panel on the welcome and finish pages

Both are drawn at 2x and downsampled, because Pillow's text and gradients look
ragged at native size. Run with the bundled runtime:

    runtime\\python\\python.exe scripts\\make-installer-art.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# Pillow is only present in the pruned backup of the old runtime, not in the
# slim one; fall back to it rather than adding a dependency to the build.
for candidate in (
    os.environ.get("AURORA_PIL"),
    r"C:\Users\ataraxia\aurora-backup\site-packages-pruned",
):
    if candidate and Path(candidate).is_dir() and candidate not in sys.path:
        sys.path.insert(0, candidate)

try:
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
except ImportError:  # pragma: no cover - only hit on a machine without Pillow
    sys.exit("Pillow not found; set AURORA_PIL to a site-packages directory that has it")

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "build"

# Straight from ui/css/tokens.css so the installer and the app agree.
BG = (13, 14, 16)
SURFACE = (23, 25, 29)
INK = (232, 234, 237)
INK_3 = (138, 143, 152)
ACCENT = (224, 164, 94)
ACCENT_DIM = (122, 84, 44)

SCALE = 3


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    """A system font that exists on every Windows install."""
    names = (
        ["seguibl.ttf", "segoeuib.ttf", "arialbd.ttf"] if bold
        else ["segoeui.ttf", "arial.ttf"]
    )
    for name in names:
        for folder in (r"C:\Windows\Fonts", os.environ.get("WINDIR", r"C:\Windows") + r"\Fonts"):
            path = Path(folder) / name
            if path.is_file():
                try:
                    return ImageFont.truetype(str(path), size)
                except OSError:
                    continue
    return ImageFont.load_default()


def glow(size: tuple[int, int], centre: tuple[float, float], radius: float,
         colour: tuple[int, int, int], strength: int = 150) -> Image.Image:
    """A soft radial light, drawn small and blurred up."""
    w, h = size
    layer = Image.new("RGB", (w, h), (0, 0, 0))
    draw = ImageDraw.Draw(layer)
    steps = 26
    for step in range(steps, 0, -1):
        ratio = step / steps
        alpha = int(strength * (1 - ratio) ** 2)
        if alpha <= 0:
            continue
        r = radius * ratio
        box = (centre[0] - r, centre[1] - r, centre[0] + r, centre[1] + r)
        draw.ellipse(box, fill=tuple(int(c * alpha / 255) for c in colour))
    return layer.filter(ImageFilter.GaussianBlur(radius * 0.28))


def wave_bars(draw: ImageDraw.ImageDraw, origin: tuple[float, float],
              height: float, bar: float, gap: float, colour) -> None:
    """The little equaliser mark that stands for the player."""
    x, y = origin
    # Hand-tuned amplitudes: a symmetric swell reads better than random.
    amplitudes = [0.34, 0.58, 0.88, 1.0, 0.72, 0.46, 0.28]
    for index, amp in enumerate(amplitudes):
        h = height * amp
        top = y + (height - h) / 2
        left = x + index * (bar + gap)
        draw.rounded_rectangle(
            (left, top, left + bar, top + h),
            radius=bar / 2,
            fill=colour,
        )


def header() -> Image.Image:
    """150x57 strip: the mark, then the name. Kept very quiet on purpose."""
    w, h = 150 * SCALE, 57 * SCALE
    img = Image.new("RGB", (w, h), BG)
    draw = ImageDraw.Draw(img)

    # A single accent light behind the left edge, so the strip is not flat.
    img.paste(glow((w, h), (w * 0.06, h * 0.5), h * 1.6, ACCENT, 120), (0, 0),
              glow((w, h), (w * 0.06, h * 0.5), h * 1.6, ACCENT, 120).convert("L"))

    wave_bars(draw, (14 * SCALE, h * 0.28), h * 0.44, 2.2 * SCALE, 2.4 * SCALE, ACCENT)
    draw.text((58 * SCALE, h * 0.30), "Aurora", font=font(15 * SCALE, bold=True), fill=INK)
    draw.text((58 * SCALE, h * 0.62), "music player", font=font(8 * SCALE), fill=INK_3)
    return img.resize((150, 57), Image.LANCZOS)


def sidebar() -> Image.Image:
    """164x314 panel: a soft dark field with the mark and one line of copy."""
    w, h = 164 * SCALE, 314 * SCALE
    img = Image.new("RGB", (w, h), BG)
    draw = ImageDraw.Draw(img)

    # Two overlapping lights: amber low-left, a cooler one high-right. Enough
    # to feel like the app's gradient background without shouting at the user.
    warm = glow((w, h), (w * 0.16, h * 0.80), w * 1.5, ACCENT, 168)
    cool = glow((w, h), (w * 0.95, h * 0.10), w * 1.2, (72, 96, 128), 96)
    img.paste(warm, (0, 0), warm.convert("L"))
    img.paste(cool, (0, 0), cool.convert("L"))

    # A hairline down the inner edge separates the panel from the page.
    draw.line([(w - 2, 0), (w - 2, h)], fill=(38, 41, 46), width=2)

    wave_bars(draw, (22 * SCALE, h * 0.30), h * 0.115, 3.4 * SCALE, 4.0 * SCALE, ACCENT)
    draw.text((22 * SCALE, h * 0.455), "Aurora", font=font(21 * SCALE, bold=True), fill=INK)
    draw.text((22 * SCALE, h * 0.545), "музыка", font=font(11 * SCALE), fill=INK_3)
    draw.text((22 * SCALE, h * 0.615), "без лишнего", font=font(11 * SCALE), fill=INK_3)

    # Version, bottom-left: useful when someone reports a bad install.
    version = _version()
    if version:
        draw.text((22 * SCALE, h - 34 * SCALE), f"версия {version}",
                  font=font(9 * SCALE), fill=(104, 109, 118))
    return img.resize((164, 314), Image.LANCZOS)


def uninstaller_sidebar() -> Image.Image:
    """164x314 panel for the uninstaller, deliberately plainer."""
    w, h = 164 * SCALE, 314 * SCALE
    img = Image.new("RGB", (w, h), BG)
    draw = ImageDraw.Draw(img)
    warm = glow((w, h), (w * 0.5, h * 0.34), w * 1.3, ACCENT_DIM, 120)
    img.paste(warm, (0, 0), warm.convert("L"))
    draw.line([(w - 2, 0), (w - 2, h)], fill=(38, 41, 46), width=2)
    wave_bars(draw, (22 * SCALE, h * 0.30), h * 0.115, 3.4 * SCALE, 4.0 * SCALE, (150, 112, 68))
    draw.text((22 * SCALE, h * 0.455), "Aurora", font=font(21 * SCALE, bold=True), fill=INK)
    draw.text((22 * SCALE, h * 0.545), "до встречи", font=font(11 * SCALE), fill=INK_3)
    return img.resize((164, 314), Image.LANCZOS)


def _version() -> str:
    try:
        import json
        with (ROOT / "package.json").open(encoding="utf-8") as handle:
            return str(json.load(handle).get("version") or "")
    except Exception:  # noqa: BLE001
        return ""


def main() -> None:
    BUILD.mkdir(parents=True, exist_ok=True)
    targets = {
        "installerHeader.bmp": header(),
        "installerSidebar.bmp": sidebar(),
        "uninstallerSidebar.bmp": uninstaller_sidebar(),
    }
    for name, image in targets.items():
        path = BUILD / name
        image.save(path, format="BMP")
        print(f"{name}: {image.size[0]}x{image.size[1]}, {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()