"""Crops the Spreadconnect print files to their drawings and writes each edition's print position.

tools/render-prints.html?target=spreadconnect draws every edition on Spreadconnect's whole print area
(hoodie 20: front 389.7 x 280.3 mm, back 389.7 x 489.8 mm) into prints/spreadconnect/{front,back}/.
Spreadconnect trims transparent margins and stretches what is left into the size an order gives, so every
file must be cropped tight and sent with its own position. This script:

  - crops each PNG to its drawing (in place; run it once after each render),
  - shrinks a drawing that is bigger than Spreadconnect's DD maximum (350 x 450 mm), keeping its centre,
  - writes prints/spreadconnect/positions.json:
      { "front": { "1": {offsetX, offsetY, width, height}, ... }, "back": { ... } }
    in mm from the print area's top-left, ready for an order's configurations[].position.

    python -I tools/crop-spreadconnect.py
"""
import json
import pathlib

from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent / "prints" / "spreadconnect"
DPI = 300
AREA = {"front": (389.7, 280.3), "back": (389.7, 489.8)}   # mm
MAX = (349.5, 449.5)   # DD print limit is 350 x 450 mm; Spreadconnect rounds up, so stay 0.5 mm under
MM = 25.4 / DPI                                             # mm per pixel


def main():
    positions, report = {"front": {}, "back": {}}, []
    for side in ("front", "back"):
        for f in sorted((ROOT / side).glob(f"SP076-*-{side}.png")):
            ed = int(f.name.split("-")[1])
            im = Image.open(f)
            aw, ah = AREA[side]
            if abs(im.width * MM - aw) > 1 or abs(im.height * MM - ah) > 1:
                raise SystemExit(f"{f.name} is {im.width}x{im.height} px, not the whole print area: already cropped? Re-render first.")
            box = im.getchannel("A").point(lambda a: 255 if a > 8 else 0).getbbox()
            if not box:
                raise SystemExit(f"{f.name} is empty")
            im = im.crop(box)
            x, y, w, h = box[0] * MM, box[1] * MM, im.width * MM, im.height * MM
            k = min(1.0, MAX[0] / w, MAX[1] / h)
            if k < 1:   # too big for Spreadconnect: same file, printed smaller around the same centre
                cx, cy = x + w / 2, y + h / 2
                w, h = w * k, h * k
                x, y = cx - w / 2, cy - h / 2
                report.append(f"{f.name}: shrunk to {k:.0%} ({w / 10:.1f} x {h / 10:.1f} cm)")
            if x < -0.01 or y < -0.01 or x + w > aw + 0.01 or y + h > ah + 0.01:
                raise SystemExit(f"{f.name} falls outside the print area")
            dpi = im.width / (w / 25.4)
            if dpi < 120:
                raise SystemExit(f"{f.name}: only {dpi:.0f} dpi at print size (Spreadconnect needs 120)")
            im.save(f, dpi=(round(dpi), round(dpi)), optimize=True)
            if f.stat().st_size > 10e6:
                raise SystemExit(f"{f.name} is over Spreadconnect's 10 MB limit")
            positions[side][str(ed)] = {k2: round(v, 2) for k2, v in
                                        (("offsetX", x), ("offsetY", y), ("width", w), ("height", h))}
    (ROOT / "positions.json").write_text(json.dumps(positions, indent=1))
    for side in positions:
        ws = [p["width"] for p in positions[side].values()]
        print(f"{side}: {len(ws)} files, drawing width {min(ws) / 10:.1f}-{max(ws) / 10:.1f} cm")
    print("\n".join(report) or "nothing needed shrinking")


if __name__ == "__main__":
    main()
