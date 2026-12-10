"""Makes the small pictures shown in customer emails: mail/SP076-NNN.png.

Each one is that edition's back print (from prints/spreadconnect/back/), trimmed to the artwork and set on the
same near-black as the email card, 840 px wide (sharp at 420 px on retina screens).
Run from the project folder after re-rendering prints:  python tools/make-mail-images.py
tools/build-site.mjs then publishes mail/ at https://sp076.com/mail/.
"""
import pathlib
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC, OUT = ROOT / "prints" / "spreadconnect" / "back", ROOT / "mail"   # the files Spreadconnect prints
BG, WIDTH, MARGIN = (17, 17, 17, 255), 840, 0.06

OUT.mkdir(exist_ok=True)
count = 0
for f in sorted(SRC.glob("SP076-*-back.png")):
    if f.name.startswith("SP076-000"):
        continue
    art = Image.open(f).convert("RGBA")
    box = art.getchannel("A").getbbox()
    if not box:
        continue
    art = art.crop(box)
    side = int(max(art.size) * (1 + 2 * MARGIN))
    card = Image.new("RGBA", (side, side), BG)
    card.alpha_composite(art, ((side - art.width) // 2, (side - art.height) // 2))
    card = card.convert("RGB").resize((WIDTH, WIDTH), Image.LANCZOS)
    card.quantize(colors=64, method=Image.Quantize.MEDIANCUT).save(OUT / f.name.replace("-back", ""), optimize=True)
    count += 1
print(f"{count} email images in {OUT}")
