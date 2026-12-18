# -*- coding: utf-8 -*-
"""把动图（gif / webp）抽几帧拼成一张带时间标注的图，给识图模型看。

只管这一件事：输入本地图片路径 → 输出一张拼图的路径，stdout 打一行 JSON。
静态图（png / jpg / 单帧 gif）也走这里：只有一帧时铺一张图出来。

用法：
    python gif_sidecar.py --path a.gif --max-frames 5 --max-width 1600 --out-dir shots
"""
import argparse
import json
import math
import os
import sys
import time

try:
    from PIL import Image, ImageDraw, ImageFont
except Exception as e:  # Pillow 没装：照旧打 JSON，让宿主那边报得清楚
    print(json.dumps({"status": "error", "message": "缺 Pillow：%s" % e}, ensure_ascii=False))
    sys.exit(0)

GAP = 6
BG = (18, 18, 18)
LABEL_BG = (18, 18, 18, 205)
LABEL_FG = (255, 208, 110, 255)
MAX_BYTES = 25 * 1024 * 1024
MAX_FRAMES_HARD = 3000


def _font(size=15):
    names = (
        "arialbd.ttf", "arial.ttf", "seguisb.ttf",
        "DejaVuSans-Bold.ttf", "DejaVuSans.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    )
    for name in names:
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    return ImageFont.load_default()


def _to_rgb(im):
    """透明底铺到深灰上，别让透明区变成黑块或者花。"""
    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
        rgba = im.convert("RGBA")
        bg = Image.new("RGBA", rgba.size, (24, 24, 24, 255))
        return Image.alpha_composite(bg, rgba).convert("RGB")
    return im.convert("RGB")


def _pick_indices(n_frames, want):
    """均匀取 want 帧（含首尾）。"""
    want = max(1, min(want, n_frames))
    if want == 1:
        return [0]
    out = []
    for i in range(want):
        idx = int(round(i * (n_frames - 1) / float(want - 1)))
        if not out or out[-1] != idx:
            out.append(idx)
    return out


def _sample(img, n_frames, want):
    """顺序走一遍帧，记下被选中的那几帧和它们的开始时间（秒）。

    PIL 的 seek 本来就是顺序解码，直接整段走完最省事：既能拿到每帧 duration
    算出真实时间，也不用反复从头 seek。帧数上限在 main 里挡过了。
    """
    targets = set(_pick_indices(n_frames, want))
    out = []
    t = 0.0
    for i in range(n_frames):
        img.seek(i)
        if i in targets:
            out.append((i, _to_rgb(img.copy()), t))
        d = img.info.get("duration")
        t += (float(d) if d else 100.0) / 1000.0
    return out, t


def _pack(samples, out_path, max_width):
    """拼成一张图：格子按行列排，每格左上角写帧号和时间。"""
    count = len(samples)
    if count == 1:
        _i, frame, _t = samples[0]
        w, h = frame.size
        if w > max_width:
            r = max_width / float(w)
            frame = frame.resize((max_width, max(1, int(round(h * r)))), Image.LANCZOS)
        frame.save(out_path)
        return [frame.size[0], frame.size[1]]

    cols = max(1, int(math.ceil(math.sqrt(count))))
    cell_w = 640
    cell_max_h = 640
    tiles = []
    for i, frame, t in samples:
        w, h = frame.size
        tw = min(cell_w, w)
        th = max(1, int(round(h * tw / float(w))))
        if th > cell_max_h:
            th = cell_max_h
            tw = max(1, int(round(w * th / float(h))))
        tiles.append((i, frame.resize((tw, th), Image.LANCZOS), t))

    rows = [tiles[i:i + cols] for i in range(0, count, cols)]
    row_hs = [max(tile.size[1] for _i, tile, _t in row) for row in rows]
    canvas_w = cols * cell_w + GAP * (cols + 1)
    canvas_h = sum(row_hs) + GAP * (len(rows) + 1)
    canvas = Image.new("RGB", (canvas_w, canvas_h), BG)
    pen = ImageDraw.Draw(canvas, "RGBA")
    font = _font(15)

    y = GAP
    for row, rh in zip(rows, row_hs):
        x = GAP
        for i, tile, t in row:
            tw, th = tile.size
            ty = y + max(0, (rh - th) // 2)
            canvas.paste(tile, (x + (cell_w - tw) // 2, ty))
            label = "#%d  %.2fs" % (i + 1, t)
            box = pen.textbbox((0, 0), label, font=font)
            lx, ly = x + 3, ty + 2
            pen.rectangle((lx - 2, ly - 1, lx + (box[2] - box[0]) + 2,
                           ly + (box[3] - box[1]) + 2), fill=LABEL_BG)
            pen.text((lx, ly), label, fill=LABEL_FG, font=font)
            x += cell_w + GAP
        y += rh + GAP

    if canvas.width > max_width:
        r = max_width / float(canvas.width)
        canvas = canvas.resize((max_width, max(1, int(round(canvas.height * r)))), Image.LANCZOS)
    canvas.save(out_path)
    return [canvas.size[0], canvas.size[1]]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--path", required=True)
    ap.add_argument("--max-frames", type=int, default=5)
    ap.add_argument("--max-width", type=int, default=1600)
    ap.add_argument("--out-dir", required=True)
    a = ap.parse_args()

    def fail(msg):
        print(json.dumps({"status": "error", "message": msg}, ensure_ascii=False))
        sys.exit(0)

    src = os.path.abspath(a.path)
    if not os.path.isfile(src):
        fail("文件不存在：%s" % src)
    try:
        size_bytes = os.path.getsize(src)
    except OSError as e:
        fail("读不了文件大小：%s" % e)
    if size_bytes > MAX_BYTES:
        fail("文件太大（%.1f MB，上限 25 MB）" % (size_bytes / 1048576.0))

    try:
        img = Image.open(src)
    except Exception as e:
        fail("打不开这张图：%s" % e)

    n_frames = int(getattr(img, "n_frames", 1) or 1)
    animated = bool(getattr(img, "is_animated", False)) and n_frames > 1
    if n_frames > MAX_FRAMES_HARD:
        fail("帧数太多（%d 帧，上限 %d 帧）" % (n_frames, MAX_FRAMES_HARD))

    want = max(1, min(12, int(a.max_frames or 5)))
    max_width = max(400, min(4096, int(a.max_width or 1600)))

    try:
        samples, total_t = _sample(img, n_frames, want)
    except Exception as e:
        fail("抽帧失败：%s" % e)
    if not samples:
        fail("一帧都没抽出来")

    try:
        os.makedirs(a.out_dir, exist_ok=True)
    except Exception as e:
        fail("出图目录建不出来：%s" % e)
    out = os.path.join(a.out_dir, "gif-%d-%d.png" % (int(time.time() * 1000), os.getpid()))
    try:
        cw, ch = _pack(samples, out, max_width)
    except Exception as e:
        fail("拼图失败：%s" % e)

    print(json.dumps({
        "status": "ok",
        "path": out,
        "frames": len(samples),
        "total_frames": n_frames,
        "animated": animated,
        "duration": round(total_t, 2),
        "picked": [{"i": i + 1, "t": round(t, 2)} for i, _f, t in samples],
        "size": [cw, ch],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
