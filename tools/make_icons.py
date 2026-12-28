#!/usr/bin/env python3
"""Generate CurlPilot PNG icons with only the Python standard library.

Draws a blue rounded square with a white ">_" prompt glyph.
Usage: python3 tools/make_icons.py
"""
import os
import struct
import zlib


def write_png(path, size, pixel):
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            row.extend(pixel(x, y, size))
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as f:
        f.write(png)


def pixel(x, y, size):
    u, v = x / size, y / size
    # rounded corners
    r = 0.18
    cx = min(max(u, r), 1 - r)
    cy = min(max(v, r), 1 - r)
    if (u - cx) ** 2 + (v - cy) ** 2 > r ** 2 and (u < r or u > 1 - r) and (v < r or v > 1 - r):
        return (0, 0, 0, 0)
    # blue gradient background
    t = (u + v) / 2
    bg = (int(37 + 30 * t), int(99 - 20 * t), int(235 - 40 * t), 255)

    # ">" chevron: two thick diagonal strokes
    def near_segment(px, py, x1, y1, x2, y2, w):
        dx, dy = x2 - x1, y2 - y1
        length2 = dx * dx + dy * dy
        s = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / length2))
        qx, qy = x1 + s * dx, y1 + s * dy
        return (px - qx) ** 2 + (py - qy) ** 2 <= w ** 2

    white = (255, 255, 255, 255)
    if near_segment(u, v, 0.24, 0.30, 0.48, 0.50, 0.055):
        return white
    if near_segment(u, v, 0.48, 0.50, 0.24, 0.70, 0.055):
        return white
    # "_" underscore
    if 0.56 <= u <= 0.80 and 0.655 <= v <= 0.725:
        return white
    return bg


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    icons_dir = os.path.join(os.path.dirname(here), "icons")
    os.makedirs(icons_dir, exist_ok=True)
    for size in (16, 32, 48, 128):
        path = os.path.join(icons_dir, "icon%d.png" % size)
        write_png(path, size, pixel)
        print("wrote", path)


if __name__ == "__main__":
    main()
