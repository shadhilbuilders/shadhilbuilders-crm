"""Regenerate the Shadhil CRM PWA icon set from public/icons/brand-icon.png.

The artwork in brand-icon.png is the compact stacked lockup (art 143x73 inside
192x192). Every installed-app icon is derived from that same artwork so the
home screen shows the real mark, centred and at a sane fill, instead of the
tiny 27%-wide blip the old maskable-512 rendered.

Usage: python3 scripts/build-pwa-icons.py
"""
from pathlib import Path

from PIL import Image, ImageFilter

HERE = Path(__file__).resolve().parent.parent
ICONS = HERE / "public" / "icons"
BRAND_ICON = ICONS / "brand-icon.png"
BG = (255, 255, 255, 255)  # brand-icon.png sits on white; keep it

# target file -> (canvas px, art width as a fraction of the canvas)
TARGETS = {
    "icon-192.png": (192, 0.80),
    "icon-512.png": (512, 0.80),
    "apple-touch-180.png": (180, 0.80),
    # Android masks maskable icons to a circle of 80% canvas diameter, so the
    # art has to stay well inside that safe zone. 0.64 leaves a comfortable
    # ring on every shape (circle, squircle, rounded square).
    "maskable-512.png": (512, 0.64),
}


def art_box(im: Image.Image) -> tuple[int, int, int, int]:
    """Tight bbox of everything that is not background."""
    rgb = im.convert("RGBA")
    px = rgb.load()
    w, h = rgb.size
    xs: list[int] = []
    ys: list[int] = []
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a > 10 and (r < 245 or g < 245 or b < 245):
                xs.append(x)
                ys.append(y)
    return min(xs), min(ys), max(xs) + 1, max(ys) + 1


def main() -> None:
    src = Image.open(BRAND_ICON).convert("RGBA")
    box = art_box(src)
    art = src.crop(box)
    print(f"source art: {art.size[0]}x{art.size[1]} from {BRAND_ICON.name}")

    for name, (canvas_px, fill) in TARGETS.items():
        target_w = round(canvas_px * fill)
        target_h = round(art.size[1] * target_w / art.size[0])
        # Two-step resample keeps letterform edges cleaner than a single jump.
        mid = art.resize((target_w * 2, target_h * 2), Image.LANCZOS)
        scaled = mid.resize((target_w, target_h), Image.LANCZOS)
        scaled = scaled.filter(ImageFilter.UnsharpMask(radius=1.1, percent=55, threshold=2))

        canvas = Image.new("RGBA", (canvas_px, canvas_px), BG)
        canvas.alpha_composite(
            scaled, ((canvas_px - target_w) // 2, (canvas_px - target_h) // 2)
        )
        out = ICONS / name
        canvas.save(out, "PNG", optimize=True)
        print(f"wrote {name}: {canvas_px}px canvas, art {target_w}x{target_h} "
              f"({round(fill * 100)}% wide) -> {out.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
