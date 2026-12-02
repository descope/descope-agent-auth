"""Shared phase-2 exchange machinery.

Both ConnectionsClient and ResourcesClient consume whatever phase-1 credential
the client holds, build the management-style bearer header
(``Bearer <project_id>:<credential>``), call an outbound token endpoint, and map
the result -- including the headline 404 -> ConnectionAuthorizationRequired path.
"""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import Any

from .._async import maybe_await
from .._endpoints import OUTBOUND_CONNECT
from .._http import HttpClient
from ..errors import (
    AgentAuthError,
    ConnectionAuthorizationRequired,
    ConnectUrlFailed,
    PolicyDenied,
    TokenExchangeFailed,
)
from ..store.base import TokenStore
from ..types import ApprovalRequest, Credential, VaultToken


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _parse_expiry(value: Any) -> float | None:
    """Map Descope's accessTokenExpiry (epoch number or RFC3339 string) to unix time."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        # Heuristic: treat very large values as milliseconds.
        return float(value) / 1000.0 if value > 1e12 else float(value)
    if isinstance(value, str):
        v = value.strip()
        if not v:
            return None
        try:
            return float(v)
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(v.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            return None
    return None


def token_object_to_vault_token(obj: dict[str, Any]) -> VaultToken:
    return VaultToken(
        access_token=str(obj.get("accessToken", "")),
        token_type=obj.get("accessTokenType") or "Bearer",
        expires_at=_parse_expiry(obj.get("accessTokenExpiry")),
        scopes=list(obj.get("scopes") or []),
        refresh_token=obj.get("refreshToken"),
        has_refresh_token=bool(obj.get("hasRefreshToken")),
        app_id=obj.get("appId"),
        user_id=obj.get("userId"),
        raw={k: v for k, v in obj.items() if k not in ("accessToken", "refreshToken")},
    )


class VaultBackend:
    def __init__(
        self,
        *,
        http: HttpClient,
        project_id: str,
        get_credential: Callable[[], Awaitable[Credential]],
        store: TokenStore,
        approval_gate: Callable[[ApprovalRequest], Awaitable[None]] | None = None,
        skew_seconds: float = 60.0,
        cache_tokens: bool = True,
        acts_as_client: bool = False,
        get_client_auth: Callable[[], dict[str, str] | None] | None = None,
        get_identity_key: Callable[[], str | None] | None = None,
    ) -> None:
        self._http = http
        self._project_id = project_id
        self._get_credential = get_credential
        self._store = store
        # Runs a CIBA approval before a sensitive exchange; raises on denial/timeout.
        self._approval_gate = approval_gate
        self._skew = skew_seconds
        # When False, never read or write the phase-2 token cache: every fetch hits
        # Descope, so Policies are re-enforced on every call (caching a token skips
        # the retrieval-time policy check until it expires).
        self._cache_tokens = cache_tokens
        # Used to bind each cached token to the caller that fetched it (see _scoped_key).
        self._acts_as_client = acts_as_client
        self._get_client_auth = get_client_auth
        self._get_identity_key = get_identity_key

    # -- auth ---------------------------------------------------------------

    async def _auth_header(self) -> tuple[str, bool]:
        """Return (header_value, is_privileged) for the current credential."""
        cred = await self._get_credential()
        return f"Bearer {self._project_id}:{cred.token}", cred.is_privileged

    # -- cache --------------------------------------------------------------

    async def _scoped_key(self, cache_key: str, act_as_user_token: str | None) -> str:
        """Bind a cache key to the project and to the caller the fetch authenticates as.

        Descope decides per caller whether it may read a Connection token, so a cached
        token may only be served to that same caller: never to another user acting
        through this client, nor to another agent client or project sharing the
        TokenStore. The caller is a digest of ``act_as_user_token``; otherwise the
        agent's client ID (a client-credentials agent acting as itself), the
        provider's stable identity, or a digest of its current credential. No raw
        token lands in the key.
        """
        if act_as_user_token:
            principal = "user:" + _digest(act_as_user_token)
        else:
            client_id = None
            if self._acts_as_client and self._get_client_auth is not None:
                client_id = (self._get_client_auth() or {}).get("client_id")
            identity = self._get_identity_key() if self._get_identity_key else None
            if client_id:
                principal = "client:" + _digest(client_id)
            elif identity:
                principal = "id:" + _digest(identity)
            else:
                principal = "cred:" + _digest((await self._get_credential()).token)
        return f"{cache_key}:project:{_digest(self._project_id)}:{principal}"

    async def _cache_get(self, cache_key: str) -> VaultToken | None:
        raw = await maybe_await(self._store.get(cache_key))
        if raw is None:
            return None
        try:
            obj = json.loads(raw)
        except (ValueError, TypeError):
            return None
        token = token_object_to_vault_token(obj)
        if token.is_expired(skew_seconds=self._skew):
            await maybe_await(self._store.delete(cache_key))
            return None
        return token

    async def _cache_set(self, cache_key: str, token: VaultToken) -> None:
        payload = dict(token.raw or {})
        payload["accessToken"] = token.access_token
        ttl = None
        if token.expires_at is not None:
            ttl = max(0.0, token.expires_at - time.time())
        await maybe_await(self._store.set(cache_key, json.dumps(payload), ttl_seconds=ttl))

    # -- exchange -----------------------------------------------------------

    async def fetch(
        self,
        *,
        path: str,
        body: dict[str, Any],
        cache_key: str,
        connection: str,
        identifier: str | None,
        connect_body: dict[str, Any] | None,
        force_refresh: bool,
        require_approval: ApprovalRequest | None = None,
        act_as_user_token: str | None = None,
    ) -> VaultToken:
        # Phase-2 CIBA gate: a real person must sign off before this sensitive
        # exchange proceeds. Runs before any cache hit so the approval is never
        # skipped for a cached token.
        if require_approval is not None:
            if self._approval_gate is None:
                raise AgentAuthError(
                    "require_approval was set but no approval provider is configured on "
                    "the client; pass approval=CibaProvider(...) to AgentAuthClient"
                )
            await self._approval_gate(require_approval)

        if self._cache_tokens:
            cache_key = await self._scoped_key(cache_key, act_as_user_token)
        if self._cache_tokens and not force_refresh:
            cached = await self._cache_get(cache_key)
            if cached is not None:
                return cached

        # act_as_user_token: present a specific user's Descope access token for this
        # call so the vault fetch is user-scoped, instead of the client's credential.
        if act_as_user_token:
            header = f"Bearer {self._project_id}:{act_as_user_token}"
        else:
            header, _privileged = await self._auth_header()
        resp = await self._http.post_json(
            path, json=body, headers={"Authorization": header, "Content-Type": "application/json"}
        )

        if resp.ok and resp.json and resp.json.get("token"):
            token = token_object_to_vault_token(resp.json["token"])
            if self._cache_tokens:
                await self._cache_set(cache_key, token)
            return token

        # 404 -> user has not connected (or token cleared / wrong scopes).
        if resp.status_code == 404:
            message = f"connection '{connection}' is not authorized for this identity yet"
            connect_url: str | None = None
            connect_error: str | None = None
            if connect_body is not None:
                try:
                    connect_url = await self._request_connect_url(connect_body, header)
                except ConnectUrlFailed as e:
                    connect_error = str(e)
                    message = f"{message}; no connect URL: {connect_error}"
            raise ConnectionAuthorizationRequired(
                message,
                connect_url=connect_url,
                connection=connection,
                identifier=identifier,
                connect_error=connect_error,
            )

        # 401/403 -> Policy (or auth) denied. Meaningful for agent tokens;
        # a management key is unrestricted, so a 403 there is a real config error.
        if resp.status_code in (401, 403):
            raise PolicyDenied(
                f"policy denied for connection '{connection}' "
                f"({resp.status_code}): {_msg(resp.json) or resp.text}",
                connection=connection,
                scopes=body.get("scopes"),
            )

        raise TokenExchangeFailed(
            f"token exchange failed ({resp.status_code}): {_msg(resp.json) or resp.text}",
            status_code=resp.status_code,
        )

    async def get_connect_url(
        self, *, connect_body: dict[str, Any] | None, act_as_user_token: str | None = None
    ) -> str | None:
        """Proactively generate a connect URL (the explicit authorize path).
        Raises ``ConnectUrlFailed`` with Descope's reason if no URL comes back."""
        if connect_body is None:
            return None
        if act_as_user_token:
            header = f"Bearer {self._project_id}:{act_as_user_token}"
        else:
            header, _privileged = await self._auth_header()
        return await self._request_connect_url(connect_body, header)

    async def _request_connect_url(self, connect_body: dict[str, Any], header: str) -> str:
        try:
            resp = await self._http.post_json(
                OUTBOUND_CONNECT,
                json=connect_body,
                headers={"Authorization": header, "Content-Type": "application/json"},
            )
        except ConnectUrlFailed:
            raise
        except AgentAuthError as e:
            raise ConnectUrlFailed(f"connect URL request failed: {e}") from e
        url: str | None = resp.json.get("url") if resp.ok and resp.json else None
        if url:
            return url
        reason = _msg(resp.json) or resp.text or "response had no url"
        raise ConnectUrlFailed(
            f"connect URL request failed ({resp.status_code}): {reason}",
            status_code=resp.status_code,
        )


def _msg(body: dict[str, Any] | None) -> str | None:
    if not body:
        return None
    return body.get("errorDescription") or body.get("error") or body.get("message")
