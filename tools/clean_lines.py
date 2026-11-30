import sys, numpy as np
from PIL import Image
from scipy import ndimage as nd
src, out, scale = sys.argv[1], sys.argv[2], int(sys.argv[3])
W, P = 21.0, 44.0                                   # line width and line-to-line period (original px)
im = Image.open(src).convert('L'); a = np.asarray(im) > 128
a = nd.binary_closing(a, structure=np.ones((5, 5)))
lab, n = nd.label(a); sz = nd.sum(a, lab, range(1, n + 1)); a = lab == (1 + int(np.argmax(sz)))
sil = nd.binary_fill_holes(a)
sil = np.pad(sil, 110)                          # room around the shape so no arm touches the edge
im = Image.fromarray(sil)
big = np.asarray(Image.fromarray((sil * 255).astype(np.uint8)).resize((im.width * scale, im.height * scale), Image.BICUBIC), dtype=np.float32) / 255
big = nd.gaussian_filter(big, sigma=9 * scale) > 0.5     # rounds the cut-off arm end
d = nd.distance_transform_edt(big) / scale
yy, xx = np.mgrid[-12 * scale:12 * scale + 1, -12 * scale:12 * scale + 1]
disk = xx * xx + yy * yy <= (9 * scale) ** 2
ink = np.zeros(d.shape, np.float32)
k = 0
while True:
    R = d > k * P                                   # area inside the k-th line
    if k:
        R = nd.gaussian_filter(R.astype(np.float32), sigma=8 * scale) > 0.5   # smooth outline
        R = nd.binary_opening(R, structure=disk)                              # cut thin necks / slivers
        lab, n = nd.label(R)
        if n:
            sz = nd.sum(R, lab, range(1, n + 1))
            R = np.isin(lab, 1 + np.flatnonzero(sz >= (2.2 * W * scale) ** 2))
    if not R.any(): break
    dk = nd.distance_transform_edt(R) / scale       # depth inside this line's area
    band = np.clip(dk / 0.7, 0, 1) * np.clip((W - dk) / 0.7 + 0.5, 0, 1)
    ink = np.maximum(ink, band)
    k += 1
ink = nd.gaussian_filter(ink, sigma=0.8 * scale)
# centre on a square canvas with an even black margin
ys, xs = np.nonzero(ink > 0.05); y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
side = int(max(y1 - y0, x1 - x0) / 0.86)
can = np.zeros((side, side), np.float32)
oy, ox = (side - (y1 - y0)) // 2, (side - (x1 - x0)) // 2
can[oy:oy + y1 - y0 + 1, ox:ox + x1 - x0 + 1] = ink[y0:y1 + 1, x0:x1 + 1]
ink = can
Image.fromarray((np.clip(ink, 0, 1) * 255).astype(np.uint8)).save(out)
print('saved', k, 'lines')
