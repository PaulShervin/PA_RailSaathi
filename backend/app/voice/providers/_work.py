"""Shared plumbing for the local providers: a bounded number of concurrent jobs and blocking work run in threads."""

import threading
import time
from collections.abc import Callable
from typing import TypeVar

import anyio

from app.voice.providers.base import ProviderBusy, ProviderTimeout

T = TypeVar("T")
POLL_SECONDS = 0.025


async def run_limited(slots: threading.BoundedSemaphore, fn: Callable[[], T], queue_wait_s: float,
                      timeout_s: float) -> T:
    """Run blocking `fn` in a worker thread when a slot is free within `queue_wait_s` (else ProviderBusy).

    The slot is released when the thread really finishes, even if the caller already gave up after `timeout_s`
    (ProviderTimeout), so abandoned work still counts against the limit and cannot pile up unbounded."""
    deadline = time.monotonic() + queue_wait_s
    while not slots.acquire(blocking=False):
        if time.monotonic() >= deadline:
            raise ProviderBusy("The speech service is busy. Try again in a moment.")
        await anyio.sleep(POLL_SECONDS)

    state = {"started": False, "abandoned": False}
    guard = threading.Lock()

    def job() -> T:
        with guard:
            if state["abandoned"]:  # cancelled before the thread got going: the caller already released the slot
                raise ProviderTimeout("Speech processing was cancelled.")
            state["started"] = True
        try:
            return fn()
        finally:
            slots.release()

    try:
        with anyio.fail_after(timeout_s):
            return await anyio.to_thread.run_sync(job, abandon_on_cancel=True)
    except TimeoutError as exc:
        raise ProviderTimeout("Speech processing took too long.") from exc
    finally:
        with guard:
            if not state["started"]:
                state["abandoned"] = True
                slots.release()
