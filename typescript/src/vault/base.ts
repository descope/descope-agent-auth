/**
 * Shared phase-2 exchange machinery.
 *
 * Both ConnectionsClient and ResourcesClient consume whatever phase-1 credential
 * the client holds, build the management-style bearer header
 * (`Bearer <projectId>:<credential>`), call an outbound token endpoint, and map
 * the result -- including the headline 404 -> ConnectionAuthorizationRequired path.
 */

import { OUTBOUND_CONNECT } from '../endpoints';
import {
  AgentAuthError,
  ConnectionAuthorizationRequired,
  ConnectUrlFailed,
  PolicyDenied,
  TokenExchangeFailed,
} from '../errors';
import type { HttpClient, HttpResponse } from '../httpClient';
import { sha256Base64Url } from '../runtime';
import type { TokenStore } from '../store/base';
import {
  type ApprovalRequest,
  type Credential,
  type VaultToken,
  vaultTokenExpired,
} from '../types';

export type ApprovalGate = (request: ApprovalRequest) => Promise<void>;

/** Map Descope's accessTokenExpiry (epoch number or RFC3339 string) to unix seconds. */
export const parseExpiry = (value: unknown): number | undefined => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') {
    return value > 1e12 ? value / 1000 : value;
  }
  if (typeof value === 'string') {
    const v = value.trim();
    if (!v) return undefined;
    const num = Number(v);
    if (!Number.isNaN(num)) return num > 1e12 ? num / 1000 : num;
    const ms = Date.parse(v);
    return Number.isNaN(ms) ? undefined : ms / 1000;
  }
  return undefined;
};

export const tokenObjectToVaultToken = (obj: Record<string, any>): VaultToken => {
  const raw: Record<string, unknown> = {};
  Object.entries(obj).forEach(([k, v]) => {
    if (k !== 'accessToken' && k !== 'refreshToken') raw[k] = v;
  });
  return {
    accessToken: String(obj.accessToken ?? ''),
    tokenType: obj.accessTokenType || 'Bearer',
    expiresAt: parseExpiry(obj.accessTokenExpiry),
    scopes: Array.isArray(obj.scopes) ? obj.scopes : [],
    refreshToken: obj.refreshToken,
    hasRefreshToken: Boolean(obj.hasRefreshToken),
    appId: obj.appId,
    userId: obj.userId,
    raw,
  };
};

export interface FetchArgs {
  path: string;
  body: Record<string, unknown>;
  cacheKey: string;
  connection: string;
  identifier?: string;
  connectBody?: Record<string, unknown>;
  forceRefresh: boolean;
  requireApproval?: ApprovalRequest;
  actAsUserToken?: string;
}

/** Where VaultBackend learns who a fetch authenticates as, to scope its cache. */
export interface PrincipalSource {
  actsAsClient?: boolean;
  getClientAuth?: () => Record<string, string> | undefined;
  getIdentityKey?: () => string | undefined;
}

export class VaultBackend {
  constructor(
    private readonly http: HttpClient,
    private readonly projectId: string,
    private readonly getCredential: () => Promise<Credential>,
    private readonly store: TokenStore,
    private readonly approvalGate?: ApprovalGate,
    private readonly skewSeconds = 60,
    // When false, never read/write the phase-2 token cache: every fetch hits
    // Descope, so Policies are re-enforced on every call (a cached token skips the
    // retrieval-time policy check until it expires).
    private readonly cacheTokens = true,
    // Used to bind each cached token to the caller that fetched it (see scopedKey).
    private readonly principal: PrincipalSource = {},
  ) {}

  /**
   * Bind a cache key to the project and to the caller the fetch authenticates as.
   *
   * Descope decides per caller whether it may read a Connection token, so a cached
   * token may only be served to that same caller: never to another user acting
   * through this client, nor to another agent client or project sharing the
   * TokenStore. The caller is a digest of `actAsUserToken`; otherwise the agent's
   * client ID (a client-credentials agent acting as itself), the provider's stable
   * identity, or a digest of its current credential. No raw token lands in the key.
   */
  private async scopedKey(cacheKey: string, actAsUserToken?: string): Promise<string> {
    let principal: string;
    if (actAsUserToken) {
      principal = `user:${await sha256Base64Url(actAsUserToken)}`;
    } else {
      const clientId = this.principal.actsAsClient
        ? this.principal.getClientAuth?.()?.client_id
        : undefined;
      const identity = this.principal.getIdentityKey?.();
      if (clientId) principal = `client:${await sha256Base64Url(clientId)}`;
      else if (identity) principal = `id:${await sha256Base64Url(identity)}`;
      else principal = `cred:${await sha256Base64Url((await this.getCredential()).token)}`;
    }
    return `${cacheKey}:project:${await sha256Base64Url(this.projectId)}:${principal}`;
  }

  private async authHeader(): Promise<string> {
    const cred = await this.getCredential();
    return `Bearer ${this.projectId}:${cred.token}`;
  }

  private async cacheGet(cacheKey: string): Promise<VaultToken | undefined> {
    const rawStr = await this.store.get(cacheKey);
    if (!rawStr) return undefined;
    let obj: Record<string, any>;
    try {
      obj = JSON.parse(rawStr);
    } catch {
      return undefined;
    }
    const token = tokenObjectToVaultToken(obj);
    if (vaultTokenExpired(token, this.skewSeconds)) {
      await this.store.delete(cacheKey);
      return undefined;
    }
    return token;
  }

  private async cacheSet(cacheKey: string, token: VaultToken): Promise<void> {
    const payload: Record<string, unknown> = {
      ...(token.raw ?? {}),
      accessToken: token.accessToken,
    };
    const ttl =
      token.expiresAt !== undefined ? Math.max(0, token.expiresAt - Date.now() / 1000) : undefined;
    await this.store.set(cacheKey, JSON.stringify(payload), ttl);
  }

  async fetch(args: FetchArgs): Promise<VaultToken> {
    // Phase-2 CIBA gate: a real person must sign off before this sensitive
    // exchange proceeds. Runs before any cache hit so the approval is never
    // skipped for a cached token.
    if (args.requireApproval) {
      if (!this.approvalGate) {
        throw new AgentAuthError(
          'requireApproval was set but no approval provider is configured on the client; ' +
            'pass approval: new CibaProvider(...) to AgentAuthClient',
        );
      }
      await this.approvalGate(args.requireApproval);
    }

    const cacheKey = this.cacheTokens
      ? await this.scopedKey(args.cacheKey, args.actAsUserToken)
      : args.cacheKey;
    if (this.cacheTokens && !args.forceRefresh) {
      const cached = await this.cacheGet(cacheKey);
      if (cached) return cached;
    }

    // actAsUserToken: present a specific user's Descope access token for this call
    // so the vault fetch is user-scoped, instead of the client's credential.
    const header = args.actAsUserToken
      ? `Bearer ${this.projectId}:${args.actAsUserToken}`
      : await this.authHeader();
    const resp = await this.http.postJson(args.path, args.body, { Authorization: header });

    if (resp.ok && resp.json?.token) {
      const token = tokenObjectToVaultToken(resp.json.token);
      if (this.cacheTokens) await this.cacheSet(cacheKey, token);
      return token;
    }

    // 404 -> user has not connected (or token cleared / wrong scopes).
    if (resp.statusCode === 404) {
      let message = `connection '${args.connection}' is not authorized for this identity yet`;
      let connectUrl: string | undefined;
      let connectError: string | undefined;
      if (args.connectBody) {
        try {
          connectUrl = await this.requestConnectUrl(args.connectBody, header);
        } catch (err) {
          if (!(err instanceof ConnectUrlFailed)) throw err;
          connectError = err.message;
          message = `${message}; no connect URL: ${connectError}`;
        }
      }
      throw new ConnectionAuthorizationRequired(message, {
        connectUrl,
        connection: args.connection,
        identifier: args.identifier,
        connectError,
      });
    }

    // 401/403 -> Policy (or auth) denied. Meaningful for agent tokens;
    // a management key is unrestricted, so a 403 there is a real config error.
    if (resp.statusCode === 401 || resp.statusCode === 403) {
      throw new PolicyDenied(
        `policy denied for connection '${args.connection}' ` +
          `(${resp.statusCode}): ${msg(resp.json) ?? resp.text}`,
        { connection: args.connection, scopes: args.body.scopes as string[] | undefined },
      );
    }

    throw new TokenExchangeFailed(
      `token exchange failed (${resp.statusCode}): ${msg(resp.json) ?? resp.text}`,
      { statusCode: resp.statusCode },
    );
  }

  /**
   * Proactively generate a connect URL (the explicit authorize path).
   * Throws `ConnectUrlFailed` with Descope's reason if no URL comes back.
   */
  async getConnectUrl(
    connectBody: Record<string, unknown> | undefined,
    actAsUserToken?: string,
  ): Promise<string | undefined> {
    if (!connectBody) return undefined;
    const header = actAsUserToken
      ? `Bearer ${this.projectId}:${actAsUserToken}`
      : await this.authHeader();
    return this.requestConnectUrl(connectBody, header);
  }

  private async requestConnectUrl(
    connectBody: Record<string, unknown>,
    header: string,
  ): Promise<string> {
    let resp: HttpResponse;
    try {
      resp = await this.http.postJson(OUTBOUND_CONNECT, connectBody, { Authorization: header });
    } catch (err) {
      if (err instanceof ConnectUrlFailed) throw err;
      if (err instanceof AgentAuthError) {
        throw new ConnectUrlFailed(`connect URL request failed: ${err.message}`);
      }
      throw err;
    }
    const url: string | undefined = resp.ok && resp.json ? resp.json.url : undefined;
    if (url) return url;
    const reason = msg(resp.json) ?? (resp.text || 'response had no url');
    throw new ConnectUrlFailed(`connect URL request failed (${resp.statusCode}): ${reason}`, {
      statusCode: resp.statusCode,
    });
  }
}

function msg(body: any): string | undefined {
  if (!body) return undefined;
  return body.errorDescription || body.error || body.message;
}
