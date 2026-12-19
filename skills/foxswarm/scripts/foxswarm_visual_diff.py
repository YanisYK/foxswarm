"""Backstage-only Round N-1 vs Round N visual diff helper for FoxSwarm.

Snapshots verified visual PNGs after each round into
``<run_dir>/tracks/round_visuals/`` and builds compact annotated side-by-side
``Before | After`` PNG sheets under ``<run_dir>/tracks/before_after/`` strictly
for Stage 3 Round 2+ Jury judges (read_file inspection only).

This module NEVER modifies ``rendered_artifacts``, ``final_render``, or any UI
state. Pillow is optional: when unavailable, sheet generation degrades to a
clean no-op returning an empty list.
"""

from __future__ import annotations

import hashlib
import logging
import math
import os
import re
import shutil
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

try:
    from PIL import Image, ImageChops, ImageDraw, ImageFont

    HAS_PILLOW = True
except ImportError:  # pragma: no cover - optional dependency fallback
    Image = None  # type: ignore[assignment]
    ImageChops = None  # type: ignore[assignment]
    ImageDraw = None  # type: ignore[assignment]
    ImageFont = None  # type: ignore[assignment]
    HAS_PILLOW = False

__all__ = [
    "HAS_PILLOW",
    "build_backstage_before_after_sheets",
    "format_backstage_diff_block",
    "snapshot_round_visuals",
]

LOGGER = logging.getLogger(__name__)

BACKSTAGE_VISUALS_SUBDIR = Path("tracks") / "round_visuals"
BACKSTAGE_DIFF_SUBDIR = Path("tracks") / "before_after"
SUPPORTED_PNG_SUFFIXES = frozenset({".png"})
DEFAULT_DIFF_THRESHOLD_PCT = 0.05

MAX_PANEL_WIDTH = 960
MAX_PANEL_HEIGHT = 1200
MIN_SHEET_WIDTH = 560
HEADER_HEIGHT = 40
SUBHEADER_HEIGHT = 24
FOOTER_HEIGHT = 26
OUTER_PADDING = 12
PANEL_GUTTER = 12

_NONZERO_LUT = [0] + [255] * 255
_KEY_CLEAN_RE = re.compile(r"[^A-Za-z0-9._-]+")
_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "con",
        "prn",
        "aux",
        "nul",
        *(f"com{idx}" for idx in range(1, 10)),
        *(f"lpt{idx}" for idx in range(1, 10)),
    }
)


def _pillow_available() -> bool:
    """Return True only when Pillow modules are loaded and active."""
    return bool(
        HAS_PILLOW
        and Image is not None
        and ImageChops is not None
        and ImageDraw is not None
    )


def _validate_run_dir(run_dir: str | Path) -> Path:
    """Resolve and validate the run directory path."""
    raw = str(run_dir).strip()
    if not raw or "\x00" in raw:
        raise ValueError("run_dir must be a non-empty path without null bytes")
    return Path(raw).resolve()


def _validate_round_idx(value: Any, name: str) -> int:
    """Ensure a round index is a non-negative integer."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{name} must be an integer, got {value!r}")
    if value < 0:
        raise ValueError(f"{name} must be >= 0, got {value!r}")
    return value


def _validate_threshold_pct(value: Any) -> float:
    """Validate diff_threshold_pct as a finite non-negative float."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError(f"diff_threshold_pct must be numeric, got {value!r}")
    threshold = float(value)
    if math.isnan(threshold) or math.isinf(threshold) or threshold < 0.0:
        raise ValueError(
            f"diff_threshold_pct must be a finite number >= 0, got {value!r}"
        )
    return threshold


def _ensure_within_dir(target: Path, allowed_root: Path) -> Path:
    """Ensure target resolves strictly inside allowed_root."""
    resolved_root = allowed_root.resolve()
    resolved_target = target.resolve()
    if not resolved_target.is_relative_to(resolved_root):
        raise ValueError(
            f"Path escapes allowed backstage directory: {resolved_target}"
        )
    return resolved_target


def _safe_filename_stem(raw_key: str) -> str:
    """Convert an arbitrary artifact key into a portable, traversal-safe stem."""
    text = str(raw_key).strip()
    if text.lower().endswith(".png"):
        text = text[:-4]
    cleaned = _KEY_CLEAN_RE.sub("_", text).strip("._-")
    if not cleaned:
        cleaned = "artifact"
    if cleaned.lower() in _WINDOWS_RESERVED_NAMES:
        cleaned = f"v_{cleaned}"
    if len(cleaned) > 64:
        digest = hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:8]
        cleaned = f"{cleaned[:55]}_{digest}"
    return cleaned


def _safe_slug(raw_key: str) -> str:
    """Return a normalized lowercase slug for fallback artifact matching."""
    return _safe_filename_stem(raw_key).lower()


def _extract_artifact_entry(
    item: Any,
    fallback_key: str | None = None,
) -> tuple[str, Path] | None:
    """Extract a validated (key, png_path) pair from a path string, Path, or dict."""
    raw_path: Any = None
    label: str | None = fallback_key

    if isinstance(item, (str, Path)):
        raw_path = item
    elif isinstance(item, Mapping):
        if item.get("verified") is False:
            return None
        for path_field in ("path", "file_path", "file", "abs_path", "png_path"):
            if item.get(path_field):
                raw_path = item[path_field]
                break
        if label is None:
            for key_field in ("key", "artifact_key", "label", "name", "viewport", "id"):
                val = item.get(key_field)
                if isinstance(val, str) and val.strip():
                    label = val.strip()
                    break
    else:
        return None

    if raw_path is None:
        return None
    raw_str = str(raw_path).strip()
    if not raw_str or "\x00" in raw_str:
        return None

    candidate = Path(raw_str)
    if candidate.suffix.lower() not in SUPPORTED_PNG_SUFFIXES:
        return None
    try:
        if not candidate.is_file() or candidate.stat().st_size <= 0:
            return None
    except OSError:
        return None

    key = (label or candidate.stem or "artifact").strip()
    return key, candidate.resolve()


def _normalize_artifacts(artifacts: Any) -> list[tuple[str, Path]]:
    """Normalize supported artifact containers into deterministic (key, Path) pairs."""
    if not artifacts:
        return []

    raw_pairs: list[tuple[str, Path]] = []
    if isinstance(artifacts, Mapping):
        for map_key, value in artifacts.items():
            key_hint = str(map_key).strip() if map_key is not None else None
            entry = _extract_artifact_entry(value, fallback_key=key_hint)
            if entry is not None:
                raw_pairs.append(entry)
    elif isinstance(artifacts, (str, Path)):
        entry = _extract_artifact_entry(artifacts)
        if entry is not None:
            raw_pairs.append(entry)
    elif isinstance(artifacts, (set, frozenset)):
        for item in sorted(artifacts, key=lambda value: str(value)):
            entry = _extract_artifact_entry(item)
            if entry is not None:
                raw_pairs.append(entry)
    elif isinstance(artifacts, Sequence):
        for item in artifacts:
            entry = _extract_artifact_entry(item)
            if entry is not None:
                raw_pairs.append(entry)
    else:
        return []

    deduped: list[tuple[str, Path]] = []
    seen_keys: dict[str, int] = {}
    for key, path in raw_pairs:
        count = seen_keys.get(key, 0) + 1
        seen_keys[key] = count
        final_key = key if count == 1 else f"{key}_{count}"
        deduped.append((final_key, path))
    return deduped


def _copy_file_atomic(src: Path, dst: Path) -> None:
    """Copy src to dst atomically without mutating src."""
    if src.resolve() == dst.resolve():
        return
    fd, tmp_name = tempfile.mkstemp(prefix=".snap_", suffix=".png", dir=str(dst.parent))
    tmp_path = Path(tmp_name)
    try:
        os.close(fd)
        shutil.copy2(src, tmp_path)
        tmp_path.replace(dst)
    except BaseException:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _sha256_file(path: Path) -> str:
    """Return SHA-256 hex digest of a file using fixed-size streaming reads."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _files_byte_identical(path_a: Path, path_b: Path) -> bool:
    """Fast byte-equality check avoiding Pillow decoding on unchanged PNGs."""
    try:
        if path_a.resolve() == path_b.resolve():
            return True
        if path_a.stat().st_size != path_b.stat().st_size:
            return False
        return _sha256_file(path_a) == _sha256_file(path_b)
    except OSError:
        return False


def _resolve_prev_match(
    curr_key: str,
    curr_path: Path,
    prev_map: Mapping[str, str | Path],
) -> Path | None:
    """Match a current artifact key against previous round snapshots."""
    matched_raw: str | Path | None = prev_map.get(curr_key)
    if matched_raw is None:
        target_slugs = {_safe_slug(curr_key), _safe_slug(curr_path.stem)}
        for prev_key, prev_val in prev_map.items():
            if _safe_slug(str(prev_key)) in target_slugs:
                matched_raw = prev_val
                break
    if matched_raw is None:
        return None

    raw_str = str(matched_raw).strip()
    if not raw_str or "\x00" in raw_str:
        return None
    candidate = Path(raw_str)
    try:
        if not candidate.is_file() or candidate.stat().st_size <= 0:
            return None
        return candidate.resolve()
    except OSError:
        return None


def _build_padded_rgba(image_rgba: Any, width: int, height: int) -> Any:
    """Pad an RGBA image to (width, height) when sizes differ across rounds."""
    if image_rgba.size == (width, height):
        return image_rgba
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    canvas.paste(image_rgba, (0, 0))
    return canvas


def _compute_image_diff(before_rgba: Any, after_rgba: Any) -> dict[str, Any]:
    """Compute changed pixel ratio and changed bounding box using Pillow C ops."""
    w1, h1 = before_rgba.size
    w2, h2 = after_rgba.size
    cw, ch = max(w1, w2), max(h1, h2)
    total_pixels = cw * ch
    max_pixels = getattr(Image, "MAX_IMAGE_PIXELS", None) or 89_478_485
    if total_pixels > max_pixels:
        raise ValueError(f"Padded visual diff canvas {cw}x{ch} exceeds pixel safety limit ({max_pixels})")
    if total_pixels <= 0:
        return {
            "diff_pct": 0.0,
            "changed_ratio": 0.0,
            "changed_pixels": 0,
            "total_pixels": 0,
            "changed_bbox": None,
            "canvas_size": (cw, ch),
            "size_changed": (w1, h1) != (w2, h2),
        }

    before_cmp = _build_padded_rgba(before_rgba, cw, ch)
    after_cmp = _build_padded_rgba(after_rgba, cw, ch)

    diff_img = ImageChops.difference(before_cmp, after_cmp)
    r_ch, g_ch, b_ch, a_ch = diff_img.split()
    max_diff = ImageChops.lighter(
        ImageChops.lighter(r_ch, g_ch),
        ImageChops.lighter(b_ch, a_ch),
    )
    mask = max_diff.point(_NONZERO_LUT, mode="L")

    size_changed = (w1, h1) != (w2, h2)
    if size_changed:
        min_w, min_h = min(w1, w2), min(h1, h2)
        mask_draw = ImageDraw.Draw(mask)
        if cw > min_w:
            mask_draw.rectangle([min_w, 0, cw - 1, ch - 1], fill=255)
        if ch > min_h:
            mask_draw.rectangle([0, min_h, cw - 1, ch - 1], fill=255)

    changed_bbox = mask.getbbox()
    changed_pixels = int(mask.histogram()[255]) if changed_bbox is not None else 0
    changed_ratio = changed_pixels / total_pixels
    diff_pct = changed_ratio * 100.0

    return {
        "diff_pct": diff_pct,
        "changed_ratio": changed_ratio,
        "changed_pixels": changed_pixels,
        "total_pixels": total_pixels,
        "changed_bbox": list(changed_bbox) if changed_bbox is not None else None,
        "canvas_size": (cw, ch),
        "size_changed": size_changed,
    }


def _load_label_font(size: int) -> Any:
    """Load Pillow's built-in font safely across Pillow 9/10/11+."""
    if ImageFont is None:
        return None
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _flatten_to_panel(image_rgba: Any, canvas_size: tuple[int, int]) -> Any:
    """Composite an RGBA image onto a neutral dark panel backdrop."""
    cw, ch = canvas_size
    base = Image.new("RGBA", (cw, ch), (24, 28, 36, 255))
    overlay = _build_padded_rgba(image_rgba, cw, ch)
    return Image.alpha_composite(base, overlay).convert("RGB")


def _project_bbox(
    bbox: Sequence[int],
    canvas_size: tuple[int, int],
    panel_size: tuple[int, int],
) -> tuple[int, int, int, int]:
    """Map a changed bbox from comparison canvas coordinates into panel space."""
    cw, ch = canvas_size
    pw, ph = panel_size
    sx = pw / max(1, cw)
    sy = ph / max(1, ch)
    x0 = max(0, int(bbox[0] * sx) - 2)
    y0 = max(0, int(bbox[1] * sy) - 2)
    x1 = min(pw - 1, max(x0, int(bbox[2] * sx) + 1))
    y1 = min(ph - 1, max(y0, int(bbox[3] * sy) + 1))
    return x0, y0, x1, y1


def _save_image_atomic(image: Any, out_path: Path) -> None:
    """Save a Pillow Image to out_path atomically."""
    fd, tmp_name = tempfile.mkstemp(
        prefix=".diff_",
        suffix=".png",
        dir=str(out_path.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        os.close(fd)
        image.save(tmp_path, format="PNG", optimize=True)
        tmp_path.replace(out_path)
    except BaseException:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def _draw_sheet_chrome(
    draw: Any,
    layout: Mapping[str, int],
    meta: Mapping[str, Any],
) -> None:
    """Draw header, panel labels, divider, bbox highlights, and footer."""
    title_font = _load_label_font(14)
    small_font = _load_label_font(12)

    sheet_w = layout["sheet_w"]
    slot_w = layout["slot_w"]
    panel_w = layout["panel_w"]
    panel_h = layout["panel_h"]
    before_x = layout["before_x"]
    after_x = layout["after_x"]
    panels_y = layout["panels_y"]

    draw.rectangle([0, 0, sheet_w - 1, HEADER_HEIGHT - 1], fill=(22, 27, 34))
    title = (
        f"R{meta['prev_round']} BEFORE | R{meta['curr_round']} AFTER | "
        f"{meta['label']} | diff {meta['diff_pct']:.2f}%"
    )
    draw.text((OUTER_PADDING, 12), title, fill=(240, 246, 252), font=title_font)

    left_slot_x = OUTER_PADDING
    right_slot_x = OUTER_PADDING + slot_w + PANEL_GUTTER
    sub_y = HEADER_HEIGHT + 4
    bw, bh = meta["before_size"]
    aw, ah = meta["after_size"]
    draw.text(
        (left_slot_x, sub_y),
        f"BEFORE (Round {meta['prev_round']}) [{bw}x{bh}]",
        fill=(147, 197, 253),
        font=small_font,
    )
    draw.text(
        (right_slot_x, sub_y),
        f"AFTER (Round {meta['curr_round']}) [{aw}x{ah}]",
        fill=(110, 231, 183),
        font=small_font,
    )

    divider_x = OUTER_PADDING + slot_w + (PANEL_GUTTER // 2)
    draw.line(
        [(divider_x, HEADER_HEIGHT), (divider_x, panels_y + panel_h)],
        fill=(55, 65, 81),
        width=1,
    )

    changed_bbox = meta.get("changed_bbox")
    if changed_bbox is not None:
        cw, ch = meta["canvas_size"]
        bx0, by0, bx1, by1 = _project_bbox(changed_bbox, (cw, ch), (panel_w, panel_h))
        draw.rectangle(
            [before_x + bx0, panels_y + by0, before_x + bx1, panels_y + by1],
            outline=(96, 165, 250),
            width=1,
        )
        draw.rectangle(
            [after_x + bx0, panels_y + by0, after_x + bx1, panels_y + by1],
            outline=(245, 158, 11),
            width=2,
        )

    footer_y = panels_y + panel_h + 8
    bbox_text = str(changed_bbox) if changed_bbox is not None else "none"
    footer = (
        f"bbox {bbox_text} | pixels {meta['changed_pixels']}/{meta['total_pixels']} "
        f"({meta['diff_pct']:.2f}%) | backstage jury only"
    )
    draw.text((OUTER_PADDING, footer_y), footer, fill=(156, 163, 175), font=small_font)


def _render_before_after_sheet(
    before_rgba: Any,
    after_rgba: Any,
    meta: Mapping[str, Any],
    out_path: Path,
) -> None:
    """Render and atomically save a compact annotated Before | After PNG sheet."""
    cw, ch = meta["canvas_size"]
    scale = min(1.0, MAX_PANEL_WIDTH / max(1, cw), MAX_PANEL_HEIGHT / max(1, ch))
    panel_w = max(1, round(cw * scale))
    panel_h = max(1, round(ch * scale))

    resampling = getattr(Image, "Resampling", Image).LANCZOS
    before_panel = _flatten_to_panel(before_rgba, (cw, ch))
    after_panel = _flatten_to_panel(after_rgba, (cw, ch))
    if (panel_w, panel_h) != (cw, ch):
        before_panel = before_panel.resize((panel_w, panel_h), resampling)
        after_panel = after_panel.resize((panel_w, panel_h), resampling)

    min_slot_w = (MIN_SHEET_WIDTH - (2 * OUTER_PADDING) - PANEL_GUTTER) // 2
    slot_w = max(panel_w, min_slot_w)
    sheet_w = (2 * OUTER_PADDING) + (2 * slot_w) + PANEL_GUTTER
    sheet_h = (
        HEADER_HEIGHT
        + SUBHEADER_HEIGHT
        + panel_h
        + FOOTER_HEIGHT
        + (2 * OUTER_PADDING)
    )

    left_slot_x = OUTER_PADDING
    right_slot_x = OUTER_PADDING + slot_w + PANEL_GUTTER
    panels_y = HEADER_HEIGHT + SUBHEADER_HEIGHT + OUTER_PADDING
    before_x = left_slot_x + ((slot_w - panel_w) // 2)
    after_x = right_slot_x + ((slot_w - panel_w) // 2)

    sheet = Image.new("RGB", (sheet_w, sheet_h), (18, 22, 29))
    sheet.paste(before_panel, (before_x, panels_y))
    sheet.paste(after_panel, (after_x, panels_y))

    layout = {
        "sheet_w": sheet_w,
        "slot_w": slot_w,
        "panel_w": panel_w,
        "panel_h": panel_h,
        "before_x": before_x,
        "after_x": after_x,
        "panels_y": panels_y,
    }
    _draw_sheet_chrome(ImageDraw.Draw(sheet), layout, meta)
    _save_image_atomic(sheet, out_path)


def _build_single_diff_entry(
    key: str,
    prev_path: Path,
    curr_path: Path,
    prev_num: int,
    curr_num: int,
    threshold_pct: float,
    diff_dir: Path,
    used_names: set[str],
) -> dict[str, Any] | None:
    """Compare one Before/After PNG pair and emit its sheet if above threshold."""
    if _files_byte_identical(prev_path, curr_path):
        return None

    decode_errors: tuple[type[BaseException], ...] = (
        OSError,
        ValueError,
        SyntaxError,
        EOFError,
        *(
            (Image.DecompressionBombError,)
            if Image is not None and hasattr(Image, "DecompressionBombError")
            else ()
        ),
    )
    try:
        with Image.open(prev_path) as im_prev, Image.open(curr_path) as im_curr:
            before_size = [int(im_prev.size[0]), int(im_prev.size[1])]
            after_size = [int(im_curr.size[0]), int(im_curr.size[1])]
            before_rgba = im_prev.convert("RGBA")
            after_rgba = im_curr.convert("RGBA")
    except decode_errors as exc:
        LOGGER.debug("Skipping unreadable visual pair for %s: %s", key, exc)
        return None

    try:
        metrics = _compute_image_diff(before_rgba, after_rgba)
    except ValueError as exc:
        LOGGER.debug("Skipping oversized visual diff pair for %s: %s", key, exc)
        return None
    if metrics["diff_pct"] <= threshold_pct:
        return None

    diff_dir.mkdir(parents=True, exist_ok=True)
    stem = _safe_filename_stem(key)
    filename = f"r{prev_num}_vs_r{curr_num}_{stem}.png"
    if filename.lower() in used_names:
        digest = hashlib.sha256(key.encode("utf-8", errors="replace")).hexdigest()[:8]
        filename = f"r{prev_num}_vs_r{curr_num}_{stem}_{digest}.png"
    used_names.add(filename.lower())

    sheet_path = _ensure_within_dir(diff_dir / filename, diff_dir)
    render_meta = {
        "label": key,
        "prev_round": prev_num,
        "curr_round": curr_num,
        "before_size": before_size,
        "after_size": after_size,
        **metrics,
    }
    _render_before_after_sheet(before_rgba, after_rgba, render_meta, sheet_path)

    return {
        "label": key,
        "artifact_key": key,
        "prev_round": prev_num,
        "curr_round": curr_num,
        "before_path": str(prev_path),
        "after_path": str(curr_path),
        "sheet_path": str(sheet_path),
        "diff_pct": round(float(metrics["diff_pct"]), 4),
        "changed_ratio": round(float(metrics["changed_ratio"]), 6),
        "changed_pixels": int(metrics["changed_pixels"]),
        "total_pixels": int(metrics["total_pixels"]),
        "changed_bbox": metrics["changed_bbox"],
        "before_size": before_size,
        "after_size": after_size,
        "size_changed": bool(metrics["size_changed"]),
        "backstage_only": True,
    }


def snapshot_round_visuals(
    run_dir: str | Path,
    round_idx: int,
    verified_artifacts: Any,
) -> dict[str, str]:
    """Snapshot verified PNG artifacts into <run_dir>/tracks/round_visuals/.

    Returns a deterministic mapping of ``artifact_key -> snapshot_path``.
    Never mutates input artifacts, ``rendered_artifacts``, or any UI state.
    """
    run_root = _validate_run_dir(run_dir)
    round_num = _validate_round_idx(round_idx, "round_idx")
    normalized = _normalize_artifacts(verified_artifacts)
    if not normalized:
        return {}

    visuals_dir = _ensure_within_dir(run_root / BACKSTAGE_VISUALS_SUBDIR, run_root)
    visuals_dir.mkdir(parents=True, exist_ok=True)

    snapshots: dict[str, str] = {}
    used_names: set[str] = set()
    for key, src_path in normalized:
        stem = _safe_filename_stem(key)
        filename = f"round_{round_num}_{stem}.png"
        if filename.lower() in used_names:
            digest = hashlib.sha256(
                key.encode("utf-8", errors="replace")
            ).hexdigest()[:8]
            filename = f"round_{round_num}_{stem}_{digest}.png"
        used_names.add(filename.lower())

        dst_path = _ensure_within_dir(visuals_dir / filename, visuals_dir)
        try:
            _copy_file_atomic(src_path, dst_path)
        except OSError as exc:
            LOGGER.warning("Failed to snapshot visual %s: %s", key, exc)
            continue
        snapshots[key] = str(dst_path)

    return snapshots


def build_backstage_before_after_sheets(
    run_dir: str | Path,
    prev_round_idx: int,
    curr_round_idx: int,
    prev_snapshots: Mapping[str, str | Path] | None,
    curr_artifacts: Any,
    diff_threshold_pct: float = DEFAULT_DIFF_THRESHOLD_PCT,
) -> list[dict[str, Any]]:
    """Build annotated side-by-side Before | After PNG sheets for Jury judges.

    Writes strictly under ``<run_dir>/tracks/before_after/`` and ONLY emits a
    sheet when Pillow is available and ``diff_pct > diff_threshold_pct``.
    Returns a list of JSON-serializable sheet metadata dicts.
    """
    run_root = _validate_run_dir(run_dir)
    prev_num = _validate_round_idx(prev_round_idx, "prev_round_idx")
    curr_num = _validate_round_idx(curr_round_idx, "curr_round_idx")
    threshold = _validate_threshold_pct(diff_threshold_pct)

    if not _pillow_available() or not prev_snapshots:
        return []

    curr_pairs = _normalize_artifacts(curr_artifacts)
    if not curr_pairs:
        return []

    diff_dir = _ensure_within_dir(run_root / BACKSTAGE_DIFF_SUBDIR, run_root)
    sheets: list[dict[str, Any]] = []
    used_names: set[str] = set()

    for key, curr_path in curr_pairs:
        prev_path = _resolve_prev_match(key, curr_path, prev_snapshots)
        if prev_path is None:
            continue
        entry = _build_single_diff_entry(
            key=key,
            prev_path=prev_path,
            curr_path=curr_path,
            prev_num=prev_num,
            curr_num=curr_num,
            threshold_pct=threshold,
            diff_dir=diff_dir,
            used_names=used_names,
        )
        if entry is not None:
            sheets.append(entry)

    return sheets


def format_backstage_diff_block(
    diff_sheets: Sequence[Mapping[str, Any]] | None,
) -> str:
    """Format backstage Before | After sheet entries as a Jury prompt block.

    Returns an empty string when no diff sheets were generated.
    """
    if not diff_sheets or isinstance(diff_sheets, (str, bytes, Mapping)):
        return ""

    bullet_lines: list[str] = []
    for item in diff_sheets:
        if not isinstance(item, Mapping):
            continue
        sheet_path = str(item.get("sheet_path") or "").strip()
        if not sheet_path:
            continue

        label = str(item.get("label") or item.get("artifact_key") or "visual").strip()
        prev_r = item.get("prev_round")
        curr_r = item.get("curr_round")
        round_tag = (
            f" (Round {prev_r} -> Round {curr_r})"
            if prev_r is not None and curr_r is not None
            else ""
        )

        details: list[str] = []
        diff_pct = item.get("diff_pct")
        if isinstance(diff_pct, (int, float)) and not isinstance(diff_pct, bool):
            details.append(f"`{diff_pct:.2f}%` pixels changed")

        bbox = item.get("changed_bbox")
        if isinstance(bbox, (list, tuple)) and len(bbox) == 4:
            details.append(f"changed bbox `{list(bbox)}`")

        if item.get("size_changed"):
            b_sz = item.get("before_size")
            a_sz = item.get("after_size")
            if (
                isinstance(b_sz, (list, tuple))
                and isinstance(a_sz, (list, tuple))
                and len(b_sz) == 2
                and len(a_sz) == 2
            ):
                details.append(f"size `{b_sz[0]}x{b_sz[1]} -> {a_sz[0]}x{a_sz[1]}`")

        details.append(f"sheet: `{sheet_path}`")
        bullet_lines.append(f"- {label}{round_tag}: " + " | ".join(details))

    if not bullet_lines:
        return ""

    header_lines = [
        "Backstage Round-over-Round Visual Diff Sheets (Jury Inspection Only)",
        (
            "These side-by-side Before | After sheets live strictly backstage "
            "(never exposed to UI or rendered_artifacts). Inspect each sheet "
            "with read_file to verify concrete visual progress and catch regressions:"
        ),
    ]
    return "\n".join([*header_lines, *bullet_lines])
