#!/usr/bin/env python3
"""Assemble a multi-resolution .ico from PNG frames.

Called by `generate-icons.sh`. Split out because `sips -s format ico` writes only a
single frame, and Windows scales an ICO badly when it has to resample one large frame
down to a 16px tray icon — each size needs to be present.

An interpreter is used here because an ICO is a binary container: a 6-byte header, a
16-byte directory entry per frame, then the payloads, with byte offsets that depend on
the sizes of everything before them. That's struct packing, not text munging.

Frames are stored as PNG rather than BMP. Windows has read PNG-in-ICO since Vista and it
keeps the alpha channel intact without the pre-multiplied-mask handling BMP frames need.
"""

import struct
import sys
from pathlib import Path

# An ICO directory entry stores the dimension in one byte, with 0 meaning 256. Nothing
# larger than 256 can be described, so it can't go in the container at all.
MAX_DIM = 256

ICONDIR = "<HHH"  # reserved, image type (1 = icon), image count
ICONDIRENTRY = "<BBBBHHII"  # w, h, palette, reserved, planes, bpp, size, offset


def png_size(data: bytes) -> tuple[int, int]:
    """Read dimensions from a PNG's IHDR.

    The signature is checked because a silently-truncated or non-PNG frame would
    otherwise produce a corrupt ICO that only fails once Windows tries to draw it.
    """
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    # IHDR is the first chunk and always starts at byte 16: width then height, big-endian.
    width, height = struct.unpack(">II", data[16:24])
    return width, height


def build(out_path: Path, frame_paths: list[Path]) -> None:
    frames = []
    for path in frame_paths:
        data = path.read_bytes()
        width, height = png_size(data)
        if width != height:
            raise ValueError(f"{path.name}: {width}x{height} is not square")
        if width > MAX_DIM:
            raise ValueError(f"{path.name}: {width}px exceeds the {MAX_DIM}px ICO limit")
        frames.append((width, data))

    # Smallest first. The order is not load-bearing for correctness, but it makes
    # `icon.ico` diffs stable across runs and matches what other tools emit.
    frames.sort(key=lambda f: f[0])

    # Payloads start after the header and the full directory.
    offset = struct.calcsize(ICONDIR) + len(frames) * struct.calcsize(ICONDIRENTRY)

    directory = bytearray()
    payloads = bytearray()
    for size, data in frames:
        directory += struct.pack(
            ICONDIRENTRY,
            0 if size == MAX_DIM else size,  # 0 encodes 256
            0 if size == MAX_DIM else size,
            0,  # not palettised
            0,  # reserved
            1,  # colour planes
            32,  # bits per pixel — RGBA
            len(data),
            offset,
        )
        payloads += data
        offset += len(data)

    out_path.write_bytes(
        struct.pack(ICONDIR, 0, 1, len(frames)) + bytes(directory) + bytes(payloads)
    )


def main() -> int:
    if len(sys.argv) < 3:
        print(f"usage: {sys.argv[0]} <out.ico> <frame.png> [frame.png ...]", file=sys.stderr)
        return 2

    out_path = Path(sys.argv[1])
    frame_paths = [Path(p) for p in sys.argv[2:]]

    try:
        build(out_path, frame_paths)
    except (OSError, ValueError, struct.error) as err:
        print(f"error: {err}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())
