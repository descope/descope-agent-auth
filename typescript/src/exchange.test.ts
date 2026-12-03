import nock from 'nock';
import { AgentAuthClient } from './client';
import { AgentAuthError, ConnectUrlFailed, PolicyDenied, TokenExchangeFailed } from './errors';
import {
  AccessTokenProvider,
  CibaProvider,
  ClientCredentialsProvider,
  ManagementKeyProvider,
} from './providers';
import { MemoryTokenStore } from './store';
import { BASE_URL, makeClient, PROJECT_ID, tokenObj } from './testutils';

// Agent client_credentials is served by the inbound-apps server.
const TOKEN_PATH = '/oauth2/v1/apps/token';
const CIBA_PATH = '/oauth2/v1/apps/bc-authorize';
const USER_LATEST = '/v1/mgmt/outbound/app/user/token/latest';
const USER_SCOPED = '/v1/mgmt/outbound/app/user/token';
const TENANT_LATEST = '/v1/mgmt/outbound/app/tenant/token/latest';
const TENANT_SCOPED = '/v1/mgmt/outbound/app/tenant/token';
const CONNECT_PATH = '/v1/mgmt/outbound/app/connect';

const silentLogger = { debug: () => {}, warn: () => {} };

beforeAll(() => {
  nock.disableNetConnect();
});

afterEach(() => {
  nock.cleanAll();
});

afterAll(() => {
  nock.enableNetConnect();
});

/** A client whose phase-1 credential acquisition is already stubbed. */
const agentClient = (): AgentAuthClient => {
  nock(BASE_URL).post(TOKEN_PATH).reply(200, { access_token: 'agent_at', expires_in: 3600 });
  return makeClient(new ClientCredentialsProvider({ clientId: 'cid', clientSecret: 's' }));
};

const mgmtClient = (): AgentAuthClient =>
  makeClient(
    new ManagementKeyProvider({
      managementKey: 'K123',
      allowManagementKey: true,
      logger: silentLogger,
    }),
  );

describe('ConnectionsClient.getToken', () => {
  it('omitted scopes -> /latest, carries the agent bearer header', async () => {
    let auth: string | undefined;
    let sentBody: any;
    nock(BASE_URL)
      .post(USER_LATEST, (body) => {
        sentBody = body;
        return true;
      })
      .reply(function reply() {
        auth = this.req.headers.authorization as string;
        return [200, { token: tokenObj() }];
      });

    const client = agentClient();
    const tok = await client.connections.getToken({
      connection: 'github',
      identifier: 'user@example.com',
    });
    expect(tok.accessToken).toBe('gho_downstream_token');
    expect(sentBody.scopes).toBeUndefined();
    expect(auth).toBe(`Bearer ${PROJECT_ID}:agent_at`);
  });

  it('explicit scopes -> scoped endpoint, full override', async () => {
    let sentBody: any;
    nock(BASE_URL)
      .post(USER_SCOPED, (body) => {
        sentBody = body;
        return true;
      })
      .reply(200, { token: tokenObj({ scopes: ['repo', 'read:org'] }) });

    const client = agentClient();
    const tok = await client.connections.getToken({
      connection: 'github',
      identifier: 'user@example.com',
      scopes: ['repo', 'read:org'],
    });
    expect(tok.scopes).toEqual(['repo', 'read:org']);
    expect(sentBody.scopes).toEqual(['repo', 'read:org']);
  });

  it('404 -> ConnectionAuthorizationRequired carrying the connect URL', async () => {
    nock(BASE_URL).post(USER_LATEST).reply(404, { error: 'not found' });
    nock(BASE_URL).post(CONNECT_PATH).reply(200, { url: 'https://api.descope.com/connect?x=1' });

    const client = agentClient();
    await expect(
      client.connections.getToken({ connection: 'github', identifier: 'user@example.com' }),
    ).rejects.toMatchObject({
      name: 'ConnectionAuthorizationRequired',
      connectUrl: 'https://api.descope.com/connect?x=1',
      connection: 'github',
    });
  });

  it('404 with no resolvable connect URL -> connectUrl undefined', async () => {
    nock(BASE_URL).post(USER_SCOPED).reply(404, { error: 'not found' });
    nock(BASE_URL).post(CONNECT_PATH).reply(500, { error: 'nope' }).persist();
    const client = agentClient();
    await expect(
      client.connections.getToken({
        connection: 'github',
        identifier: 'user@example.com',
        scopes: ['repo'],
      }),
    ).rejects.toMatchObject({
      name: 'ConnectionAuthorizationRequired',
      connectUrl: undefined,
      connectError: expect.stringContaining('connect URL request failed'),
    });
  });

  it('404 reports why there is no connect URL', async () => {
    nock(BASE_URL).post(USER_LATEST).reply(404, { error: 'not found' });
    nock(BASE_URL).post(CONNECT_PATH).reply(400, { errorDescription: 'redirect URL not allowed' });
    const client = agentClient();
    const err = await client.connections
      .getToken({ connection: 'github', identifier: 'user@example.com' })
      .catch((e) => e);
    expect(err.name).toBe('ConnectionAuthorizationRequired');
    expect(err.connectUrl).toBeUndefined();
    expect(err.connectError).toContain('400');
    expect(err.connectError).toContain('redirect URL not allowed');
    expect(err.message).toContain('redirect URL not allowed');
  });

  it('connect request nests scopes + extra fields under options', async () => {
    const client = agentClient();
    let connectBody: any;
    nock(BASE_URL).post(USER_SCOPED).reply(404, { error: 'no' });
    nock(BASE_URL)
      .post(CONNECT_PATH, (b) => {
        connectBody = b;
        return true;
      })
      .reply(200, { url: 'https://api.descope.com/connect' });

    await client.connections
      .getToken({
        connection: 'github',
        identifier: 'user@example.com',
        scopes: ['repo'],
        redirectUrl: 'https://app/cb',
        connectOptions: { prompt: ['consent'] },
      })
      .catch(() => undefined);

    expect(connectBody.options.scopes).toEqual(['repo']);
    expect(connectBody.options.redirectUrl).toBe('https://app/cb');
    expect(connectBody.options.prompt).toEqual(['consent']);
    expect(connectBody.scopes).toBeUndefined(); // not at top level
  });

  it('403 -> PolicyDenied', async () => {
    nock(BASE_URL).post(USER_LATEST).reply(403, { error: 'policy denied' });
    const client = agentClient();
    await expect(
      client.connections.getToken({ connection: 'github', identifier: 'user@example.com' }),
    ).rejects.toBeInstanceOf(PolicyDenied);
  });

  it('500 -> TokenExchangeFailed', async () => {
    // 500 is a retryable status; the exchange retries up to 3 times.
    nock(BASE_URL).post(USER_LATEST).times(3).reply(500, { error: 'boom' });
    const client = agentClient();
    await expect(
      client.connections.getToken({ connection: 'github', identifier: 'user@example.com' }),
    ).rejects.toBeInstanceOf(TokenExchangeFailed);
  });

  it('management key -> unrestricted exchange with key bearer header', async () => {
    let auth: string | undefined;
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(function reply() {
        auth = this.req.headers.authorization as string;
        return [200, { token: tokenObj() }];
      });
    const client = mgmtClient();
    const tok = await client.connections.getToken({
      connection: 'github',
      identifier: 'user@example.com',
    });
    expect(tok.accessToken).toBe('gho_downstream_token');
    expect(auth).toBe(`Bearer ${PROJECT_ID}:K123`);
  });

  it('caches downstream tokens (second call served from cache)', async () => {
    const scope = nock(BASE_URL).post(USER_LATEST).reply(200, { token: tokenObj() });
    const client = agentClient();
    await client.connections.getToken({ connection: 'github', identifier: 'user@example.com' });
    await client.connections.getToken({ connection: 'github', identifier: 'user@example.com' });
    expect(scope.isDone()).toBe(true); // only one interceptor consumed
  });

  it('cacheTokens:false fetches every time (Policies re-enforced per call)', async () => {
    nock(BASE_URL).post(USER_LATEST).reply(200, { token: tokenObj() });
    nock(BASE_URL).post(USER_LATEST).reply(200, { token: tokenObj() });
    const client = makeClient(
      new ManagementKeyProvider({
        managementKey: 'K123',
        allowManagementKey: true,
        logger: silentLogger,
      }),
      { cacheTokens: false },
    );
    await client.connections.getToken({ connection: 'github', identifier: 'u@x.com' });
    await client.connections.getToken({ connection: 'github', identifier: 'u@x.com' });
    expect(nock.pendingMocks()).toHaveLength(0); // both interceptors consumed -> no cache
  });

  it('threads tenantId into the user-token body', async () => {
    let sentBody: any;
    nock(BASE_URL)
      .post(USER_LATEST, (b) => {
        sentBody = b;
        return true;
      })
      .reply(200, { token: tokenObj() });
    const client = agentClient();
    await client.connections.getToken({
      connection: 'github',
      identifier: 'user@example.com',
      tenantId: 't1',
    });
    expect(sentBody.tenantId).toBe('t1');
  });

  it('same user + different tenant do not collide in cache', async () => {
    // One token per tenant for the same Connection; each distinct tenant hits net.
    nock(BASE_URL).post(USER_LATEST).reply(200, { token: tokenObj() });
    nock(BASE_URL).post(USER_LATEST).reply(200, { token: tokenObj() });
    const client = mgmtClient();
    await client.connections.getToken({
      connection: 'github',
      identifier: 'u@x.com',
      tenantId: 't1',
    });
    await client.connections.getToken({
      connection: 'github',
      identifier: 'u@x.com',
      tenantId: 't2',
    });
    expect(nock.pendingMocks()).toHaveLength(0); // both interceptors consumed
  });
  // Cache scoping (descope/etc#17066): a cached Connection token must only be served
  // to the caller that fetched it, never to another user or agent client that shares
  // the client or the TokenStore.
  const agentOn = (store: MemoryTokenStore, clientId: string): AgentAuthClient => {
    nock(BASE_URL)
      .post(TOKEN_PATH)
      .reply(200, { access_token: `at-${clientId}`, expires_in: 3600 });
    return makeClient(new ClientCredentialsProvider({ clientId, clientSecret: 's' }), { store });
  };
  const mgmtOn = (projectId: string, store: MemoryTokenStore): AgentAuthClient =>
    new AgentAuthClient({
      projectId,
      baseUrl: BASE_URL,
      store,
      credential: new ManagementKeyProvider({
        managementKey: 'K123',
        allowManagementKey: true,
        logger: silentLogger,
      }),
    });

  it('does not serve one acting user the cached token of another', async () => {
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'token-for-A' }) });
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'token-for-B' }) });
    const client = mgmtClient();
    const get = (actAsUserToken: string) =>
      client.connections.getToken({ connection: 'github', identifier: 'u@x.com', actAsUserToken });
    expect((await get('user-A-jwt')).accessToken).toBe('token-for-A');
    expect((await get('user-B-jwt')).accessToken).toBe('token-for-B');
  });

  it('still caches for the same acting user', async () => {
    const scope = nock(BASE_URL).post(USER_LATEST).reply(200, { token: tokenObj() });
    const client = mgmtClient();
    const get = () =>
      client.connections.getToken({
        connection: 'github',
        identifier: 'u@x.com',
        actAsUserToken: 'user-A-jwt',
      });
    await get();
    await get();
    expect(scope.isDone()).toBe(true);
  });

  it('does not share cached tokens between agent clients on one store', async () => {
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'via-agent-1' }) });
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'via-agent-2' }) });
    const store = new MemoryTokenStore();
    await agentOn(store, 'cid1').connections.getToken({
      connection: 'github',
      identifier: 'u@x.com',
    });
    const tok = await agentOn(store, 'cid2').connections.getToken({
      connection: 'github',
      identifier: 'u@x.com',
    });
    expect(tok.accessToken).toBe('via-agent-2');
  });

  it('does not share cached tokens between projects on one store', async () => {
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'in-P1' }) });
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'in-P2' }) });
    const store = new MemoryTokenStore();
    await mgmtOn('P1', store).connections.getToken({ connection: 'github', identifier: 'u@x.com' });
    const tok = await mgmtOn('P2', store).connections.getToken({
      connection: 'github',
      identifier: 'u@x.com',
    });
    expect(tok.accessToken).toBe('in-P2');
  });

  it('does not share cached tenant tokens between agent clients on one store', async () => {
    nock(BASE_URL)
      .post(TENANT_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'tenant-1' }) });
    nock(BASE_URL)
      .post(TENANT_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'tenant-2' }) });
    const store = new MemoryTokenStore();
    await agentOn(store, 'cid1').connections.getTenantToken({
      connection: 'github',
      tenantId: 't1',
    });
    const tok = await agentOn(store, 'cid2').connections.getTenantToken({
      connection: 'github',
      tenantId: 't1',
    });
    expect(tok.accessToken).toBe('tenant-2');
  });

  it('does not share cached tokens between AccessTokenProvider clients on one store', async () => {
    // The documented per-user setup: one AccessTokenProvider per user, one store. No
    // stable identity, so the entry is keyed by a digest of the credential.
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'token-for-alice' }) });
    nock(BASE_URL)
      .post(USER_LATEST)
      .reply(200, { token: tokenObj({ accessToken: 'token-for-bob' }) });
    const store = new MemoryTokenStore();
    const alice = makeClient(new AccessTokenProvider({ accessToken: 'alice_jwt' }), { store });
    const bob = makeClient(new AccessTokenProvider({ accessToken: 'bob_jwt' }), { store });
    const get = (c: AgentAuthClient) =>
      c.connections.getToken({ connection: 'github', identifier: 'u@x.com' });
    expect((await get(alice)).accessToken).toBe('token-for-alice');
    expect((await get(bob)).accessToken).toBe('token-for-bob');
    expect((await get(alice)).accessToken).toBe('token-for-alice'); // served from cache
    expect(nock.pendingMocks()).toHaveLength(0);
  });

  it('does not share cached tokens between CIBA users on one store', async () => {
    // CIBA has a stable identity (login_hint), so the entry is keyed by it.
    const ciba = (loginHint: string, token: string, accessToken: string): AgentAuthClient => {
      nock(BASE_URL)
        .post(CIBA_PATH)
        .reply(200, { auth_req_id: `areq-${loginHint}`, interval: 0, expires_in: 60 });
      nock(BASE_URL).post(TOKEN_PATH).reply(200, { access_token: token, expires_in: 3600 });
      nock(BASE_URL)
        .post(USER_LATEST)
        .reply(200, { token: tokenObj({ accessToken }) });
      return makeClient(new CibaProvider({ clientId: 'cid', clientSecret: 's', loginHint }), {
        store,
      });
    };
    const store = new MemoryTokenStore();
    const alice = ciba('alice@x.com', 'alice_ciba_at', 'token-for-alice');
    const bob = ciba('bob@x.com', 'bob_ciba_at', 'token-for-bob');
    const get = (c: AgentAuthClient) =>
      c.connections.getToken({ connection: 'github', identifier: 'u@x.com' });
    expect((await get(alice)).accessToken).toBe('token-for-alice');
    expect((await get(bob)).accessToken).toBe('token-for-bob');
    expect((await get(alice)).accessToken).toBe('token-for-alice'); // served from cache
    expect(nock.pendingMocks()).toHaveLength(0);
  });
});

describe('ConnectionsClient.getTenantToken', () => {
  it('omitted scopes -> tenant /latest with tenantId, no userId', async () => {
    let sentBody: any;
    nock(BASE_URL)
      .post(TENANT_LATEST, (b) => {
        sentBody = b;
        return true;
      })
      .reply(200, { token: tokenObj() });
    const client = agentClient();
    const tok = await client.connections.getTenantToken({ connection: 'github', tenantId: 't1' });
    expect(tok.accessToken).toBe('gho_downstream_token');
    expect(sentBody.tenantId).toBe('t1');
    expect(sentBody.userId).toBeUndefined();
  });

  it('explicit scopes -> tenant scoped endpoint', async () => {
    let sentBody: any;
    nock(BASE_URL)
      .post(TENANT_SCOPED, (b) => {
        sentBody = b;
        return true;
      })
      .reply(200, { token: tokenObj({ scopes: ['read'] }) });
    const client = agentClient();
    await client.connections.getTenantToken({
      connection: 'github',
      tenantId: 't1',
      scopes: ['read'],
    });
    expect(sentBody.scopes).toEqual(['read']);
  });

  it('miss -> ConnectionAuthorizationRequired with no connect URL and no connect call', async () => {
    nock(BASE_URL).post(TENANT_LATEST).reply(404, { error: 'not found' });
    // Deliberately NOT registering a CONNECT interceptor: if the SDK tried to
    // build a connect URL, nock would throw on the unmatched request.
    const client = agentClient();
    await expect(
      client.connections.getTenantToken({ connection: 'github', tenantId: 't1' }),
    ).rejects.toMatchObject({ name: 'ConnectionAuthorizationRequired', connectUrl: undefined });
  });
});

describe('ConnectionsClient.waitForConnection', () => {
  it('polls until connected, then returns the token', async () => {
    nock(BASE_URL).post(USER_LATEST).reply(404, { error: 'no' });
    nock(BASE_URL).post(CONNECT_PATH).reply(200, { url: 'https://api.descope.com/connect' });
    nock(BASE_URL).post(USER_LATEST).reply(200, { token: tokenObj() });

    const client = agentClient();
    const tok = await client.connections.waitForConnection({
      connection: 'github',
      identifier: 'u@x.com',
      pollIntervalSeconds: 0,
      timeoutSeconds: 5,
    });

    expect(tok.accessToken).toBe('gho_downstream_token');
  });

  it('throws on timeout', async () => {
    nock(BASE_URL).post(USER_LATEST).reply(404, { error: 'no' });
    nock(BASE_URL).post(CONNECT_PATH).reply(200, { url: 'https://api.descope.com/connect' });
    const client = agentClient();
    await expect(
      client.connections.waitForConnection({
        connection: 'github',
        identifier: 'u@x.com',
        timeoutSeconds: 0,
      }),
    ).rejects.toBeInstanceOf(AgentAuthError);
  });
});

describe('ConnectionsClient.getConnectUrl', () => {
  it('returns the connect URL with scopes + redirectUrl, no userId in the body', async () => {
    let body: any;
    nock(BASE_URL)
      .post(CONNECT_PATH, (b) => {
        body = b;
        return true;
      })
      .reply(200, { url: 'https://api.descope.com/connect?app=github' });

    const client = agentClient();
    const url = await client.connections.getConnectUrl({
      connection: 'github',
      identifier: 'u@x.com',
      scopes: ['repo'],
      redirectUrl: 'https://app/cb',
    });

    expect(url).toBe('https://api.descope.com/connect?app=github');
    expect(body.options.scopes).toEqual(['repo']);
    expect(body.options.redirectUrl).toBe('https://app/cb');
    expect(body.userId).toBeUndefined(); // connect body carries no userId
  });

  it("throws ConnectUrlFailed with Descope's reason", async () => {
    nock(BASE_URL).post(CONNECT_PATH).reply(400, { errorDescription: 'redirect URL not allowed' });
    const client = agentClient();
    const err = await client.connections
      .getConnectUrl({ connection: 'github', identifier: 'u@x.com' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConnectUrlFailed);
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain('redirect URL not allowed');
  });

  it('throws ConnectUrlFailed when the response has no url', async () => {
    nock(BASE_URL).post(CONNECT_PATH).reply(200, {});
    const client = agentClient();
    await expect(
      client.connections.getConnectUrl({ connection: 'github', identifier: 'u@x.com' }),
    ).rejects.toBeInstanceOf(ConnectUrlFailed);
  });
});

describe('AgentAuthClient', () => {
  it("constructs in mode='execute' but disables raw token fetch (seam)", async () => {
    const client = new AgentAuthClient({
      projectId: PROJECT_ID,
      baseUrl: BASE_URL,
      mode: 'execute',
      credential: new ManagementKeyProvider({
        managementKey: 'K',
        allowManagementKey: true,
        logger: silentLogger,
      }),
    });
    expect(client.mode).toBe('execute');
    await expect(
      client.connections.getToken({ connection: 'github', identifier: 'user@example.com' }),
    ).rejects.toBeInstanceOf(AgentAuthError);
  });
});
