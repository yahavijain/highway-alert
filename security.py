"""Admin API key check and per-client rate limiting."""
import os
import secrets
import threading
import time
from collections import defaultdict, deque

from fastapi import Header, HTTPException, Request

WINDOW_SECONDS = 60
_hits: dict = defaultdict(deque)
_lock = threading.Lock()


def reset_limits():
    with _lock:
        _hits.clear()


def rate_limit(name: str, env_var: str, default: int):
    """Allow at most `default` calls per minute per client IP (override with env_var)."""

    def dependency(request: Request):
        limit = int(os.getenv(env_var, default))
        client = request.client.host if request.client else "unknown"
        now = time.monotonic()
        with _lock:
            q = _hits[(name, client)]
            while q and now - q[0] > WINDOW_SECONDS:
                q.popleft()
            if len(q) >= limit:
                retry = int(WINDOW_SECONDS - (now - q[0])) + 1
                raise HTTPException(
                    429,
                    "Too many requests. Please slow down.",
                    headers={"Retry-After": str(retry)},
                )
            q.append(now)

    return dependency


limit_location = rate_limit("location", "RATE_LIMIT_LOCATION", 60)
limit_report = rate_limit("report", "RATE_LIMIT_REPORT", 10)
limit_read = rate_limit("read", "RATE_LIMIT_READ", 120)


def require_admin(x_api_key: str | None = Header(default=None)):
    expected = os.getenv("ADMIN_API_KEY")
    if not expected:
        raise HTTPException(503, "Admin API key is not configured on the server")
    if not x_api_key or not secrets.compare_digest(
        x_api_key.encode(), expected.encode()
    ):
        raise HTTPException(401, "Invalid or missing API key")