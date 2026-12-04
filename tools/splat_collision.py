"""Collision mesh from a 3D Gaussian splat.

Walls are vertical planes fitted to the scan. On each plane, columns that
cover the same wall are emitted as one flat sheet. A doorway stays a hole:
nothing is stretched across a gap the scan does not support, and a short
fragment cannot extend a long wall. A diagonal wall is one sheet, not a
staircase of cells. A passage the body almost fits is opened by removing
the short fragment that pinches it. Several short fragments in one doorway
go together. A change that opens the exterior is rejected. A header above
the eye is not a wall, matching the viewer.

The mesh is the surface itself. This viewer inflates a 0.3 m body around
it; do not thicken the mesh as well. Faces are vertical. A lip whose top
is below ``--step-top`` is left out, matching a walker that treats that
lip as a step.

The mesh is written in the frame the viewer walks in. If the viewer turns
the splat and does not turn the collision, pass that same turn here.
``--frame RoomTour3d`` is the catalog turn: 180 degrees about X, then
translate by (0, 0.6, 0), i.e. (x, y, z) -> (x, 0.6 - y, -z). A catalog
slide such as collisionPosition is not written into the file. Measure it
with ``--probe-shift``.

Examples:
  python tools/splat_collision.py scene.spz -o collision.glb
  python tools/splat_collision.py scene.ply -o collision.glb --up z
  python tools/splat_collision.py public/rooms/room/model.spz ^
      -o public/rooms/room/collision.glb --frame RoomTour3d ^
      --spawn 0.9,0.4 --probe-shift -0.1,0,0 ^
      --probe 0.9,0.4 --probe -1.65,-0.75 --probe -2.06,1.08
"""

from __future__ import annotations

import argparse
import gzip
import heapq
import io
import json
import struct
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import zstandard
from scipy import ndimage

GENERATOR = "splat-collision"


class CollisionError(Exception):
    pass


@dataclass
class Options:
    cell: float = 0.05
    normal_cell: float = 0.18
    plane_tol: float = 0.05
    assign_tol: float = 0.06
    min_count: int = 4
    min_cells: int = 24
    max_planes: int = 48
    ransac_samples: int = 48
    vertical_gap: float = 0.40
    horizontal_gap: float = 0.12
    step_top: float = 0.70
    min_opacity: float = 0.05
    wall_low: float = 0.22
    wall_high: float = 8.0
    min_piece: float = 0.08
    seed: int = 1


@dataclass
class Result:
    vertices: np.ndarray
    indices: np.ndarray
    segments: list[tuple[float, float, float, float, float, float]]
    floor_y: float
    stats: dict


def rotate_x(points: np.ndarray, degrees: float) -> np.ndarray:
    """Right-handed rotation about X. 180 degrees is exactly (x, -y, -z)."""
    out = np.array(points, dtype=np.float64, copy=True)
    if abs(degrees - 180.0) < 1e-9:
        out[:, 1] *= -1.0
        out[:, 2] *= -1.0
        return out
    angle = np.deg2rad(degrees)
    c = float(np.cos(angle))
    s = float(np.sin(angle))
    y = out[:, 1] * c - out[:, 2] * s
    z = out[:, 1] * s + out[:, 2] * c
    out[:, 1] = y
    out[:, 2] = z
    return out


def convert_up(points: np.ndarray, up: str) -> np.ndarray:
    """Move a Z-up cloud into Y-up. (x, y, z) -> (x, z, -y), right-handed."""
    if up == "y":
        return np.asarray(points, dtype=np.float64)
    if up != "z":
        raise CollisionError(f"unsupported up axis {up}")
    out = np.empty_like(points, dtype=np.float64)
    out[:, 0] = points[:, 0]
    out[:, 1] = points[:, 2]
    out[:, 2] = -points[:, 1]
    return out


def apply_preset(points: np.ndarray, frame: str) -> np.ndarray:
    if frame == "identity":
        return points
    if frame != "RoomTour3d":
        raise CollisionError(f"unsupported frame {frame}")
    # Catalog splatQuaternion [1, 0, 0, 0] and splatPosition [0, 0.6, 0].
    # World = R * p + t, with R a 180 degree turn about X.
    turned = rotate_x(points, 180.0)
    turned[:, 1] += 0.6
    return turned


def decode_fixed24(buf: bytes, fractional_bits: int) -> np.ndarray:
    if len(buf) % 9 != 0:
        raise CollisionError("position stream is not a multiple of 9 bytes")
    raw = np.frombuffer(buf, dtype=np.uint8).reshape(-1, 3)
    values = (
        raw[:, 0].astype(np.int32)
        | (raw[:, 1].astype(np.int32) << 8)
        | (raw[:, 2].astype(np.int32) << 16)
    )
    values[values >= (1 << 23)] -= 1 << 24
    scale = float(1 << int(fractional_bits))
    return values.astype(np.float64).reshape(-1, 3) / scale


def _zstd_exact(comp: bytes, size: int) -> bytes:
    reader = zstandard.ZstdDecompressor().stream_reader(io.BytesIO(comp))
    raw = reader.read(size)
    if len(raw) != size:
        raise CollisionError(
            f"zstd stream decoded {len(raw)} bytes, header says {size}"
        )
    return raw


def load_spz(path: Path) -> tuple[np.ndarray, np.ndarray | None]:
    data = path.read_bytes()
    if len(data) >= 2 and data[0] == 0x1F and data[1] == 0x8B:
        return _load_spz_gzip(gzip.decompress(data))
    if data[:4] != b"NGSP":
        raise CollisionError(f"{path} is not an SPZ file")
    if len(data) < 32:
        raise CollisionError("SPZ header is short")
    magic, version, num_points, sh, frac, flags, nstreams, toc = struct.unpack_from(
        "<III4BI", data, 0
    )
    del magic, sh, flags
    if version < 4:
        raise CollisionError(f"NGSP version {version} is not the zstd layout")
    if num_points <= 0 or nstreams < 1 or toc < 32:
        raise CollisionError("SPZ header has an empty point count or stream table")
    streams: list[tuple[int, int]] = []
    cursor = toc + nstreams * 16
    for i in range(nstreams):
        compressed, uncompressed = struct.unpack_from("<QQ", data, toc + i * 16)
        streams.append((compressed, uncompressed))
    if streams[0][1] != num_points * 9:
        raise CollisionError(
            f"position stream is {streams[0][1]} bytes, expected {num_points * 9}"
        )
    payload = data[cursor : cursor + streams[0][0]]
    points = decode_fixed24(_zstd_exact(payload, streams[0][1]), frac)
    opacity = None
    if nstreams > 1 and streams[1][1] == num_points:
        alpha_off = cursor + streams[0][0]
        alpha = _zstd_exact(data[alpha_off : alpha_off + streams[1][0]], num_points)
        opacity = np.frombuffer(alpha, dtype=np.uint8).astype(np.float64) / 255.0
    return points, opacity


def _load_spz_gzip(raw: bytes) -> tuple[np.ndarray, np.ndarray | None]:
    if raw[:4] != b"NGSP":
        raise CollisionError("gzip SPZ payload is missing NGSP")
    _magic, version, num_points = struct.unpack_from("<III", raw, 0)
    _sh, frac, _flags, _reserved = struct.unpack_from("<BBBB", raw, 12)
    if version == 1:
        pos = raw[16 : 16 + num_points * 6]
        points = np.frombuffer(pos, dtype=np.float16).astype(np.float64).reshape(-1, 3)
        alpha_at = 16 + num_points * 6
    else:
        pos = raw[16 : 16 + num_points * 9]
        points = decode_fixed24(pos, frac)
        alpha_at = 16 + num_points * 9
    opacity = None
    if alpha_at + num_points <= len(raw):
        opacity = (
            np.frombuffer(raw[alpha_at : alpha_at + num_points], dtype=np.uint8).astype(
                np.float64
            )
            / 255.0
        )
    return points, opacity


_PLY_TYPE = {
    "char": "i1",
    "uchar": "u1",
    "int8": "i1",
    "uint8": "u1",
    "short": "i2",
    "ushort": "u2",
    "int": "i4",
    "uint": "u4",
    "int32": "i4",
    "uint32": "u4",
    "float": "f4",
    "float32": "f4",
    "double": "f8",
    "float64": "f8",
}


def load_ply(path: Path) -> tuple[np.ndarray, np.ndarray | None]:
    blob = path.read_bytes()
    end = blob.find(b"end_header")
    if end < 0:
        raise CollisionError("PLY has no end_header")
    header = blob[: end + len(b"end_header")].decode("ascii", errors="replace")
    body = blob[end + len(b"end_header") :]
    if body.startswith(b"\r\n"):
        body = body[2:]
    elif body.startswith(b"\n"):
        body = body[1:]
    lines = header.splitlines()
    fmt = next((line for line in lines if line.startswith("format ")), "")
    if "binary_little_endian" not in fmt:
        raise CollisionError("only binary_little_endian PLY is supported")
    count = None
    props: list[tuple[str, str]] = []
    in_vertex = False
    for line in lines:
        if line.startswith("element "):
            parts = line.split()
            in_vertex = parts[1] == "vertex"
            if in_vertex:
                count = int(parts[2])
            elif props:
                break
            continue
        if in_vertex and line.startswith("property "):
            parts = line.split()
            if parts[1] == "list":
                raise CollisionError("list properties in a vertex are not supported")
            props.append((parts[2], parts[1]))
    if count is None or not props:
        raise CollisionError("PLY has no vertex element")
    dtype = np.dtype(
        [(name, _PLY_TYPE[kind]) for name, kind in props if kind in _PLY_TYPE]
    )
    if dtype.itemsize == 0 or any(kind not in _PLY_TYPE for _name, kind in props):
        raise CollisionError("PLY vertex uses an unknown property type")
    verts = np.frombuffer(body, dtype=dtype, count=count)
    names = [name for name, _kind in props]
    for key in ("x", "y", "z"):
        if key not in names:
            raise CollisionError(f"PLY vertex has no {key}")
    points = np.stack([verts["x"], verts["y"], verts["z"]], axis=1).astype(np.float64)
    opacity = None
    for key in ("opacity", "alpha", "f_opacity"):
        if key in names:
            opacity = np.asarray(verts[key], dtype=np.float64)
            if opacity.min() < -0.05 or opacity.max() > 1.5:
                opacity = 1.0 / (1.0 + np.exp(-opacity))
            break
    return points, opacity


def load_cloud(path: Path) -> tuple[np.ndarray, np.ndarray | None]:
    suffix = path.suffix.lower()
    if suffix == ".spz":
        return load_spz(path)
    if suffix == ".ply":
        return load_ply(path)
    raise CollisionError(f"unsupported splat type {suffix}; use .spz or .ply")


def clip_outliers(points: np.ndarray, opacity: np.ndarray | None):
    lo = np.percentile(points, 0.2, axis=0)
    hi = np.percentile(points, 99.8, axis=0)
    pad = np.maximum((hi - lo) * 0.05, 0.5)
    keep = np.all((points >= lo - pad) & (points <= hi + pad), axis=1)
    if opacity is not None:
        opacity = opacity[keep]
    return points[keep], opacity, int((~keep).sum())


def filter_opacity(
    points: np.ndarray, opacity: np.ndarray | None, minimum: float
) -> tuple[np.ndarray, np.ndarray | None, str]:
    if opacity is None or minimum <= 0:
        return points, opacity, "no opacity filter"
    keep = opacity >= minimum
    fraction = float(keep.mean()) if len(keep) else 0.0
    if fraction < 0.30:
        return points, opacity, f"opacity filter skipped, it would keep {fraction:.0%}"
    return points[keep], opacity[keep], f"opacity >= {minimum:g} keeps {fraction:.0%}"


def find_floor(y: np.ndarray) -> tuple[float, float | None]:
    if len(y) < 10:
        raise CollisionError("too few points to find a floor")
    lo, hi = np.percentile(y, [0.5, 99.5])
    if hi - lo < 0.2:
        raise CollisionError("the cloud is flatter than 0.2 m")
    edges = np.arange(lo, hi + 0.02, 0.02)
    hist, edges = np.histogram(y, bins=edges)
    kernel = np.array([1.0, 2.0, 3.0, 2.0, 1.0])
    kernel /= kernel.sum()
    smooth = np.convolve(hist.astype(np.float64), kernel, mode="same")
    floor_i = int(smooth.argmax())
    floor = float(0.5 * (edges[floor_i] + edges[floor_i + 1]))
    ceiling = None
    peak = float(smooth[floor_i])
    for i, value in enumerate(smooth):
        height = float(0.5 * (edges[i] + edges[i + 1]))
        if value < peak * 0.20:
            continue
        if 1.8 <= height - floor <= 4.0:
            ceiling = height
            break
    return floor, ceiling


def horizontal_normal(points: np.ndarray) -> np.ndarray | None:
    if len(points) < 3:
        return None
    centered = points - points.mean(axis=0)
    _u, _s, vt = np.linalg.svd(centered, full_matrices=False)
    normal = vt[-1].astype(np.float64).copy()
    normal[1] = 0.0
    length = float(np.linalg.norm(normal))
    if length < 1e-6:
        return None
    normal /= length
    return orient(normal)


def orient(normal: np.ndarray) -> np.ndarray:
    if normal[0] < -1e-9 or (abs(normal[0]) <= 1e-9 and normal[2] < 0.0):
        normal *= -1.0
    return normal


def voxel_normals(points: np.ndarray, cell: float, min_count: int):
    ijk = np.floor(points / cell).astype(np.int64)
    order = np.lexsort((ijk[:, 2], ijk[:, 1], ijk[:, 0]))
    ijk = ijk[order]
    ordered = points[order]
    if len(ordered) == 0:
        raise CollisionError("no points in the wall band")
    changed = np.any(np.diff(ijk, axis=0) != 0, axis=1)
    starts = np.concatenate([[0], np.flatnonzero(changed) + 1])
    counts = np.diff(np.concatenate([starts, [len(ordered)]]))
    sums = np.add.reduceat(ordered, starts, axis=0)
    means = sums / counts[:, None]
    outer = ordered[:, :, None] * ordered[:, None, :]
    moment = np.add.reduceat(outer.reshape(len(ordered), 9), starts, axis=0)
    moment = moment.reshape(-1, 3, 3) / counts[:, None, None]
    cov = moment - means[:, :, None] * means[:, None, :]
    cov = 0.5 * (cov + np.transpose(cov, (0, 2, 1)))
    evals, evecs = np.linalg.eigh(cov)
    normals = evecs[:, :, 0]
    small = np.clip(evals[:, 0], 0.0, None)
    mid = np.clip(evals[:, 1], 0.0, None)
    large = np.maximum(evals[:, 2], 1e-10)
    wall = (
        (counts >= min_count)
        & (np.abs(normals[:, 1]) < 0.42)
        & (small < 0.50 * large)
        & (mid > 0.20 * large)
    )
    return means[wall], normals[wall], int(wall.sum()), int(len(means))


def extract_planes(centers: np.ndarray, normals: np.ndarray, options: Options, rng):
    remaining = np.ones(len(centers), dtype=bool)
    planes: list[tuple[np.ndarray, float]] = []
    up = np.array([0.0, 1.0, 0.0])
    for _plane in range(options.max_planes):
        idx = np.flatnonzero(remaining)
        if len(idx) < options.min_cells:
            break
        best_count = 0
        best = None
        for _sample in range(options.ransac_samples):
            pick = int(idx[int(rng.integers(len(idx)))])
            normal = normals[pick].astype(np.float64).copy()
            normal[1] = 0.0
            length = float(np.linalg.norm(normal))
            if length < 0.4:
                continue
            normal /= length
            orient(normal)
            rho = float(np.dot(normal, centers[pick]))
            dist = np.abs(centers[idx] @ normal - rho)
            agree = np.abs(normals[idx] @ normal) > 0.70
            chosen = dist < options.plane_tol
            chosen &= agree
            count = int(chosen.sum())
            if count > best_count:
                best_count = count
                best = (normal, rho, chosen)
        if best is None or best_count < options.min_cells:
            break
        normal, rho, local = best
        selected = np.zeros(len(centers), dtype=bool)
        selected[idx[local]] = True
        fitted = _refit(centers[selected])
        if fitted is not None:
            normal, rho = fitted
            dist = np.abs(centers @ normal - rho)
            agree = np.abs(normals @ normal) > 0.65
            selected = remaining & (dist < options.plane_tol) & agree
        if int(selected.sum()) < options.min_cells:
            remaining[idx[local]] = False
            continue
        fitted = _refit(centers[selected])
        if fitted is None:
            remaining[selected] = False
            continue
        normal, rho = fitted
        along = np.cross(up, normal)
        span_u = float(np.ptp(centers[selected] @ along))
        span_y = float(np.ptp(centers[selected, 1]))
        if span_u < 0.35 and not (span_u >= 0.12 and span_y >= 0.8):
            remaining[selected] = False
            continue
        planes.append((normal, float(rho)))
        remaining[selected] = False
    return planes


def _refit(points: np.ndarray):
    if len(points) < 10:
        return None
    normal = horizontal_normal(points)
    if normal is None:
        return None
    rho = float(np.median(points @ normal))
    return normal, rho


def merge_planes(planes, centers: np.ndarray):
    """Join the two noisy faces of one wall. Opposite walls stay apart."""
    kept = [{"n": n.copy(), "rho": float(rho)} for n, rho in planes]
    changed = True
    while changed:
        changed = False
        for i in range(len(kept)):
            for j in range(i + 1, len(kept)):
                dot = float(np.dot(kept[i]["n"], kept[j]["n"]))
                if abs(dot) < 0.996:
                    continue
                other = kept[j]["rho"] if dot > 0 else -kept[j]["rho"]
                if abs(kept[i]["rho"] - other) > 0.06:
                    continue
                near_i = np.abs(centers @ kept[i]["n"] - kept[i]["rho"]) < 0.08
                near_j = np.abs(centers @ kept[j]["n"] - kept[j]["rho"]) < 0.08
                fitted = _refit(centers[near_i | near_j])
                if fitted is None:
                    continue
                kept[i]["n"], kept[i]["rho"] = fitted
                del kept[j]
                changed = True
                break
            if changed:
                break
    return [(item["n"], item["rho"]) for item in kept]


def assign_points(points: np.ndarray, planes):
    if not planes:
        return []
    dist = np.empty((len(points), len(planes)), dtype=np.float64)
    for i, (normal, rho) in enumerate(planes):
        dist[:, i] = np.abs(points @ normal - rho)
    nearest = dist.argmin(axis=1)
    best = dist.min(axis=1)
    owned = []
    refit: list[tuple[np.ndarray, float]] = []
    for i, (normal, rho) in enumerate(planes):
        take = (nearest == i) & (best < 0.08)
        group = points[take]
        if len(group) < 30:
            owned.append(group)
            refit.append((normal, rho))
            continue
        rho = float(np.median(group @ normal))
        owned.append(group)
        refit.append((normal, rho))
    dist = np.empty((len(points), len(refit)), dtype=np.float64)
    for i, (normal, rho) in enumerate(refit):
        dist[:, i] = np.abs(points @ normal - rho)
    nearest = dist.argmin(axis=1)
    best = dist.min(axis=1)
    groups = []
    for i, (normal, rho) in enumerate(refit):
        take = (nearest == i) & (best <= 0.06)
        groups.append((normal, rho, points[take]))
    return groups


def fill_1d(column: np.ndarray, max_gap: int) -> np.ndarray:
    """Fill empty runs that sit between occupied cells. Ends stay empty."""
    if max_gap < 1 or column.size == 0:
        return column
    out = column.copy()
    i = 0
    n = len(out)
    while i < n:
        if out[i]:
            i += 1
            continue
        j = i
        while j < n and not out[j]:
            j += 1
        if i > 0 and j < n and (j - i) <= max_gap:
            out[i:j] = True
        i = j
    return out


def intervals_of(column: np.ndarray, origin: float, cell: float):
    found = []
    i = 0
    n = len(column)
    while i < n:
        if not column[i]:
            i += 1
            continue
        j = i
        while j < n and column[j]:
            j += 1
        found.append((origin + i * cell, origin + j * cell))
        i = j
    return found


def emit_plane(normal, _rho, points: np.ndarray, floor_y: float, options: Options):
    if len(points) < 30:
        return []
    up = np.array([0.0, 1.0, 0.0])
    along = np.cross(up, normal)
    length = float(np.linalg.norm(along))
    if length < 1e-8:
        return []
    along /= length
    # The sheet sits on the median of the points that belong to this wall.
    rho = float(np.median(points @ normal))
    u = points @ along
    y = points[:, 1]
    cell = options.cell
    u0 = float(u.min())
    y0 = float(y.min())
    iu = np.floor((u - u0) / cell).astype(np.int32)
    iy = np.floor((y - y0) / cell).astype(np.int32)
    nu = int(iu.max()) + 1
    ny = int(iy.max()) + 1
    if nu > 4000 or ny > 800 or nu * ny > 2_000_000:
        return []
    flat = iu * ny + iy
    count = np.bincount(flat, minlength=nu * ny).reshape(nu, ny)
    occ = count >= 2
    vgap = int(round(options.vertical_gap / cell))
    hgap = int(round(options.horizontal_gap / cell))
    for i in range(nu):
        occ[i] = fill_1d(occ[i], vgap)
    for j in range(ny):
        occ[:, j] = fill_1d(occ[:, j], hgap)
    labels, nlabels = ndimage.label(occ)
    if nlabels:
        sizes = np.bincount(labels.ravel())
        min_cells = max(8, int(round(0.04 / (cell * cell))))
        drop = sizes < min_cells
        drop[0] = False
        occ = occ & ~drop[labels]
    dense_lo, dense_hi = _dense_ylim(y)
    columns = []
    for i in range(nu):
        clipped = []
        for a, b in intervals_of(occ[i], y0, cell):
            a = max(a, dense_lo)
            b = min(b, dense_hi)
            if b - a >= 0.20:
                clipped.append((a, b))
        columns.append(_unique_intervals(clipped))
    # Columns that already cover most of the wall body share its height,
    # so a 2 cm drift in the scan does not split the wall into strips.
    # A header or a sill does not cover the body, and is left alone.
    solid = [(a, b) for column in columns for a, b in column if (b - a) >= 0.90]
    if len(solid) >= 3:
        med_a = float(np.median([a for a, _b in solid]))
        med_b = float(np.median([b for _a, b in solid]))
        body_h = med_b - med_a
        snapped = []
        for column in columns:
            nxt = []
            for a, b in column:
                overlap = min(b, med_b) - max(a, med_a)
                if body_h > 0.0 and overlap >= 0.55 * body_h:
                    nxt.append((med_a, med_b))
                else:
                    nxt.append((a, b))
            snapped.append(_unique_intervals(nxt))
        columns = snapped
    pieces = _merge_columns(columns, u0, cell)
    segments = []
    for ua, ub, ya, yb in pieces:
        if ub - ua < options.min_piece or yb - ya < 0.25:
            continue
        if yb < floor_y + options.step_top:
            continue
        ya = max(ya, dense_lo)
        yb = min(yb, dense_hi)
        if yb - ya < 0.25:
            continue
        x0 = rho * normal[0] + ua * along[0]
        z0 = rho * normal[2] + ua * along[2]
        x1 = rho * normal[0] + ub * along[0]
        z1 = rho * normal[2] + ub * along[2]
        segments.append((float(x0), float(z0), float(x1), float(z1), float(ya), float(yb)))
    return segments


def _intervals_match(a0: float, a1: float, b0: float, b1: float, frac: float) -> bool:
    overlap = min(a1, b1) - max(a0, b0)
    if overlap <= 0.0:
        return False
    longer = max(a1 - a0, b1 - b0)
    return longer > 0.0 and overlap >= frac * longer


def _range_gap(a0: float, a1: float, b0: float, b1: float) -> float:
    if a1 < b0:
        return b0 - a1
    if b1 < a0:
        return a0 - b1
    return 0.0


def _dense_ylim(y: np.ndarray) -> tuple[float, float]:
    """Y range of the main mass. An isolated spike above a gap is excluded."""
    lo = float(np.min(y))
    hi = float(np.max(y))
    if hi - lo < 0.30 or len(y) < 20:
        return lo, hi
    step = 0.10
    edges = np.arange(lo, hi + step, step)
    hist, edges = np.histogram(y, bins=edges)
    if len(hist) == 0 or int(hist.max()) == 0:
        return lo, hi
    peak = int(np.argmax(hist))
    need = max(6, int(0.08 * float(hist.max())))

    def grow(start: int, direction: int) -> int:
        cursor = start
        weak = 0
        while True:
            nxt = cursor + direction
            if nxt < 0 or nxt >= len(hist):
                break
            if hist[nxt] >= need:
                cursor = nxt
                weak = 0
                continue
            nxt2 = nxt + direction
            if weak < 1 and 0 <= nxt2 < len(hist) and hist[nxt2] >= need:
                cursor = nxt
                weak += 1
                continue
            break
        return cursor

    lo_i = grow(peak, -1)
    hi_i = grow(peak, 1)
    return float(edges[lo_i]), float(edges[hi_i + 1])


def _unique_intervals(column):
    kept = []
    for a, b in sorted(column):
        if kept and abs(a - kept[-1][0]) <= 0.05 and abs(b - kept[-1][1]) <= 0.05:
            continue
        kept.append((float(a), float(b)))
    return kept


def _merge_columns(columns, u0: float, cell: float):
    """Join neighbouring columns whose vertical spans are the same wall.

    The finished run uses the median bottom and top, so a wall is one
    rectangle. A header that only covers the top of the wall does not match
    and stays a separate piece above the opening.
    """
    active: list[tuple[list[float], list[float], int]] = []
    pieces = []
    for i, column in enumerate(columns):
        used = [False] * len(column)
        nxt = []
        for yas, ybs, start in active:
            ya = float(np.median(yas))
            yb = float(np.median(ybs))
            match = None
            for j, (a, b) in enumerate(column):
                if used[j]:
                    continue
                if _intervals_match(ya, yb, a, b, 0.55):
                    match = j
                    break
            if match is None:
                pieces.append((u0 + start * cell, u0 + i * cell, ya, yb))
            else:
                used[match] = True
                a, b = column[match]
                nxt.append((yas + [a], ybs + [b], start))
        for j, (a, b) in enumerate(column):
            if not used[j]:
                nxt.append(([a], [b], i))
        active = nxt
    for yas, ybs, start in active:
        pieces.append(
            (
                u0 + start * cell,
                u0 + len(columns) * cell,
                float(np.median(yas)),
                float(np.median(ybs)),
            )
        )
    return pieces


def _segment_axes(seg):
    x0, z0, x1, z1, y0, y1 = seg
    dx = x1 - x0
    dz = z1 - z0
    length = float(np.hypot(dx, dz))
    if length < 1e-8:
        return None
    along = np.array([dx / length, dz / length], dtype=np.float64)
    normal = np.array([-along[1], along[0]], dtype=np.float64)
    if normal[0] < -1e-9 or (abs(normal[0]) <= 1e-9 and normal[1] < 0.0):
        normal *= -1.0
        along *= -1.0
    rho = float(normal[0] * x0 + normal[1] * z0)
    u0 = float(along[0] * x0 + along[1] * z0)
    u1 = float(along[0] * x1 + along[1] * z1)
    if u0 > u1:
        u0, u1 = u1, u0
    return normal, along, rho, u0, u1, float(y0), float(y1), length


def _try_merge(sa, sb, rho_tol: float, y_frac: float, vgap: float):
    """Merge two sheets of one wall. The longer sheet keeps its plane.

    A short fragment cannot extend the long sheet by more than 5 cm, and
    two tall sheets join across a crack only when the crack is under 0.25 m.
    """
    aa = _segment_axes(sa)
    bb = _segment_axes(sb)
    if aa is None or bb is None:
        return None
    if aa[7] < bb[7]:
        sa, sb = sb, sa
        aa, bb = bb, aa
    dot = float(np.dot(aa[0], bb[0]))
    if abs(dot) < 0.996:
        return None
    sign = 1.0 if dot > 0.0 else -1.0
    if abs(aa[2] - sign * bb[2]) > rho_tol:
        return None
    ub0 = float(aa[1][0] * sb[0] + aa[1][1] * sb[1])
    ub1 = float(aa[1][0] * sb[2] + aa[1][1] * sb[3])
    b0, b1 = (ub0, ub1) if ub0 <= ub1 else (ub1, ub0)
    a0, a1 = aa[3], aa[4]
    overlap_u = min(a1, b1) - max(a0, b0)
    u_gap = _range_gap(a0, a1, b0, b1)
    ya0, ya1 = aa[5], aa[6]
    yb0, yb1 = bb[5], bb[6]
    y_gap = _range_gap(ya0, ya1, yb0, yb1)
    same_band = _intervals_match(ya0, ya1, yb0, yb1, y_frac)
    close_bands = (
        0.0 < y_gap <= vgap and (ya1 - ya0) >= 0.50 and (yb1 - yb0) >= 0.50
    )
    if overlap_u > 0.0:
        if not (same_band or close_bands):
            return None
        u0, u1 = min(a0, b0), max(a1, b1)
        if bb[7] < 0.45:
            u0 = max(u0, a0 - 0.05)
            u1 = min(u1, a1 + 0.05)
    else:
        if aa[7] < 0.80 or bb[7] < 0.80:
            return None
        if (ya1 - ya0) < 0.80 or (yb1 - yb0) < 0.80:
            return None
        if u_gap > 0.25 or not same_band:
            return None
        u0, u1 = min(a0, b0), max(a1, b1)
    if u1 - u0 < 0.08:
        return None
    normal, along, rho = aa[0], aa[1], aa[2]
    y0 = min(ya0, yb0) if (same_band or close_bands) else ya0
    y1 = max(ya1, yb1) if (same_band or close_bands) else ya1
    # A wisp above the wall must not raise the sheet into empty air.
    if (yb1 - yb0) < 0.50 and yb0 >= ya1 - 0.05:
        y0, y1 = ya0, ya1
    x0 = float(rho * normal[0] + u0 * along[0])
    z0 = float(rho * normal[1] + u0 * along[1])
    x1 = float(rho * normal[0] + u1 * along[0])
    z1 = float(rho * normal[1] + u1 * along[1])
    return (x0, z0, x1, z1, float(y0), float(y1)), overlap_u


def absorb_covered(segments, rho_tol: float = 0.10, cover: float = 0.70, y_pad: float = 0.30):
    """Drop a fragment that already lies on a longer sheet of the same wall.

    The long sheet keeps its ends. A lip of at most ``y_pad`` may raise its
    top. A piece that continues past the sheet, or that sits in a window
    band the sheet does not cover, stays.
    """
    items = [tuple(seg) for seg in segments]
    guard = 0
    while guard < 4000 and len(items) > 1:
        guard += 1
        items.sort(key=lambda seg: -float(np.hypot(seg[2] - seg[0], seg[3] - seg[1])))
        removed = None
        for i, host in enumerate(items):
            ha = _segment_axes(host)
            if ha is None:
                continue
            for j in range(len(items) - 1, i, -1):
                guest = items[j]
                ga = _segment_axes(guest)
                if ga is None or ga[7] > ha[7] - 0.05:
                    continue
                dot = float(np.dot(ha[0], ga[0]))
                if abs(dot) < 0.996:
                    continue
                sign = 1.0 if dot > 0.0 else -1.0
                if abs(ha[2] - sign * ga[2]) > rho_tol:
                    continue
                u0 = float(ha[1][0] * guest[0] + ha[1][1] * guest[1])
                u1 = float(ha[1][0] * guest[2] + ha[1][1] * guest[3])
                g0, g1 = (u0, u1) if u0 <= u1 else (u1, u0)
                overlap = min(ha[4], g1) - max(ha[3], g0)
                if g1 - g0 <= 1e-6 or overlap < cover * (g1 - g0):
                    continue
                if guest[4] < ha[5] - 0.15 or guest[5] > ha[6] + y_pad:
                    continue
                new_top = float(min(max(ha[6], guest[5]), ha[6] + y_pad))
                if new_top > ha[6] + 0.01:
                    items[i] = (host[0], host[1], host[2], host[3], host[4], new_top)
                removed = j
                break
            if removed is not None:
                break
        if removed is None:
            break
        del items[removed]
    return items


def coalesce_sheets(segments, rho_tol: float = 0.10, y_frac: float = 0.55, vgap: float = 0.40):
    """Collapse the two noisy faces of one wall into a single sheet."""
    items = [tuple(seg) for seg in segments]
    guard = 0
    while guard < 4000 and len(items) > 1:
        guard += 1
        best = None
        for i in range(len(items)):
            for j in range(i + 1, len(items)):
                merged = _try_merge(items[i], items[j], rho_tol, y_frac, vgap)
                if merged is None:
                    continue
                piece, overlap_u = merged
                score = overlap_u + 0.001 * float(np.hypot(piece[2] - piece[0], piece[3] - piece[1]))
                if best is None or score > best[0]:
                    best = (score, i, j, piece)
        if best is None:
            break
        _score, i, j, piece = best
        items[i] = piece
        del items[j]
    return items


def filter_air(segments, points: np.ndarray, limit: float):
    """Keep the parts of a sheet that the scan actually supports.

    One empty sample splits that stretch out. It does not discard the
    whole wall.
    """
    if not segments:
        return [], 0
    from scipy.spatial import cKDTree

    tree = cKDTree(points)
    kept = []
    dropped = 0
    for segment in segments:
        parts = _supported_parts(segment, tree, limit)
        if not parts:
            dropped += 1
            continue
        kept.extend(parts)
    return kept, dropped


def _supported_parts(segment, tree, limit: float, step: float = 0.30):
    x0, z0, x1, z1, y0, y1 = segment
    length = float(np.hypot(x1 - x0, z1 - z0))
    if length < 1e-6:
        return []
    count = max(2, int(np.ceil(length / step)) + 1)
    ts = np.linspace(0.0, 1.0, count)
    samples = np.stack(
        [
            x0 + (x1 - x0) * ts,
            np.full(count, 0.5 * (y0 + y1)),
            z0 + (z1 - z0) * ts,
        ],
        axis=1,
    )
    dist, _idx = tree.query(samples, workers=-1)
    supported = dist <= limit
    if not np.any(supported):
        return []
    parts = []
    i = 0
    while i < count:
        if not supported[i]:
            i += 1
            continue
        j = i + 1
        while j < count and supported[j]:
            j += 1
        t0 = 0.0 if i == 0 else float(0.5 * (ts[i - 1] + ts[i]))
        t1 = 1.0 if j == count else float(0.5 * (ts[j - 1] + ts[j]))
        if (t1 - t0) * length < 0.08:
            i = j
            continue
        parts.append(
            (
                float(x0 + (x1 - x0) * t0),
                float(z0 + (z1 - z0) * t0),
                float(x0 + (x1 - x0) * t1),
                float(z0 + (z1 - z0) * t1),
                float(y0),
                float(y1),
            )
        )
        i = j
    return parts


def segments_to_mesh(segments):
    verts = []
    indices = []
    for x0, z0, x1, z1, y0, y1 in segments:
        base = len(verts)
        verts.extend(
            [
                [x0, y0, z0],
                [x1, y0, z1],
                [x1, y1, z1],
                [x0, y1, z0],
            ]
        )
        # u × up points along the plane normal, so this winding faces +n.
        indices.extend([base, base + 1, base + 2, base, base + 2, base + 3])
    if not verts:
        return np.zeros((0, 3), np.float32), np.zeros((0,), np.uint32)
    return np.asarray(verts, np.float32), np.asarray(indices, np.uint32)


def write_glb(path: Path, vertices: np.ndarray, indices: np.ndarray) -> None:
    vertices = np.ascontiguousarray(vertices, dtype=np.float32)
    indices = np.ascontiguousarray(indices, dtype=np.uint32)
    blob = vertices.tobytes() + indices.tobytes()
    blob += b"\x00" * ((4 - len(blob) % 4) % 4)
    vmin = vertices.min(axis=0).tolist()
    vmax = vertices.max(axis=0).tolist()
    gltf = {
        "asset": {"version": "2.0", "generator": GENERATOR},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "collision_mesh", "mesh": 0}],
        "meshes": [
            {
                "name": "collision_mesh",
                "primitives": [
                    {"attributes": {"POSITION": 0}, "indices": 1, "mode": 4}
                ],
            }
        ],
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": int(vertices.nbytes), "target": 34962},
            {
                "buffer": 0,
                "byteOffset": int(vertices.nbytes),
                "byteLength": int(indices.nbytes),
                "target": 34963,
            },
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": int(len(vertices)),
                "type": "VEC3",
                "min": vmin,
                "max": vmax,
            },
            {
                "bufferView": 1,
                "componentType": 5125,
                "count": int(len(indices)),
                "type": "SCALAR",
            },
        ],
    }
    js = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    js += b" " * ((4 - len(js) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(blob)
    out = bytearray()
    out += struct.pack("<III", 0x46546C67, 2, total)
    out += struct.pack("<I", len(js))
    out += struct.pack("<I", 0x4E4F534A)
    out += js
    out += struct.pack("<I", len(blob))
    out += struct.pack("<I", 0x004E4942)
    out += blob
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(out)


def segment_distance(points: np.ndarray, segments) -> np.ndarray:
    """Distance from each point to the nearest vertical rectangle."""
    best = np.full(len(points), np.inf, dtype=np.float64)
    px = points[:, 0]
    py = points[:, 1]
    pz = points[:, 2]
    for x0, z0, x1, z1, y0, y1 in segments:
        dx = x1 - x0
        dz = z1 - z0
        length2 = dx * dx + dz * dz
        if length2 < 1e-12:
            continue
        t = ((px - x0) * dx + (pz - z0) * dz) / length2
        np.clip(t, 0.0, 1.0, out=t)
        cx = x0 + t * dx
        cz = z0 + t * dz
        cy = np.clip(py, y0, y1)
        dist = np.sqrt((px - cx) ** 2 + (py - cy) ** 2 + (pz - cz) ** 2)
        best = np.minimum(best, dist)
    return best


def measure(segments, floor_y: float, spawn, probes, shift):
    """Clearance in the walk frame. ``shift`` is the viewer's mesh slide."""
    world = []
    for x0, z0, x1, z1, y0, y1 in segments:
        world.append(
            (x0 + shift[0], z0 + shift[2], x1 + shift[0], z1 + shift[2], y0 + shift[1], y1 + shift[1])
        )
    eyes = [floor_y + shift[1] + h for h in (1.6, 1.05, 0.5)]
    report = []
    for xz in probes:
        samples = np.array([[xz[0], y, xz[1]] for y in eyes], dtype=np.float64)
        dist = segment_distance(samples, world)
        report.append({"xz": xz, "clearance": [round(float(v), 3) for v in dist]})
    flood = None
    if spawn is not None and world:
        flood = _flood(world, spawn, eyes)
    return report, flood


def _flood(segments, spawn, eyes, step=0.2, radius=0.32):
    xs = [s[0] for s in segments] + [s[2] for s in segments]
    zs = [s[1] for s in segments] + [s[3] for s in segments]
    minx, maxx = min(xs) - step, max(xs) + step
    minz, maxz = min(zs) - step, max(zs) + step
    gx = np.arange(minx, maxx + step * 0.5, step)
    gz = np.arange(minz, maxz + step * 0.5, step)
    if len(gx) > 400 or len(gz) > 400:
        return {"skipped": True, "reason": "grid too large"}
    xx, zz = np.meshgrid(gx, gz, indexing="ij")
    blocked = np.zeros(xx.shape, dtype=bool)
    for y in eyes:
        samples = np.stack([xx.ravel(), np.full(xx.size, y), zz.ravel()], axis=1)
        dist = segment_distance(samples, segments).reshape(xx.shape)
        blocked |= dist < radius
    sx = int(np.clip(round((spawn[0] - minx) / step), 0, len(gx) - 1))
    sz = int(np.clip(round((spawn[1] - minz) / step), 0, len(gz) - 1))
    if blocked[sx, sz]:
        return {"reached": 0, "border": 0, "spawnBlocked": True}
    seen = np.zeros(blocked.shape, dtype=bool)
    stack = [(sx, sz)]
    seen[sx, sz] = True
    border = 0
    while stack:
        i, j = stack.pop()
        for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ni, nj = i + di, j + dj
            if ni < 0 or nj < 0 or ni >= seen.shape[0] or nj >= seen.shape[1]:
                border += 1
                continue
            if seen[ni, nj] or blocked[ni, nj]:
                continue
            seen[ni, nj] = True
            stack.append((ni, nj))
    return {
        "reached": int(seen.sum()),
        "border": int(border),
        "spawnBlocked": False,
    }


def _distance_grid(segments, floor_y: float, step: float):
    if not segments:
        return None
    xs = [s[0] for s in segments] + [s[2] for s in segments]
    zs = [s[1] for s in segments] + [s[3] for s in segments]
    gx = np.arange(min(xs) - step, max(xs) + step, step)
    gz = np.arange(min(zs) - step, max(zs) + step, step)
    if len(gx) < 2 or len(gz) < 2 or len(gx) > 500 or len(gz) > 500:
        return None
    xx, zz = np.meshgrid(gx, gz, indexing="ij")
    dist = None
    for height in (1.6, 1.05, 0.5):
        samples = np.stack(
            [xx.ravel(), np.full(xx.size, floor_y + height), zz.ravel()],
            axis=1,
        )
        layer = segment_distance(samples, segments).reshape(xx.shape)
        dist = layer if dist is None else np.minimum(dist, layer)
    return gx, gz, dist


def _flood_mask(blocked: np.ndarray, start: tuple[int, int]) -> np.ndarray:
    seen = np.zeros(blocked.shape, dtype=bool)
    if blocked[start]:
        return seen
    stack = [start]
    seen[start] = True
    while stack:
        i, j = stack.pop()
        for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ni, nj = i + di, j + dj
            if ni < 0 or nj < 0 or ni >= seen.shape[0] or nj >= seen.shape[1]:
                continue
            if seen[ni, nj] or blocked[ni, nj]:
                continue
            seen[ni, nj] = True
            stack.append((ni, nj))
    return seen


def _on_border(seen: np.ndarray) -> bool:
    return bool(seen[0].any() or seen[-1].any() or seen[:, 0].any() or seen[:, -1].any())


def _passage_accepts(trial, spawn, floor_y, step, radius, tight_count, old_clear, px, pz):
    trial_grid = _distance_grid(trial, floor_y, step)
    if trial_grid is None:
        return False
    tgx, tgz, tdist = trial_grid
    trial_spawn = (
        int(np.clip(round((spawn[0] - float(tgx[0])) / step), 0, len(tgx) - 1)),
        int(np.clip(round((spawn[1] - float(tgz[0])) / step), 0, len(tgz) - 1)),
    )
    trial_tight = _flood_mask(tdist < radius, trial_spawn)
    if _on_border(trial_tight) or int(trial_tight.sum()) < tight_count:
        return False
    bi = int(np.clip(round((px - float(tgx[0])) / step), 0, len(tgx) - 1))
    bj = int(np.clip(round((pz - float(tgz[0])) / step), 0, len(tgz) - 1))
    widened = float(tdist[bi, bj]) > old_clear + 0.015
    return int(trial_tight.sum()) > tight_count or widened


def clear_pinches(
    segments,
    spawn: tuple[float, float],
    floor_y: float,
    radius: float = 0.32,
    slack: float = 0.06,
    max_length: float = 0.60,
    limit: int = 16,
):
    """Open a passage the body almost fits through.

    A short fragment in the pinch is removed. A long wall is left alone.
    Anything that lets the walk reach the outside of the mesh is rejected.
    """
    current = [list(s) for s in segments]
    step = 0.12
    removed = 0
    for _ in range(limit):
        grid = _distance_grid(current, floor_y, step)
        if grid is None:
            break
        gx, gz, dist = grid
        spawn_ij = (
            int(np.clip(round((spawn[0] - float(gx[0])) / step), 0, len(gx) - 1)),
            int(np.clip(round((spawn[1] - float(gz[0])) / step), 0, len(gz) - 1)),
        )
        tight = _flood_mask(dist < radius, spawn_ij)
        if _on_border(tight):
            break
        loose = dist >= radius - slack
        parent = {spawn_ij: None}
        queue = [spawn_ij]
        head = 0
        order = []
        while head < len(queue):
            i, j = queue[head]
            head += 1
            order.append((i, j))
            for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                ni, nj = i + di, j + dj
                if ni < 0 or nj < 0 or ni >= dist.shape[0] or nj >= dist.shape[1]:
                    continue
                if (ni, nj) in parent or not loose[ni, nj]:
                    continue
                parent[(ni, nj)] = (i, j)
                queue.append((ni, nj))
        outside = [ij for ij in order if not tight[ij]]
        if not outside:
            break
        target = outside[-1]
        path = []
        cursor = target
        while cursor is not None:
            path.append(cursor)
            cursor = parent[cursor]
        bi, bj = min(path, key=lambda ij: float(dist[ij]))
        px, pz = float(gx[bi]), float(gz[bj])
        samples = np.array(
            [[px, floor_y + height, pz] for height in (1.6, 1.05, 0.5)],
            dtype=np.float64,
        )
        ranked = []
        for index, seg in enumerate(current):
            length = float(np.hypot(seg[2] - seg[0], seg[3] - seg[1]))
            gap = float(segment_distance(samples, [tuple(seg)]).min())
            ranked.append((gap, index, length))
        ranked.sort()
        deleted = False
        for gap, index, length in ranked:
            if gap > radius + 0.08:
                break
            if length > max_length:
                continue
            trial = current[:index] + current[index + 1 :]
            if not _passage_accepts(
                trial, spawn, floor_y, step, radius, int(tight.sum()), float(dist[bi, bj]), px, pz
            ):
                continue
            current = trial
            removed += 1
            deleted = True
            break
        if not deleted:
            break
    return [tuple(s) for s in current], removed


def _offset_away(seg, samples_xz, amount: float):
    """Move the part of a sheet that faces the samples, away from them."""
    axes = _segment_axes(seg)
    if axes is None or amount <= 0.0 or not samples_xz:
        return [list(seg)]
    normal, along, rho, u0, u1, y0, y1, _length = axes
    us = [float(along[0] * px + along[1] * pz) for px, pz in samples_xz]
    lo = max(u0, min(us) - 0.20)
    hi = min(u1, max(us) + 0.20)
    if hi - lo < 0.05:
        return [list(seg)]
    if lo <= u0 + 0.08 and hi >= u1 - 0.08:
        spans = [(u0, u1, True)]
    else:
        spans = []
        if lo > u0 + 0.05:
            spans.append((u0, lo, False))
        spans.append((max(u0, lo), min(u1, hi), True))
        if hi < u1 - 0.05:
            spans.append((hi, u1, False))
    px = float(np.mean([p[0] for p in samples_xz]))
    pz = float(np.mean([p[1] for p in samples_xz]))
    mid_u = 0.5 * (u0 + u1)
    mx = float(rho * normal[0] + mid_u * along[0])
    mz = float(rho * normal[1] + mid_u * along[1])
    toward = (px - mx) * normal[0] + (pz - mz) * normal[1]
    sign = -1.0 if toward > 0.0 else 1.0
    pieces = []
    for a, b, move in spans:
        if b - a < 0.05:
            continue
        x0 = float(rho * normal[0] + a * along[0])
        z0 = float(rho * normal[1] + a * along[1])
        x1 = float(rho * normal[0] + b * along[0])
        z1 = float(rho * normal[1] + b * along[1])
        if move:
            shift_x = sign * amount * float(normal[0])
            shift_z = sign * amount * float(normal[1])
            x0 += shift_x
            z0 += shift_z
            x1 += shift_x
            z1 += shift_z
        pieces.append([x0, z0, x1, z1, y0, y1])
    return pieces or [list(seg)]


def _loose_parents(dist: np.ndarray, start: tuple[int, int], walkable: np.ndarray):
    parent = {start: None}
    queue = [start]
    head = 0
    while head < len(queue):
        i, j = queue[head]
        head += 1
        for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ni, nj = i + di, j + dj
            if ni < 0 or nj < 0 or ni >= dist.shape[0] or nj >= dist.shape[1]:
                continue
            if (ni, nj) in parent or not walkable[ni, nj]:
                continue
            parent[(ni, nj)] = (i, j)
            queue.append((ni, nj))
    return parent


def open_pockets(
    segments,
    spawn: tuple[float, float],
    floor_y: float,
    radius: float = 0.32,
    slack: float = 0.06,
    max_shift: float = 0.10,
    limit: int = 2,
):
    """Pull sheets back where a room is just too narrow for the body.

    The largest interior pocket that the body can almost enter is the
    target. Only the stretch of wall that faces that passage moves, and
    by at most ``max_shift``. A change that opens the exterior is discarded.
    """
    current = [list(seg) for seg in segments]
    changed = 0
    step = 0.12
    for _ in range(limit):
        grid = _distance_grid(current, floor_y, step)
        if grid is None:
            break
        gx, gz, dist = grid
        spawn_ij = (
            int(np.clip(round((spawn[0] - float(gx[0])) / step), 0, len(gx) - 1)),
            int(np.clip(round((spawn[1] - float(gz[0])) / step), 0, len(gz) - 1)),
        )
        tight = _flood_mask(dist < radius, spawn_ij)
        if _on_border(tight):
            break
        parent = _loose_parents(dist, spawn_ij, dist >= radius - slack)
        reached = np.zeros(dist.shape, dtype=bool)
        for ij in parent:
            reached[ij] = True
        outside = reached & ~tight
        deep = outside & ~ndimage.binary_dilation(tight, iterations=2)
        deep[0, :] = False
        deep[-1, :] = False
        deep[:, 0] = False
        deep[:, -1] = False
        labels, nlabels = ndimage.label(deep)
        if nlabels == 0:
            break
        sizes = np.bincount(labels.ravel())
        sizes[0] = 0
        comp = int(np.argmax(sizes))
        if int(sizes[comp]) < 8:
            break
        ii, jj = np.nonzero(labels == comp)
        cx = float(np.mean(gx[ii]))
        cz = float(np.mean(gz[jj]))
        nearest = int(np.argmin((gx[ii] - cx) ** 2 + (gz[jj] - cz) ** 2))
        target = (int(ii[nearest]), int(jj[nearest]))
        if target not in parent:
            break
        path = []
        cursor = target
        while cursor is not None:
            path.append(cursor)
            cursor = parent[cursor]
        narrow = [cell for cell in path if float(dist[cell]) < radius]
        if not narrow:
            break
        hits: dict[int, list[tuple[float, float, float]]] = {}
        for cell in narrow:
            px = float(gx[cell[0]])
            pz = float(gz[cell[1]])
            samples = np.array(
                [[px, floor_y + height, pz] for height in (1.6, 1.05, 0.5)],
                dtype=np.float64,
            )
            close = []
            for index, seg in enumerate(current):
                gap = float(segment_distance(samples, [tuple(seg)]).min())
                if gap < radius + 0.02:
                    close.append((gap, index))
            close.sort()
            for gap, index in close[:2]:
                hits.setdefault(index, []).append((px, pz, gap))
        if not hits:
            break
        trial = []
        edited = False
        for index, seg in enumerate(current):
            if index not in hits:
                trial.append(list(seg))
                continue
            info = hits[index]
            min_gap = min(gap for _px, _pz, gap in info)
            length = float(np.hypot(seg[2] - seg[0], seg[3] - seg[1]))
            if length <= 0.45:
                edited = True
                continue
            amount = min(max_shift, max(0.0, radius + 0.02 - min_gap))
            if amount < 0.02:
                trial.append(list(seg))
                continue
            trial.extend(_offset_away(seg, [(px, pz) for px, pz, _gap in info], amount))
            edited = True
        if not edited:
            break
        trial_grid = _distance_grid(trial, floor_y, step)
        if trial_grid is None:
            break
        tgx, tgz, tdist = trial_grid
        trial_spawn = (
            int(np.clip(round((spawn[0] - float(tgx[0])) / step), 0, len(tgx) - 1)),
            int(np.clip(round((spawn[1] - float(tgz[0])) / step), 0, len(tgz) - 1)),
        )
        trial_tight = _flood_mask(tdist < radius, trial_spawn)
        if _on_border(trial_tight):
            break
        ttx = int(np.clip(round((float(gx[target[0]]) - float(tgx[0])) / step), 0, len(tgx) - 1))
        ttz = int(np.clip(round((float(gz[target[1]]) - float(tgz[0])) / step), 0, len(tgz) - 1))
        opened = bool(trial_tight[ttx, ttz]) or int(trial_tight.sum()) > int(tight.sum()) + 20
        if not opened:
            break
        current = trial
        changed += 1
    return [tuple(seg) for seg in current], changed


def viewer_distance(points: np.ndarray, segments) -> np.ndarray:
    """Distance of contacts the fly camera would push against.

    The camera ignores a contact that is more vertical than horizontal,
    so a header above the eye and a lip under the knee do not count.
    """
    best = np.full(len(points), np.inf, dtype=np.float64)
    px = points[:, 0]
    py = points[:, 1]
    pz = points[:, 2]
    for x0, z0, x1, z1, y0, y1 in segments:
        if y1 < 0.70:
            continue
        dx = x1 - x0
        dz = z1 - z0
        length2 = dx * dx + dz * dz
        if length2 < 1e-12:
            continue
        t = ((px - x0) * dx + (pz - z0) * dz) / length2
        np.clip(t, 0.0, 1.0, out=t)
        cx = x0 + t * dx
        cz = z0 + t * dz
        cy = np.clip(py, y0, y1)
        hx = px - cx
        hy = py - cy
        hz = pz - cz
        dist = np.sqrt(hx * hx + hy * hy + hz * hz)
        counts = (dist > 1e-8) & (hx * hx + hz * hz >= hy * hy)
        best = np.minimum(best, np.where(counts, dist, np.inf))
    return best


def _viewer_grid(segments, floor_y: float, step: float):
    if not segments:
        return None
    xs = [seg[0] for seg in segments] + [seg[2] for seg in segments]
    zs = [seg[1] for seg in segments] + [seg[3] for seg in segments]
    gx = np.arange(min(xs) - step, max(xs) + step, step)
    gz = np.arange(min(zs) - step, max(zs) + step, step)
    if len(gx) < 2 or len(gz) < 2 or len(gx) > 500 or len(gz) > 500:
        return None
    xx, zz = np.meshgrid(gx, gz, indexing="ij")
    dist = None
    for height in (1.6, 1.05, 0.5):
        samples = np.stack(
            [xx.ravel(), np.full(xx.size, floor_y + height), zz.ravel()],
            axis=1,
        )
        layer = viewer_distance(samples, segments).reshape(xx.shape)
        dist = layer if dist is None else np.minimum(dist, layer)
    return gx, gz, dist


def _widest_path(dist: np.ndarray, start: tuple[int, int], goal: tuple[int, int]):
    width = np.full(dist.shape, -1.0)
    width[start] = dist[start]
    parent = {start: None}
    heap = [(-float(dist[start]), start)]
    found = False
    while heap:
        opened, cell = heapq.heappop(heap)
        opened = -opened
        i, j = cell
        if opened < width[i, j] - 1e-6:
            continue
        if cell == goal:
            found = True
            break
        for di, dj in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ni, nj = i + di, j + dj
            if ni < 0 or nj < 0 or ni >= dist.shape[0] or nj >= dist.shape[1]:
                continue
            nxt = min(opened, float(dist[ni, nj]))
            if nxt > width[ni, nj]:
                width[ni, nj] = nxt
                parent[(ni, nj)] = cell
                heap.append((-nxt, (ni, nj)))
    if not found:
        return None, []
    cells = []
    cursor = goal
    while cursor is not None:
        cells.append(cursor)
        cursor = parent[cursor]
    return float(width[goal]), cells


def _path_gain(trial, spawn, floor_y, step, radius, cx, cz, width):
    grid = _viewer_grid(trial, floor_y, step)
    if grid is None:
        return None
    gx, gz, dist = grid
    spawn_ij = (
        int(np.clip(round((spawn[0] - float(gx[0])) / step), 0, len(gx) - 1)),
        int(np.clip(round((spawn[1] - float(gz[0])) / step), 0, len(gz) - 1)),
    )
    tight = _flood_mask(dist < radius, spawn_ij)
    if _on_border(tight):
        return None
    goal = (
        int(np.clip(round((cx - float(gx[0])) / step), 0, len(gx) - 1)),
        int(np.clip(round((cz - float(gz[0])) / step), 0, len(gz) - 1)),
    )
    new_width, _cells = _widest_path(dist, spawn_ij, goal)
    if new_width is None or new_width < width + 0.02:
        return None
    return new_width


def clear_door_crumbs(
    segments,
    spawn: tuple[float, float],
    floor_y: float,
    radius: float = 0.32,
    enter: float = 0.18,
    limit: int = 8,
):
    """Remove short sheets that stand in a doorway the body can use.

    A room the body can reach only by squeezing past a fragment is the
    target. Every short sheet in that pinch goes at once. A long jamb is
    left in place. Anything that opens the exterior is discarded.
    """
    current = [list(seg) for seg in segments]
    removed = 0
    skipped: list[tuple[float, float]] = []
    step = 0.08
    for _ in range(limit):
        grid = _viewer_grid(current, floor_y, step)
        if grid is None:
            break
        gx, gz, dist = grid
        spawn_ij = (
            int(np.clip(round((spawn[0] - float(gx[0])) / step), 0, len(gx) - 1)),
            int(np.clip(round((spawn[1] - float(gz[0])) / step), 0, len(gz) - 1)),
        )
        tight = _flood_mask(dist < radius, spawn_ij)
        if _on_border(tight):
            break
        loose = _flood_mask(dist < enter, spawn_ij)
        outside = loose & ~tight
        deep = outside & ~ndimage.binary_dilation(tight, iterations=3)
        deep[0, :] = False
        deep[-1, :] = False
        deep[:, 0] = False
        deep[:, -1] = False
        labels, nlabels = ndimage.label(deep)
        if nlabels == 0:
            break
        sizes = np.bincount(labels.ravel())
        sizes[0] = 0
        room = None
        center = None
        for lab in np.argsort(-sizes):
            if int(sizes[lab]) < 20:
                break
            ii, jj = np.nonzero(labels == lab)
            cx = float(np.mean(gx[ii]))
            cz = float(np.mean(gz[jj]))
            if any(np.hypot(cx - sx, cz - sz) < 0.8 for sx, sz in skipped):
                continue
            room = (ii, jj)
            center = (cx, cz)
            break
        if room is None or center is None:
            break
        ii, jj = room
        cx, cz = center
        nearest = int(np.argmin((gx[ii] - cx) ** 2 + (gz[jj] - cz) ** 2))
        goal = (int(ii[nearest]), int(jj[nearest]))
        width, cells = _widest_path(dist, spawn_ij, goal)
        if width is None:
            skipped.append(center)
            continue
        pinch = [cell for cell in cells if float(dist[cell]) <= width + 0.04]
        if not pinch:
            skipped.append(center)
            continue
        samples = [(float(gx[i]), float(gz[j])) for i, j in pinch]
        probe = np.array(
            [[px, floor_y + height, pz] for px, pz in samples for height in (0.5, 1.05, 1.6)],
            dtype=np.float64,
        )
        ranked = []
        for index, seg in enumerate(current):
            gap = float(viewer_distance(probe, [tuple(seg)]).min())
            length = float(np.hypot(seg[2] - seg[0], seg[3] - seg[1]))
            ranked.append((gap, index, length))
        ranked.sort()
        crumbs = [
            index
            for gap, index, length in ranked
            if length <= 0.40 and gap <= max(width + 0.10, 0.36)
        ]
        accepted = False
        if crumbs:
            trial = [seg for index, seg in enumerate(current) if index not in set(crumbs)]
            gained = _path_gain(trial, spawn, floor_y, step, radius, cx, cz, width)
            if gained is not None:
                current = trial
                removed += len(crumbs)
                accepted = True
        if accepted:
            continue
        for gap, index, length in ranked[:6]:
            if gap > radius + 0.05:
                break
            if length > 0.50:
                continue
            trial = current[:index] + current[index + 1 :]
            gained = _path_gain(trial, spawn, floor_y, step, radius, cx, cz, width)
            if gained is None:
                continue
            current = trial
            removed += 1
            accepted = True
            break
        if not accepted:
            skipped.append(center)
    return [tuple(seg) for seg in current], removed


def build(points: np.ndarray, opacity: np.ndarray | None, options: Options) -> Result:
    points, opacity, clipped = clip_outliers(points, opacity)
    points, opacity, opacity_note = filter_opacity(points, opacity, options.min_opacity)
    floor_y, ceiling = find_floor(points[:, 1])
    print(
        f"floor {floor_y:.3f} ceiling {ceiling} points {len(points)}",
        flush=True,
    )
    # A ceiling is horizontal, so the vertical-normal test drops it.
    # Cutting the band at a guessed ceiling removed real wall points.
    high = floor_y + options.wall_high
    band = (points[:, 1] >= floor_y + options.wall_low) & (points[:, 1] <= high)
    wall = points[band]
    if len(wall) < 100:
        raise CollisionError(
            f"only {len(wall)} points in the wall band above the floor at {floor_y:.2f}"
        )
    centers, normals, vertical_cells, all_cells = voxel_normals(
        wall, options.normal_cell, options.min_count
    )
    if len(centers) < options.min_cells:
        raise CollisionError(
            f"only {len(centers)} vertical cells; the scan may not be Y-up"
        )
    rng = np.random.default_rng(options.seed)
    planes = extract_planes(centers, normals, options, rng)
    planes = merge_planes(planes, centers)
    groups = assign_points(wall, planes)
    segments = []
    for normal, rho, group in groups:
        segments.extend(emit_plane(normal, rho, group, floor_y, options))
    segments = coalesce_sheets(segments, vgap=options.vertical_gap)
    segments = absorb_covered(segments)
    segments, dropped = filter_air(segments, wall, 0.16)
    vertices, indices = segments_to_mesh(segments)
    if len(indices) < 12:
        raise CollisionError("the fit produced no wall faces")
    pmin = wall.min(axis=0) - 0.5
    pmax = wall.max(axis=0) + 0.5
    vmin = vertices.min(axis=0)
    vmax = vertices.max(axis=0)
    if np.any(vmin < pmin) or np.any(vmax > pmax):
        raise CollisionError(
            f"mesh bounds {vmin.tolist()} {vmax.tolist()} leave the scan"
        )
    lengths = []
    centers_xyz = []
    for x0, z0, x1, z1, y0, y1 in segments:
        lengths.append(float(np.hypot(x1 - x0, z1 - z0)))
        centers_xyz.append([(x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5])
    from scipy.spatial import cKDTree

    air_dist, _idx = cKDTree(wall).query(np.asarray(centers_xyz), workers=-1)
    air_share = float(np.mean(air_dist > 0.15))
    if air_share > 0.02:
        raise CollisionError(f"air share {air_share:.3f} is above 0.02")
    stats = {
        "points": int(len(points)),
        "clipped": clipped,
        "opacity": opacity_note,
        "floor": round(floor_y, 3),
        "ceiling": None if ceiling is None else round(ceiling, 3),
        "wallPoints": int(len(wall)),
        "voxels": all_cells,
        "verticalCells": vertical_cells,
        "planes": len(planes),
        "segments": len(segments),
        "droppedAir": dropped,
        "tris": int(len(indices) // 3),
        "verts": int(len(vertices)),
        "airShare": round(air_share, 4),
        "medianGap": round(float(np.median(air_dist)), 4),
        "lengthP50": round(float(np.median(lengths)), 3),
        "lengthMax": round(float(np.max(lengths)), 3),
        "boundsMin": [round(float(v), 2) for v in vmin],
        "boundsMax": [round(float(v), 2) for v in vmax],
    }
    return Result(vertices, indices, segments, floor_y, stats)


def run_self_test() -> None:
    turned = apply_preset(np.array([[1.0, 0.6, 2.0]]), "RoomTour3d")
    if not np.allclose(turned, [[1.0, 0.0, -2.0]]):
        raise CollisionError(f"RoomTour3d frame is {turned}")
    z_up = convert_up(np.array([[1.0, 2.0, 3.0]]), "z")
    if not np.allclose(z_up, [[1.0, 3.0, -2.0]]):
        raise CollisionError(f"z-up conversion is {z_up}")
    fixed = decode_fixed24(bytes([0x00, 0x10, 0x00] * 3), 12)
    if not np.allclose(fixed, [[1.0, 1.0, 1.0]]):
        raise CollisionError(f"fixed24 +1 is {fixed}")
    negative = decode_fixed24(bytes([0x00, 0xF0, 0xFF] * 3), 12)
    if not np.allclose(negative, [[-1.0, -1.0, -1.0]]):
        raise CollisionError(f"fixed24 -1 is {negative}")

    rng = np.random.default_rng(2)

    def patchy_band():
        """One wall whose columns do not share a bottom or a top."""
        zs = np.arange(-1.5, 1.5, 0.04)
        parts = []
        for k, z in enumerate(zs):
            if k % 7 == 0:
                continue
            y_lo = 0.20 + (0.25 if k % 2 else 0.0)
            y_hi = 2.05 + (0.15 if k % 3 == 0 else 0.0)
            ys = np.arange(y_lo, y_hi, 0.04)
            parts.append(
                np.stack([np.full(len(ys), 1.15), ys, np.full(len(ys), z)], axis=1)
            )
        cloud = np.concatenate(parts, axis=0)
        cloud += rng.normal(0.0, 0.008, cloud.shape)
        return cloud

    def patch(x0, z0, x1, z1, y0, y1):
        length = float(np.hypot(x1 - x0, z1 - z0))
        cols = max(2, int(length / 0.03))
        rows = max(2, int((y1 - y0) / 0.03))
        t = np.linspace(0.0, 1.0, cols)
        y = np.linspace(y0, y1, rows)
        tt, yy = np.meshgrid(t, y)
        pts = np.stack(
            [
                x0 + (x1 - x0) * tt,
                yy,
                z0 + (z1 - z0) * tt,
            ],
            axis=-1,
        ).reshape(-1, 3)
        pts += rng.normal(0.0, 0.008, pts.shape)
        return pts

    walls = [
        patch(-2, -2, -2, -0.5, 0.15, 2.15),
        patch(-2, 0.5, -2, 2, 0.15, 2.15),
        patch(2, -2, 2, 2, 0.15, 2.15),
        patch(-2, -2, 2, -2, 0.15, 2.15),
        patch(-2, 2, 2, 2, 0.15, 2.15),
        patch(0.4, -1.2, 1.4, -0.2, 0.15, 2.15),
        patch(0.0, -1.2, 0.0, 1.2, 1.20, 1.90),
        patchy_band(),
    ]
    gx, gz = np.meshgrid(np.linspace(-1.7, 1.7, 50), np.linspace(-1.7, 1.7, 50))
    floor = np.stack([gx.ravel(), np.zeros(gx.size), gz.ravel()], axis=1)
    floor[:, 1] += rng.normal(0.0, 0.008, len(floor))
    dust = rng.normal(0.0, 0.4, (40, 3))
    dust[:, 1] = rng.uniform(0.8, 1.4, len(dust))
    cloud = np.concatenate(walls + [floor, dust], axis=0)
    result = build(cloud, None, Options())
    lengths = [
        float(np.hypot(x1 - x0, z1 - z0))
        for x0, z0, x1, z1, _y0, _y1 in result.segments
    ]
    if max(lengths) < 3.5:
        raise CollisionError(f"long wall fragmented, max length {max(lengths):.2f}")
    diagonal = [
        seg
        for seg in result.segments
        if abs(seg[2] - seg[0]) > 0.4 and abs(seg[3] - seg[1]) > 0.4
    ]
    diag_len = [float(np.hypot(s[2] - s[0], s[3] - s[1])) for s in diagonal]
    if not diag_len or max(diag_len) < 1.0:
        raise CollisionError(f"diagonal wall is not one sheet: {diag_len}")
    door = segment_distance(np.array([[-2.0, 1.0, 0.0]]), result.segments)[0]
    if door < 0.35:
        raise CollisionError(f"door at (-2, 0) clearance {door:.3f}")
    high = [
        seg
        for seg in result.segments
        if abs(seg[0]) < 0.25 and abs(seg[2]) < 0.25
    ]
    if not high or min(seg[4] for seg in high) < 1.05:
        raise CollisionError(f"high patch was extended downward: {high}")
    center = segment_distance(np.array([[-1.0, 1.0, 1.2]]), result.segments)[0]
    if center < 0.6:
        raise CollisionError(f"open floor has collision, clearance {center:.3f}")
    band = [
        seg
        for seg in result.segments
        if abs(0.5 * (seg[0] + seg[2]) - 1.15) < 0.12 and abs(seg[3] - seg[1]) > abs(seg[2] - seg[0])
    ]
    band_len = [float(np.hypot(s[2] - s[0], s[3] - s[1])) for s in band]
    if not band_len or max(band_len) < 2.4:
        raise CollisionError(f"patchy wall stayed a comb: {band_len}")
    if result.stats["tris"] > 48:
        raise CollisionError(f"synthetic room has {result.stats['tris']} tris")

    def sheet(x0, z0, x1, z1):
        return (x0, z0, x1, z1, 0.2, 2.5)

    # A 1 m door with a short sheet in the middle. The body fits the door
    # and does not fit past the sheet. The sheet goes, the room stays shut.
    boxed = [
        sheet(0, 0, 4, 0),
        sheet(0, 3, 4, 3),
        sheet(0, 0, 0, 3),
        sheet(4, 0, 4, 3),
        sheet(2, 0, 2, 1.0),
        sheet(2, 2.0, 2, 3),
        sheet(2, 1.42, 2, 1.58),
    ]
    cleared, dropped = clear_door_crumbs(boxed, (1.0, 1.5), 0.0)
    if dropped < 1 or len(cleared) != len(boxed) - 1:
        raise CollisionError(f"door crumb stayed, dropped {dropped}")
    door = segment_distance(np.array([[2.0, 1.05, 1.5]]), cleared)[0]
    if door < 0.4:
        raise CollisionError(f"cleared door still blocked, clearance {door:.3f}")
    print("self-test ok", json.dumps(result.stats), flush=True)


def _pair(text: str, count: int) -> tuple[float, ...]:
    parts = [float(p) for p in text.split(",")]
    if len(parts) != count:
        raise CollisionError(f"expected {count} comma-separated numbers, got {text}")
    return tuple(parts)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("input", nargs="?", type=Path)
    parser.add_argument("-o", "--output", type=Path)
    parser.add_argument("--frame", choices=["identity", "RoomTour3d"], default="identity")
    parser.add_argument("--up", choices=["y", "z"], default="y")
    parser.add_argument("--rotate-x", type=float, default=None)
    parser.add_argument("--translate", default=None)
    parser.add_argument("--min-opacity", type=float, default=0.05)
    parser.add_argument("--cell", type=float, default=0.05)
    parser.add_argument("--normal-cell", type=float, default=0.18)
    parser.add_argument("--plane-tol", type=float, default=0.05)
    parser.add_argument("--vertical-gap", type=float, default=0.40)
    parser.add_argument("--horizontal-gap", type=float, default=0.12)
    parser.add_argument("--step-top", type=float, default=0.70)
    parser.add_argument("--spawn", default=None, help="feet x,z in the walk frame")
    parser.add_argument(
        "--body",
        type=float,
        default=0.32,
        help="clearance a passage must keep, in meters",
    )
    parser.add_argument("--probe", action="append", default=[])
    parser.add_argument("--probe-shift", default="0,0,0")
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        run_self_test()
        if args.input is None:
            return 0
    if args.input is None or args.output is None:
        parser.error("input and -o are required")
    points, opacity = load_cloud(args.input)
    print(f"loaded {len(points)} points from {args.input}", flush=True)
    points = convert_up(points, args.up)
    points = apply_preset(points, args.frame)
    if args.rotate_x is not None:
        points = rotate_x(points, args.rotate_x)
    if args.translate:
        shift = _pair(args.translate, 3)
        points = points + np.array(shift)
    options = Options(
        cell=args.cell,
        normal_cell=args.normal_cell,
        plane_tol=args.plane_tol,
        vertical_gap=args.vertical_gap,
        horizontal_gap=args.horizontal_gap,
        step_top=args.step_top,
        min_opacity=args.min_opacity,
        seed=args.seed,
    )
    result = build(points, opacity, options)
    probes = [_pair(item, 2) for item in args.probe]
    spawn = _pair(args.spawn, 2) if args.spawn else None
    slide = _pair(args.probe_shift, 3)
    if spawn is not None:
        mesh_spawn = (spawn[0] - slide[0], spawn[1] - slide[2])
        opened, removed = clear_pinches(
            result.segments,
            mesh_spawn,
            result.floor_y,
            radius=args.body,
        )
        opened, relieved = open_pockets(
            opened,
            mesh_spawn,
            result.floor_y,
            radius=args.body,
        )
        opened, crumbs = clear_door_crumbs(
            opened,
            mesh_spawn,
            result.floor_y,
            radius=args.body,
        )
        removed += relieved + crumbs
        result.segments = opened
        result.vertices, result.indices = segments_to_mesh(opened)
        lengths = [
            float(np.hypot(s[2] - s[0], s[3] - s[1])) for s in opened
        ] or [0.0]
        result.stats["pinchesRemoved"] = removed
        result.stats["segments"] = len(opened)
        result.stats["tris"] = int(len(result.indices) // 3)
        result.stats["verts"] = int(len(result.vertices))
        result.stats["lengthP50"] = round(float(np.median(lengths)), 3)
        result.stats["lengthMax"] = round(float(np.max(lengths)), 3)
    write_glb(args.output, result.vertices, result.indices)
    report, flood = measure(result.segments, result.floor_y, spawn, probes, slide)
    summary = {
        "output": str(args.output),
        "bytes": args.output.stat().st_size,
        **result.stats,
        "probes": report,
        "flood": flood,
    }
    print(json.dumps(summary), flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except CollisionError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1)
