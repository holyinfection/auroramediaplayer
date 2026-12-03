"""Compose the header lockup: the window mark plus the Aurora wordmark.

The mark is the same shape the title bar draws in ui/index.html - a four-pointed
star with a filled centre - and the letters are Manrope 600 at the tracking the
title bar uses, so the README header matches the app instead of resembling it.

Everything is laid out in one coordinate space: the font's own, where the
baseline is y=0 and ascenders go negative. The mark is scaled to the cap height
and sits on that same baseline. Only the viewBox has to know about padding.
"""
import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.boundsPen import BoundsPen

REPO = Path(__file__).resolve().parent.parent
# Same source as the wordmark: the face the app ships, so a checkout is enough.
FONT = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO / 'ui' / 'fonts' / 'manrope-400.woff2'
OUT = Path(sys.argv[2]) if len(sys.argv) > 2 else REPO / 'docs' / 'img'
TEXT = 'Aurora'

WEIGHT = 600
TRACKING_EM = 0.014
FONT_SIZE = 100.0
PAD_EM = 0.13
GAP_EM = 0.20

# The star from ui/index.html, in its own 20x20 box centred on (10, 10).
MARK_BOX = 20.0


def measure(font):
    upem = font['head'].unitsPerEm
    scale = FONT_SIZE / upem
    hmtx = font['hmtx']
    cmap = font.getBestCmap()
    glyph_set = font.getGlyphSet()

    paths, x, bounds = [], 0.0, None
    for i, ch in enumerate(TEXT):
        name = cmap[ord(ch)]

        bp = BoundsPen(glyph_set)
        glyph_set[name].draw(TransformPen(bp, (scale, 0, 0, -scale, x, 0)))
        if bp.bounds:
            b = bp.bounds
            bounds = b if bounds is None else (
                min(bounds[0], b[0]), min(bounds[1], b[1]),
                max(bounds[2], b[2]), max(bounds[3], b[3]),
            )

        pen = SVGPathPen(glyph_set)
        glyph_set[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x, 0)))
        if (d := pen.getCommands()):
            paths.append(d)

        x += hmtx[name][0] * scale
        if i < len(TEXT) - 1:
            x += TRACKING_EM * FONT_SIZE

    return paths, x, bounds


def build(font, ink, out_path):
    paths, text_width, (min_x, min_y, max_x, max_y) = measure(font)
    cap = -min_y

    # Fit the 20-unit mark into the cap height and centre it on the cap box.
    mark_scale = cap / (MARK_BOX * 0.72)
    mark_w = MARK_BOX * mark_scale
    # The star is drawn around (10,10) in its own box, so its centre has to land
    # at half its width for the ink to start at x=0.
    mark_x = mark_w / 2
    mark_y = -cap / 2

    gap = FONT_SIZE * GAP_EM
    text_x = mark_w + gap

    pad = FONT_SIZE * PAD_EM
    vb_x = -pad
    vb_y = min_y - pad
    vb_w = text_x + text_width + pad * 2
    vb_h = (max_y - min_y) + pad * 2

    star = (
        f'<path d="M10 2.4 12.4 8.2 18.4 10 12.4 11.8 10 17.6 '
        f'7.6 11.8 1.6 10 7.6 8.2Z" fill="none" stroke="{ink}" '
        f'stroke-width="1.3" stroke-linejoin="round"/>'
        f'<circle cx="10" cy="10" r="1.6" fill="{ink}"/>'
    )
    text = '\n'.join(f'    <path d="{d}"/>' for d in paths)

    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="{vb_x:.2f} {vb_y:.2f} {vb_w:.2f} {vb_h:.2f}" width="{vb_w:.0f}" height="{vb_h:.0f}" role="img" aria-label="Aurora">
  <g transform="translate({mark_x:.2f},{mark_y:.2f}) scale({mark_scale:.4f}) translate(-10,-10)">
    {star}
  </g>
  <g fill="{ink}" transform="translate({text_x:.2f},0)">
{text}
  </g>
</svg>
'''
    out_path.write_text(svg, encoding='utf-8')
    print(f'{out_path.name}: viewBox {vb_w:.0f}x{vb_h:.0f}  mark {mark_w:.0f}  text {text_width:.0f}')


def main():
    font = TTFont(FONT)
    if 'fvar' in font:
        font = instantiateVariableFont(font, {'wght': WEIGHT}, inplace=False)
    OUT.mkdir(parents=True, exist_ok=True)
    build(font, '#15171a', OUT / 'lockup-light.svg')
    build(font, '#f2f4f7', OUT / 'lockup-dark.svg')


if __name__ == '__main__':
    main()