"""Rigenera icone PWA, favicon e splash con il gradiente del marchio (npm run brand:assets).

Il glifo viene dal PNG bianco usato come maschera. Ogni immagine è disegnata
a 4x e poi ridotta, così i bordi restano puliti.
"""
from PIL import Image, ImageDraw
import pathlib

ROOT = str(pathlib.Path(__file__).resolve().parents[1])
PUBLIC = f"{ROOT}/app/frontend/public"
MASK = f"{PUBLIC}/logo/logo-mark-white.png"

STOPS = [(0.0, (58, 165, 245)), (0.55, (31, 99, 232)), (1.0, (28, 60, 184))]  # 135deg


def gradient(size):
    """Gradiente diagonale 135°: dall'angolo in alto a sinistra a quello in basso a destra."""
    w, h = size
    small = Image.new("RGB", (w, h))
    px = small.load()
    for y in range(h):
        for x in range(w):
            t = (x / max(1, w - 1) + y / max(1, h - 1)) / 2
            col = STOPS[-1][1]
            for k in range(len(STOPS) - 1):
                p0, c0 = STOPS[k]
                p1, c1 = STOPS[k + 1]
                if p0 <= t <= p1:
                    lt = (t - p0) / (p1 - p0)
                    col = tuple(round(c0[i] + (c1[i] - c0[i]) * lt) for i in range(3))
                    break
            px[x, y] = col
    return small


def glyph(size):
    """Glifo bianco trasparente, lato `size`."""
    mask = Image.open(MASK).convert("RGBA").resize((size, size), Image.LANCZOS)
    white = Image.new("RGBA", (size, size), (255, 255, 255, 255))
    white.putalpha(mask.getchannel("A"))
    return white


def icon(size, ratio=0.62, radius_ratio=0.22, background=True, out=None):
    s = size * 4
    canvas = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    if background:
        tile = gradient((s, s)).convert("RGBA")
        mask = Image.new("L", (s, s), 0)
        ImageDraw.Draw(mask).rounded_rectangle(
            [0, 0, s - 1, s - 1], radius=round(s * radius_ratio), fill=255
        )
        canvas.paste(tile, (0, 0), mask)
    g = glyph(round(s * ratio))
    canvas.alpha_composite(g, ((s - g.width) // 2, (s - g.height) // 2))
    img = canvas.resize((size, size), Image.LANCZOS)
    if out:
        img.save(f"{PUBLIC}/{out}")
        print("scritto", out)


# Icone normali: riquadro arrotondato e glifo al 62%.
icon(192, out="icon-192.png")
icon(512, out="icon-512.png")

# Maskable: nessun angolo arrotondato, glifo più piccolo (zona sicura 80%).
icon(192, ratio=0.5, radius_ratio=0.0, out="icon-192-maskable.png")
icon(512, ratio=0.5, radius_ratio=0.0, out="icon-512-maskable.png")

# iOS applica la sua maschera: quadrato pieno, senza trasparenza.
icon(180, ratio=0.6, radius_ratio=0.0, out="apple-touch-icon.png")

# Favicon: quadrato pieno, leggibile a 16 px.
icon(32, ratio=0.7, radius_ratio=0.18, out="favicon-32x32.png")
icon(16, ratio=0.72, radius_ratio=0.18, out="favicon-16x16.png")

# Splash nativo Android: il PNG è disegnato su background_color piatto, quindi
# qui niente fondo (altrimenti si vede un quadrato). Solo glifo bianco.
icon(512, ratio=0.6, radius_ratio=0.0, background=False, out="icon-splash.png")

# favicon.ico multi-risoluzione: base 256 px, poi 16/32/48.
base = 256
canvas = Image.new("RGBA", (base, base), (0, 0, 0, 0))
tile = gradient((base, base)).convert("RGBA")
mask = Image.new("L", (base, base), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, base - 1, base - 1], radius=round(base * 0.18), fill=255)
canvas.paste(tile, (0, 0), mask)
g = glyph(round(base * 0.7))
canvas.alpha_composite(g, ((base - g.width) // 2, (base - g.height) // 2))
canvas.save(f"{PUBLIC}/favicon.ico", format="ICO", sizes=[(16, 16), (32, 32), (48, 48)])
print("scritto favicon.ico")
