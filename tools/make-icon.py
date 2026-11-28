"""Render the Aurora app icon to PNG and ICO.

The mark is the same four-point star used in the titlebar, drawn as a cut
aperture on a graphite tile. It is generated here so the icon can be
regenerated at any size without a binary asset in the repo.
"""

from __future__ import annotations

import struct
from pathlib import Path

from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "build"
SIZES = [16, 24, 32, 48, 64, 128, 256, 512]


def star_points(cx: float, cy: float, outer: float, inner: float, points: int = 4):
    """Four-point star, tips on the axes."""
    out = []
    import math

    for i in range(points * 2):
        radius = outer if i % 2 == 0 else inner
        angle = math.pi / 2 * (i / 2) - math.pi / 2
        out.append((cx + math.cos(angle) * radius, cy + math.sin(angle) * radius))
    return out


def render(size: int) -> Image.Image:
    scale = 8                      # draw big, then downsample for clean edges
    px = size * scale
    img = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Rounded graphite tile with a subtle vertical tone shift.
    radius = int(px * 0.225)
    for y in range(px):
        t = y / max(1, px - 1)
        top = (32, 31, 30)
        bottom = (19, 18, 17)
        color = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        d.line([(0, y), (px, y)], fill=color + (255,))
    mask = Image.new("L", (px, px), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, px - 1, px - 1], radius=radius, fill=255)
    img.putalpha(mask)
    # Hairline inside the edge, for weight on light backgrounds. Drawn on the
    # tile before the rounded mask clips it, so no white rim survives.
    d.rounded_rectangle(
        [int(px * 0.018), int(px * 0.018), px - 1 - int(px * 0.018), px - 1 - int(px * 0.018)],
        radius=radius - int(px * 0.018),
        outline=(255, 255, 255, 20),
        width=max(1, int(px * 0.006)),
    )

    # Amber star, the one bright thing on the tile.
    cx = cy = px / 2
    outer = px * 0.315
    inner = px * 0.086
    d.polygon(star_points(cx, cy, outer, inner), fill=(224, 164, 94, 255))

    # Dark pivot at the centre so the star reads as an aperture.
    r = px * 0.052
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(24, 23, 22, 255))

    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    images = {size: render(size) for size in SIZES}

    for size, image in images.items():
        image.save(OUT / f"icon-{size}.png")

    # icon.png is what electron-builder picks up for the window on Linux/macOS.
    images[512].save(OUT / "icon.png")

    # ICO with every size packed in; Windows picks the right one.
    ico_sizes = [s for s in SIZES if s <= 256]
    images[256].save(
        OUT / "icon.ico",
        format="ICO",
        sizes=[(s, s) for s in ico_sizes],
    )

    # A small preview strip so the mark can be checked by eye.
    strip = Image.new("RGBA", (256 * 3 + 40, 256), (18, 17, 16, 255))
    for i, size in enumerate((16, 32, 256)):
        tile = render(size)
        strip.paste(tile, (20 + i * 256 - (0 if i < 2 else 0), 0), tile)
    # Fallback: simple side-by-side of the real sizes.
    strip = Image.new("RGBA", (16 + 32 + 48 + 64 + 20 * 5, 72), (18, 17, 16, 255))
    x = 20
    for size in (16, 32, 48, 64):
        tile = render(size)
        strip.paste(tile, (x, (72 - size) // 2), tile)
        x += size + 20
    strip.save(OUT / "icon-preview.png")

    print("written:", ", ".join(p.name for p in sorted(OUT.glob("icon*"))))


if __name__ == "__main__":
    main()
