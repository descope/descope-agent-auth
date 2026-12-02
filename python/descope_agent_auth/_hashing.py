"""Hashing helpers shared by the vault clients."""

from __future__ import annotations

import hashlib


def digest(value: str) -> str:
    """Hex SHA-256 of ``value``, used to put caller identities in cache keys without the raw token."""
    return hashlib.sha256(value.encode("utf-8")).hexdigest()
