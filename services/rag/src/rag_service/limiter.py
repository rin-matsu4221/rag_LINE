"""FIFO admission in one event loop; no durable jobs or post-disconnect promise."""

import asyncio
from collections import deque
from contextlib import asynccontextmanager


class BusyError(RuntimeError):
    pass


class FairLimiter:
    def __init__(self, capacity: int, wait_seconds: float):
        self.capacity = capacity
        self.wait_seconds = wait_seconds
        self.active = 0
        self.waiters: deque[asyncio.Future] = deque()

    def _release(self):
        self.active -= 1
        while self.waiters and self.active < self.capacity:
            future = self.waiters.popleft()
            if not future.done():
                self.active += 1
                future.set_result(None)

    @asynccontextmanager
    async def slot(self):
        future = None
        granted = False
        try:
            if self.active < self.capacity and not self.waiters:
                self.active += 1
                granted = True
            else:
                future = asyncio.get_running_loop().create_future()
                self.waiters.append(future)
                try:
                    await asyncio.wait_for(asyncio.shield(future), self.wait_seconds)
                    granted = True
                except TimeoutError:
                    raise BusyError("BUSY") from None
            yield
        finally:
            # A cancellation/timeout can race with a grant. Reclaim either kind of permit.
            if future is not None and not granted:
                if future.done() and not future.cancelled():
                    granted = True
                else:
                    future.cancel()
                    if future in self.waiters:
                        self.waiters.remove(future)
            if granted:
                self._release()
