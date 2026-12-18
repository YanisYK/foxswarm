"""Pipelined group synthesis runner for FoxSwarm parallel waves.

Runs specialist tasks concurrently and dispatches background Group Integrator
tasks as soon as each batch of ``group_min`` winners settles when pipelining
is enabled, while preserving deterministic outcome ordering, lossless track
writing, group-error fallback, and clean cancellation propagation.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
from collections.abc import Callable, Iterable, Sequence
from typing import Any

__all__ = [
    "is_winner_outcome",
    "run_wave_with_pipelined_groups",
]

logger = logging.getLogger(__name__)

_FAILURE_STATUSES = frozenset(
    {
        "error",
        "failed",
        "failure",
        "cancelled",
        "canceled",
        "timeout",
        "timed_out",
        "aborted",
    }
)


def is_winner_outcome(outcome: Any) -> bool:
    """Return True if a specialist or group outcome represents a usable winner."""
    if outcome is None or isinstance(outcome, BaseException):
        return False
    if isinstance(outcome, bool):
        return outcome
    if isinstance(outcome, dict):
        if "ok" in outcome:
            return bool(outcome["ok"])
        if "success" in outcome:
            return bool(outcome["success"])
        status = str(outcome.get("status", "")).strip().lower()
        if status in _FAILURE_STATUSES:
            return False
        return not (
            outcome.get("error")
            and not (outcome.get("result") or outcome.get("solution"))
        )
    return True


def _positional_arity(fn: Callable[..., Any]) -> tuple[int, int, bool]:
    """Return (required_pos, max_pos, has_varargs) for a callable."""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return (0, 0, True)

    required_pos = 0
    max_pos = 0
    has_varargs = False
    for param in sig.parameters.values():
        if param.kind in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        ):
            max_pos += 1
            if param.default is inspect.Parameter.empty:
                required_pos += 1
        elif param.kind is inspect.Parameter.VAR_POSITIONAL:
            has_varargs = True
    return (required_pos, max_pos, has_varargs)


async def _invoke_comp(
    run_comp_fn: Callable[..., Any],
    slot_idx: int,
    angle: Any,
    arity: tuple[int, int, bool],
) -> Any:
    req, _, _ = arity
    result = run_comp_fn(slot_idx, angle) if req == 2 else run_comp_fn(angle)
    if inspect.isawaitable(result):
        return await result
    return result


async def _invoke_write_track(
    write_track_fn: Callable[..., Any] | None,
    slot_idx: int,
    angle: Any,
    outcome: Any,
    arity: tuple[int, int, bool] | None,
) -> Any:
    if write_track_fn is None:
        return outcome
    req, max_p, has_varargs = arity if arity is not None else (0, 0, True)
    if req == 1 or (not has_varargs and max_p == 1):
        entry = write_track_fn(outcome)
    elif req == 2 or (not has_varargs and max_p == 2):
        entry = write_track_fn(angle, outcome)
    else:
        entry = write_track_fn(slot_idx, angle, outcome)
    if inspect.isawaitable(entry):
        entry = await entry
    return outcome if entry is None else entry


async def _invoke_group(
    run_group_fn: Callable[..., Any],
    group_idx: int,
    batch: list[Any],
    arity: tuple[int, int, bool],
) -> Any:
    req, max_p, has_varargs = arity
    if req == 1 or (not has_varargs and max_p == 1):
        result = run_group_fn(batch)
    else:
        result = run_group_fn(group_idx, batch)
    if inspect.isawaitable(result):
        return await result
    return result


def _select_next_batch_size(
    pending_count: int,
    remaining_workers: int,
    group_min: int,
    group_max: int,
) -> int:
    """Choose the next group batch size, or 0 if no batch is ready."""
    if pending_count < group_min:
        return 0
    if remaining_workers > 0:
        return group_min
    if pending_count <= group_max:
        return pending_count
    if 2 * group_min <= pending_count <= 2 * group_max:
        return pending_count // 2
    return group_min


def _extract_task_outcome(task: asyncio.Task[Any]) -> Any:
    """Extract a completed specialist task's return value or exception."""
    if task.cancelled():
        return asyncio.CancelledError()
    exc = task.exception()
    if exc is not None:
        return exc
    return task.result()


async def _cancel_and_drain(tasks: Iterable[asyncio.Task[Any]]) -> None:
    """Cancel unfinished tasks and drain all tasks to prevent leak warnings."""
    task_list = list(tasks)
    if not task_list:
        return
    for task in task_list:
        if not task.done():
            task.cancel()
    await asyncio.gather(*task_list, return_exceptions=True)


async def _record_completed_tasks(
    done_tasks: Iterable[asyncio.Task[Any]],
    task_to_slot: dict[asyncio.Task[Any], int],
    angles: list[Any],
    outcomes: list[Any],
    pending_indexed: list[tuple[int, Any]],
    write_track_fn: Callable[..., Any] | None,
    track_arity: tuple[int, int, bool] | None,
    write_immediately: bool,
) -> None:
    """Store completed outcomes in slot order and optionally write track files."""
    for task in sorted(done_tasks, key=lambda item: task_to_slot[item]):
        slot_idx = task_to_slot[task]
        outcome = _extract_task_outcome(task)
        outcomes[slot_idx] = outcome
        if write_immediately and is_winner_outcome(outcome):
            entry = await _invoke_write_track(
                write_track_fn, slot_idx, angles[slot_idx], outcome, track_arity
            )
            pending_indexed.append((slot_idx, entry))


def _dispatch_ready_groups(
    pending_indexed: list[tuple[int, Any]],
    remaining_workers: int,
    group_min: int,
    group_max: int,
    run_group_fn: Callable[..., Any],
    group_arity: tuple[int, int, bool],
    dispatched_groups: list[tuple[int, list[tuple[int, Any]], asyncio.Task[Any]]],
) -> None:
    """Pop ready batches from pending_indexed and launch background group tasks."""
    while True:
        batch_size = _select_next_batch_size(
            len(pending_indexed), remaining_workers, group_min, group_max
        )
        if batch_size <= 0:
            break
        batch_indexed = sorted(pending_indexed[:batch_size], key=lambda item: item[0])
        del pending_indexed[:batch_size]
        group_idx = len(dispatched_groups) + 1
        batch_entries = [entry for _, entry in batch_indexed]
        task = asyncio.create_task(
            _invoke_group(run_group_fn, group_idx, batch_entries, group_arity)
        )
        dispatched_groups.append((group_idx, batch_indexed, task))


async def _collect_group_results(
    dispatched_groups: list[tuple[int, list[tuple[int, Any]], asyncio.Task[Any]]],
    unbatched_indexed: list[tuple[int, Any]],
) -> list[Any]:
    """Await dispatched group tasks in order; restore failed batches losslessly."""
    pipelined_groups: list[Any] = []
    for group_idx, batch_indexed, task in dispatched_groups:
        if not task.done():
            await asyncio.wait({task})
        group_outcome = _extract_task_outcome(task)
        if isinstance(group_outcome, BaseException):
            logger.warning(
                "Pipelined group %d failed (%r); restoring %d entries to unbatched.",
                group_idx,
                group_outcome,
                len(batch_indexed),
            )
            unbatched_indexed.extend(batch_indexed)
            continue
        if is_winner_outcome(group_outcome):
            pipelined_groups.append(group_outcome)
        else:
            logger.warning(
                "Pipelined group %d returned non-winner outcome; restoring %d entries.",
                group_idx,
                len(batch_indexed),
            )
            unbatched_indexed.extend(batch_indexed)
    return pipelined_groups


async def run_wave_with_pipelined_groups(
    wave_angles: Sequence[Any],
    run_comp_fn: Callable[..., Any],
    run_group_fn: Callable[..., Any] | None,
    write_track_fn: Callable[..., Any] | None,
    group_min: int = 8,
    group_max: int = 10,
    enable_pipelining: bool = True,
) -> dict[str, Any]:
    """Run a specialist wave and pipeline group synthesis as batches settle.

    Canonical callback signatures (arity-adaptive for caller convenience):
    - ``run_comp_fn(angle)`` (or ``run_comp_fn(slot_idx, angle)``)
    - ``write_track_fn(slot_idx, angle, outcome)`` (or ``(angle, outcome)`` / ``(outcome)``)
    - ``run_group_fn(group_idx, batch)`` with 1-based ``group_idx`` (or ``(batch)``)

    Returns a dictionary containing:
    - ``outcomes``: list matching ``wave_angles`` order (raw results or Exceptions)
    - ``winners``: successful specialist outcomes in ``wave_angles`` order
    - ``pipelined_groups``: successful Group Integrator results in group order
    - ``unbatched_entries``: lossless track entries not merged into a succeeded group
    - ``pipelined_used``: True iff at least one pipelined group succeeded
    """
    if group_min < 1:
        raise ValueError(f"group_min must be >= 1, got {group_min}")
    if group_max < group_min:
        raise ValueError(f"group_max ({group_max}) must be >= group_min ({group_min})")

    angles = list(wave_angles)
    total = len(angles)
    if total == 0:
        return {
            "outcomes": [],
            "winners": [],
            "pipelined_groups": [],
            "unbatched_entries": [],
            "pipelined_used": False,
        }

    comp_arity = _positional_arity(run_comp_fn)
    track_arity = _positional_arity(write_track_fn) if write_track_fn is not None else None
    group_arity = _positional_arity(run_group_fn) if run_group_fn is not None else (0, 0, True)
    can_pipeline = bool(
        enable_pipelining and run_group_fn is not None and total >= group_min
    )

    outcomes: list[Any] = [None] * total
    pending_indexed: list[tuple[int, Any]] = []
    dispatched_groups: list[tuple[int, list[tuple[int, Any]], asyncio.Task[Any]]] = []

    task_to_slot: dict[asyncio.Task[Any], int] = {}
    all_comp_tasks: list[asyncio.Task[Any]] = []
    for slot_idx, angle in enumerate(angles):
        task = asyncio.create_task(_invoke_comp(run_comp_fn, slot_idx, angle, comp_arity))
        task_to_slot[task] = slot_idx
        all_comp_tasks.append(task)

    inflight: set[asyncio.Task[Any]] = set(all_comp_tasks)
    try:
        while inflight:
            done, inflight = await asyncio.wait(
                inflight, return_when=asyncio.FIRST_COMPLETED
            )
            await _record_completed_tasks(
                done,
                task_to_slot,
                angles,
                outcomes,
                pending_indexed,
                write_track_fn,
                track_arity,
                write_immediately=can_pipeline,
            )
            if can_pipeline and run_group_fn is not None:
                _dispatch_ready_groups(
                    pending_indexed,
                    len(inflight),
                    group_min,
                    group_max,
                    run_group_fn,
                    group_arity,
                    dispatched_groups,
                )

        if not can_pipeline:
            for slot_idx, outcome in enumerate(outcomes):
                if is_winner_outcome(outcome):
                    entry = await _invoke_write_track(
                        write_track_fn, slot_idx, angles[slot_idx], outcome, track_arity
                    )
                    pending_indexed.append((slot_idx, entry))

        pipelined_groups = await _collect_group_results(dispatched_groups, pending_indexed)
    except BaseException:
        group_tasks = [task for _, _, task in dispatched_groups]
        await _cancel_and_drain([*all_comp_tasks, *group_tasks])
        raise

    winners = [outcome for outcome in outcomes if is_winner_outcome(outcome)]
    unbatched_entries = [
        entry for _, entry in sorted(pending_indexed, key=lambda item: item[0])
    ]
    return {
        "outcomes": outcomes,
        "winners": winners,
        "pipelined_groups": pipelined_groups,
        "unbatched_entries": unbatched_entries,
        "pipelined_used": bool(pipelined_groups),
    }
