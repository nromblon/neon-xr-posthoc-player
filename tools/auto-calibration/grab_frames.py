import sys, av, numpy as np
from PIL import Image
path, out_prefix = sys.argv[1], sys.argv[2]
times = [float(t) for t in sys.argv[3].split(',')]
c = av.open(path); s = c.streams.video[0]
tiles = []
for t in times:
    c.seek(int(t / s.time_base), stream=s, any_frame=False, backward=True)
    for f in c.decode(s):
        if f.time >= t:
            tiles.append(f.to_ndarray(format='rgb24')[::4, ::4]); break
grid = np.concatenate([np.concatenate(tiles[i:i+3], axis=1) for i in range(0, len(tiles), 3)], axis=0)
Image.fromarray(grid).save(out_prefix + '.png')
print('saved', out_prefix + '.png', grid.shape)
