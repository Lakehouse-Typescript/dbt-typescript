import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StateTokenProvider } from "../dist/project/state-auth.js";

function jwt(claims) {
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

function config(stateHome, overrides = {}) {
  return {
    address: "api.state.dbt.com:443",
    secure: true,
    timeoutMs: 30_000,
    clientId: "state-client",
    tokenUrl: "https://state.test/token",
    authUrl: "https://state.test",
    deferTo: "prod",
    compareUnrenderedCode: false,
    stateHome,
    ...overrides,
  };
}

function responseToken(scope = "runcache:scope:org:42:read", extra = {}) {
  return {
    id_token: jwt({ scope }),
    expires_in: 3600,
    ...extra,
  };
}

async function withFetch(handler, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    await run();
  } finally {
    globalThis.fetch = previous;
  }
}

test("handles interactive login callbacks and persists successful credentials", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-browser-"));
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const nativeFetch = globalThis.fetch;
  let scenario;
  let callback;
  let authorizationUrl;
  let callbackServer;
  let launch;
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  t.mock.method(os, "homedir", () => root);
  const createServer = http.createServer;
  t.mock.method(http, "createServer", (...args) => {
    callbackServer = createServer(...args);
    const listen = callbackServer.listen;
    callbackServer.listen = function (_port, host, ready) {
      return listen.call(this, 0, host, ready);
    };
    return callbackServer;
  });
  t.mock.method(childProcess, "spawn", (command, args) => {
    launch = { command, args };
    Object.defineProperty(process, "platform", platformDescriptor);
    authorizationUrl = new URL(args.at(-1));
    const target = new URL(authorizationUrl.searchParams.get("redirect_uri"));
    target.port = String(callbackServer.address().port);
    if (scenario === "error") {
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "<denied>");
    } else {
      target.searchParams.set("state", scenario === "success" ? authorizationUrl.searchParams.get("state") : "wrong");
      target.searchParams.set("code", "authorization-code");
    }
    callback = nativeFetch(target);
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  });
  syncBuiltinESMExports();
  try {
    for (const [caseName, platform, command] of [
      ["success", "darwin", "open"],
      ["success", "win32", "rundll32.exe"],
      ["success", "linux", "xdg-open"],
      ["invalid", "linux", "xdg-open"],
      ["error", "linux", "xdg-open"],
    ]) {
      scenario = caseName;
      Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
      await withFetch(
        async (_url, init) => {
          const fields = new URLSearchParams(init.body);
          assert.equal(fields.get("grant_type"), "authorization_code");
          assert.equal(fields.get("code"), "authorization-code");
          assert.ok(fields.get("code_verifier"));
          assert.equal(createHash("sha256").update(fields.get("code_verifier")).digest("base64url"), authorizationUrl.searchParams.get("code_challenge"));
          return Response.json(responseToken());
        },
        async () => {
          const provider = new StateTokenProvider(config(path.join(root, `${scenario}-${platform}`)), {});
          if (scenario === "success") assert.equal((await provider.authorization()).organizationId, "42");
          else await assert.rejects(provider.authorization(), { code: "STATE_SERVICE_AUTH_FAILED" });
        },
      );
      const response = await callback;
      const body = await response.text();
      assert.equal(response.status, scenario === "success" ? 200 : 400);
      assert.match(body, scenario === "success" ? /Success/ : scenario === "error" ? /&lt;denied&gt;/ : /Invalid/);
      assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
      assert.equal(launch.command, command);
      assert.deepEqual(launch.args, platform === "win32" ? ["url.dll,FileProtocolHandler", authorizationUrl.toString()] : [authorizationUrl.toString()]);
    }
    const stored = JSON.parse(await readFile(path.join(root, "success-linux", "state_auth.json"), "utf8"));
    assert.equal(stored.token_type, "Bearer");
    assert.equal((await stat(path.join(root, "success-linux", "state_auth.json"))).mode & 0o777, 0o600);
  } finally {
    Object.defineProperty(process, "platform", platformDescriptor);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    else delete process.stdout.isTTY;
    await rm(root, { recursive: true, force: true });
  }
});

test("reports callback startup failures and closes the listener after login times out", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-timeout-"));
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const nativeTimeout = globalThis.setTimeout;
  let failListen = true;
  let closed = 0;
  const warnings = [];
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  t.mock.method(os, "homedir", () => root);
  t.mock.method(http, "createServer", () => {
    const server = new EventEmitter();
    server.listen = (_port, _host, ready) => {
      if (failListen) queueMicrotask(() => server.emit("error", new Error("port unavailable")));
      else queueMicrotask(ready);
    };
    server.close = () => closed++;
    return server;
  });
  t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit("error", new Error("browser unavailable")));
    return child;
  });
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => nativeTimeout(callback, delay === 300_000 ? 1 : delay, ...args));
  syncBuiltinESMExports();
  try {
    await assert.rejects(new StateTokenProvider(config(root), {}).authorization(), { code: "STATE_SERVICE_AUTH_FAILED" });
    failListen = false;
    await assert.rejects(new StateTokenProvider(config(root), {}).authorization(), { code: "STATE_AUTH_TIMEOUT" });
    assert.equal(closed, 1);
    assert.match(warnings[0][0], /Open this URL/);
    assert.match(warnings[1][0], /^https:\/\/state\.test/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    else delete process.stdout.isTTY;
    await rm(root, { recursive: true, force: true });
  }
});

test("exchanges client credentials once for concurrent authorization calls", async () => {
  const stateHome = await mkdtemp(path.join(os.tmpdir(), "dbt-state-auth-"));
  let calls = 0;
  try {
    await withFetch(
      async (url, init) => {
        calls += 1;
        assert.equal(String(url), "https://state.test/token");
        assert.equal(init.method, "POST");
        assert.match(init.headers.authorization, /^Basic /);
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("grant_type"), "client_credentials");
        assert.equal(fields.get("scope"), "runcache:scope:orgs");
        return new Response(JSON.stringify(responseToken()), { status: 200 });
      },
      async () => {
        const provider = new StateTokenProvider(config(stateHome, { clientSecret: "secret", orgId: "42" }));
        const results = await Promise.all(Array.from({ length: 5 }, () => provider.authorization()));
        assert.deepEqual(
          results,
          Array.from({ length: 5 }, () => ({ idToken: jwt({ scope: "runcache:scope:org:42:read" }), organizationId: "42" })),
        );
      },
    );
    assert.equal(calls, 1);
  } finally {
    await rm(stateHome, { recursive: true, force: true });
  }
});

test("exchanges a dbt Platform credential and rejects an account mismatch", async () => {
  const stateHome = await mkdtemp(path.join(os.tmpdir(), "dbt-state-auth-"));
  const environment = {
    DBT_CLOUD_ACCOUNT_HOST: "https://acme.getdbt.com/",
    DBT_CLOUD_TOKEN: "dbtu_personal-token",
    DBT_CLOUD_ACCOUNT_ID: "12",
  };
  try {
    await withFetch(
      async (_url, init) => {
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange");
        assert.equal(fields.get("subject_token"), "dbtu_personal-token");
        assert.equal(fields.get("dbt_hostname"), "https://acme.getdbt.com/");
        return new Response(JSON.stringify(responseToken("runcache:scope:org:42:read")), { status: 200 });
      },
      async () => {
        const provider = new StateTokenProvider(config(stateHome, { orgId: "42", platformAccountId: "12" }), environment);
        assert.equal((await provider.authorization()).organizationId, "42");
      },
    );

    const mismatch = new StateTokenProvider(config(stateHome, { platformAccountId: "13" }), environment);
    await assert.rejects(mismatch.authorization(), (error) => error.code === "STATE_PLATFORM_ACCOUNT_UNAVAILABLE");
  } finally {
    await rm(stateHome, { recursive: true, force: true });
  }
});

test("reports a configured account without available credentials", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-missing-account-"));
  t.mock.method(os, "homedir", () => root);
  try {
    const provider = new StateTokenProvider(config(path.join(root, "state"), { platformAccountId: "12" }), {});
    await assert.rejects(provider.authorization(), {
      code: "STATE_PLATFORM_ACCOUNT_UNAVAILABLE",
      message: /configured account 12/,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses fresh disk tokens and resolves explicit, wildcard, and ambiguous scopes", async () => {
  const stateHome = await mkdtemp(path.join(os.tmpdir(), "dbt-state-auth-"));
  const tokenPath = path.join(stateHome, "state_auth.json");
  try {
    await writeFile(
      tokenPath,
      JSON.stringify({
        id_token: jwt({ scope: "runcache:scope:org:7:read runcache:scope:org:8:read" }),
        scope: "runcache:scope:org:7:read runcache:scope:org:8:read",
      }),
    );
    const choose = new StateTokenProvider(config(stateHome, { orgId: "8" }));
    assert.equal((await choose.authorization()).organizationId, "8");
    await assert.rejects(new StateTokenProvider(config(stateHome)).authorization(), /multiple or wildcard organization scopes/);

    const wildcard = "runcache:scope:org:*:read";
    await writeFile(tokenPath, JSON.stringify({ id_token: jwt({ scope: wildcard }), scope: wildcard }));
    assert.equal((await new StateTokenProvider(config(stateHome, { orgId: "19" })).authorization()).organizationId, "19");
  } finally {
    await rm(stateHome, { recursive: true, force: true });
  }
});

test("reports disabled organizations, missing scope, and malformed scope entries", async () => {
  const stateHome = await mkdtemp(path.join(os.tmpdir(), "dbt-state-auth-"));
  const tokenPath = path.join(stateHome, "state_auth.json");
  try {
    for (const scope of ["runcache:scope:app:42:read", "unrelated:scope"]) {
      await writeFile(tokenPath, JSON.stringify({ id_token: jwt({ scope }), scope }));
      const provider = new StateTokenProvider(config(stateHome));
      if (scope.startsWith("runcache:scope:app:")) {
        await assert.rejects(provider.authorization(), (error) => error.code === "STATE_ORGANIZATION_DISABLED");
      } else {
        await assert.rejects(provider.authorization(), /Cannot determine the account ID/);
      }
    }
    await writeFile(tokenPath, JSON.stringify({ id_token: jwt({ scope: "runcache:scope:org::read" }), scope: "runcache:scope:org::read" }));
    await assert.rejects(new StateTokenProvider(config(stateHome)).authorization(), /Invalid OAuth scope/);
  } finally {
    await rm(stateHome, { recursive: true, force: true });
  }
});

test("refreshes an expired cached token and persists the replacement", async () => {
  const stateHome = await mkdtemp(path.join(os.tmpdir(), "dbt-state-auth-"));
  const tokenPath = path.join(stateHome, "state_auth.json");
  try {
    await writeFile(
      tokenPath,
      JSON.stringify({
        id_token: jwt({ scope: "runcache:scope:org:42:read" }),
        scope: "runcache:scope:org:42:read",
        expires_at: Math.floor(Date.now() / 1000) - 60,
        refresh_token: "refresh-me",
        platform_account_id: "12",
      }),
    );
    await withFetch(
      async (_url, init) => {
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("grant_type"), "refresh_token");
        assert.equal(fields.get("refresh_token"), "refresh-me");
        assert.equal(fields.get("client_id"), "state-client");
        return new Response(JSON.stringify(responseToken("runcache:scope:org:42:read", { refresh_token: "refresh-next" })), { status: 200 });
      },
      async () => {
        const provider = new StateTokenProvider(config(stateHome, { orgId: "42", platformAccountId: "12" }));
        assert.equal((await provider.authorization()).organizationId, "42");
      },
    );
    const saved = JSON.parse(await readFile(tokenPath, "utf8"));
    assert.equal(saved.refresh_token, "refresh-next");
    assert.equal(saved.platform_account_id, "12");
    assert.equal(saved.token_type, "Bearer");
  } finally {
    await rm(stateHome, { recursive: true, force: true });
  }
});

test("drops malformed or expired cache entries before reporting non-interactive login failure", async () => {
  const stateHome = await mkdtemp(path.join(os.tmpdir(), "dbt-state-auth-"));
  const tokenPath = path.join(stateHome, "state_auth.json");
  try {
    await writeFile(tokenPath, "not json");
    await assert.rejects(new StateTokenProvider(config(stateHome)).authorization(), (error) => error.code === "STATE_AUTH_INTERACTIVE_REQUIRED");
    await assert.rejects(readFile(tokenPath, "utf8"), (error) => error.code === "ENOENT");

    for (const invalid of [null, [], {}, { id_token: 42, scope: "read" }, { id_token: "token", scope: null }]) {
      await writeFile(tokenPath, JSON.stringify(invalid));
      await assert.rejects(new StateTokenProvider(config(stateHome)).authorization(), { code: "STATE_AUTH_INTERACTIVE_REQUIRED" });
      await assert.rejects(readFile(tokenPath, "utf8"), { code: "ENOENT" });
    }

    await writeFile(
      tokenPath,
      JSON.stringify({
        id_token: jwt({ scope: "runcache:scope:org:42:read" }),
        scope: "runcache:scope:org:42:read",
        expires_at: Math.floor(Date.now() / 1000) - 60,
      }),
    );
    await assert.rejects(new StateTokenProvider(config(stateHome)).authorization(), (error) => error.code === "STATE_AUTH_INTERACTIVE_REQUIRED");
  } finally {
    await rm(stateHome, { recursive: true, force: true });
  }
});

test("uses and refreshes local Platform sessions before falling back to Cloud configuration", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-platform-session-"));
  t.mock.method(os, "homedir", () => root);
  const dbtDir = path.join(root, ".dbt");
  const sessionsPath = path.join(dbtDir, "oauth_sessions.json");
  const session = {
    client_id: "custom-client",
    account_id: "12",
    account_host: "acme.getdbt.com",
    access_token: "session-token",
    refresh_token: "refresh-token",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  };
  const environment = { DBT_OAUTH_CLIENT_ID: "custom-client" };
  try {
    await mkdir(dbtDir);
    await writeFile(sessionsPath, JSON.stringify({ sessions: [null, { ...session, client_id: "other" }, session] }));
    await withFetch(
      async (_url, init) => {
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("subject_token"), "session-token");
        return Response.json(responseToken());
      },
      async () => {
        assert.equal((await new StateTokenProvider(config(root, { platformAccountId: "12" }), environment).authorization()).organizationId, "42");
      },
    );
    await writeFile(sessionsPath, JSON.stringify({ sessions: [{ ...session, expires_at: 1 }] }));
    await withFetch(
      async (url, init) => {
        const fields = new URLSearchParams(init.body);
        if (String(url).endsWith("/oauth/token")) {
          assert.equal(fields.get("refresh_token"), "refresh-token");
          return Response.json({ access_token: jwt({ account_id: "12" }), refresh_token: "next", expires_in: 3600 });
        }
        assert.equal(fields.get("subject_token"), jwt({ account_id: "12" }));
        return Response.json(responseToken());
      },
      async () => {
        await new StateTokenProvider(config(root, { platformAccountId: "12" }), environment).authorization();
      },
    );
    const saved = JSON.parse(await readFile(sessionsPath, "utf8"));
    assert.equal(saved.sessions[0].refresh_token, "next");
    assert.equal((await stat(sessionsPath)).mode & 0o777, 0o600);

    await writeFile(sessionsPath, "invalid json");
    await writeFile(
      path.join(dbtDir, "dbt_cloud.yml"),
      [
        "context: {active-project: '7', active-host: acme.getdbt.com}",
        "projects:",
        "  - {project-id: '7', account-id: '12', account-host: acme.getdbt.com, token-value: cloud-token}",
      ].join("\n"),
    );
    await withFetch(
      async (_url, init) => {
        assert.equal(new URLSearchParams(init.body).get("subject_token"), "cloud-token");
        return Response.json(responseToken());
      },
      async () => {
        await new StateTokenProvider(config(root, { platformAccountId: "12" }), environment).authorization();
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selects Cloud credentials by project and host when local sessions are absent", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-cloud-credentials-"));
  t.mock.method(os, "homedir", () => root);
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
  const entry = { "project-id": 7, "account-id": 12, "account-host": "acme.getdbt.com", "token-value": "cloud-token" };
  const other = { ...entry, "account-host": "other.getdbt.com", "token-value": "other-token" };
  const cases = [
    { cloud: { context: { "active-project": "7" }, projects: [null, 1, entry] }, expected: entry },
    {
      cloud: { context: { "active-project": "wrong", "active-host": "wrong" }, projects: [other, entry] },
      settings: { platformProjectId: "other", platformAccountHost: "other.getdbt.com" },
      environment: { DBT_CLOUD_PROJECT_ID: "7", DBT_CLOUD_ACCOUNT_HOST: "acme.getdbt.com" },
      expected: entry,
    },
    {
      cloud: { context: { "active-project": "wrong" }, projects: [other, entry] },
      settings: { platformProjectId: "7", platformAccountHost: "other.getdbt.com" },
      expected: other,
    },
    { cloud: { context: { "active-project": "7" }, projects: [entry, other] } },
    { cloud: { context: { "active-project": "7", "active-host": "missing" }, projects: [entry] } },
    { cloud: { context: { "active-project": "7" }, projects: [{ ...entry, "token-value": "" }] } },
    { cloud: { context: { "active-project": "7" }, projects: null } },
  ];
  try {
    await mkdir(path.join(root, ".dbt"));
    for (const [index, scenario] of cases.entries()) {
      await writeFile(path.join(root, ".dbt", "dbt_cloud.yml"), JSON.stringify(scenario.cloud));
      let exchange;
      await withFetch(
        async (_url, init) => {
          exchange = new URLSearchParams(init.body);
          return Response.json(responseToken());
        },
        async () => {
          const provider = new StateTokenProvider(config(path.join(root, `state-${index}`), scenario.settings), scenario.environment ?? {});
          if (scenario.expected) {
            assert.equal((await provider.authorization()).organizationId, "42");
            assert.equal(exchange.get("subject_token"), scenario.expected["token-value"]);
            assert.equal(exchange.get("dbt_hostname"), scenario.expected["account-host"]);
          } else {
            await assert.rejects(provider.authorization(), { code: "STATE_AUTH_INTERACTIVE_REQUIRED" });
            assert.equal(exchange, undefined);
          }
        },
      );
    }
  } finally {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else delete process.stdout.isTTY;
    await rm(root, { recursive: true, force: true });
  }
});

test("reports token endpoint failures and malformed responses", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-token-errors-"));
  try {
    for (const [response, message] of [
      [() => new Response("denied", { status: 401 }), /HTTP 401/],
      [() => new Response("not json"), /invalid JSON/],
      [() => Response.json([]), /invalid response/],
      [() => Response.json({}), /does not contain an ID token/],
      [() => Response.json({ id_token: "invalid" }), /invalid OAuth JWT/],
      [() => Response.json({ id_token: jwt({}) }), /missing scope/],
    ]) {
      await withFetch(
        async () => response(),
        async () => {
          await assert.rejects(new StateTokenProvider(config(root, { clientSecret: "test" }), {}).authorization(), message);
        },
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skips unusable Platform refreshes and preserves session fields when the provider omits them", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-refresh-sessions-"));
  t.mock.method(os, "homedir", () => root);
  const dbtDir = path.join(root, ".dbt");
  const sessionsPath = path.join(dbtDir, "oauth_sessions.json");
  const session = {
    client_id: "custom-client",
    account_id: 12,
    account_host: "acme.getdbt.com",
    access_token: "old",
    refresh_token: "refresh",
    id_token: "previous-id",
    scopes: ["read"],
    expires_at: 1,
  };
  try {
    await mkdir(dbtDir);
    await writeFile(sessionsPath, JSON.stringify({ sessions: [{ ...session, refresh_token: "" }, session, session, session, session] }));
    let refreshes = 0;
    await withFetch(
      async (url, init) => {
        const fields = new URLSearchParams(init.body);
        if (String(url).endsWith("/oauth/token")) {
          refreshes += 1;
          if (refreshes === 1) return Response.json({ error: "invalid_grant" }, { status: 400 });
          if (refreshes === 2) return Response.json({});
          if (refreshes === 3) return Response.json({ access_token: jwt({ account_id: "99" }) });
          return Response.json({ access_token: jwt({ accountId: 12 }) });
        }
        assert.equal(fields.get("subject_token"), jwt({ accountId: 12 }));
        return Response.json(responseToken());
      },
      async () => {
        const provider = new StateTokenProvider(config(root, { platformAccountId: "12" }), { DBT_OAUTH_CLIENT_ID: "custom-client" });
        assert.equal((await provider.authorization()).organizationId, "42");
      },
    );
    assert.equal(refreshes, 4);
    const saved = JSON.parse(await readFile(sessionsPath, "utf8"));
    assert.equal(saved.sessions[4].refresh_token, "refresh");
    assert.equal(saved.sessions[4].id_token, "previous-id");
    assert.deepEqual(saved.sessions[4].scopes, ["read"]);
    assert.ok(saved.sessions[4].expires_at > Date.now() / 1000 + 3500);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retries transient token failures and reports permanent failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-token-retry-"));
  try {
    let attempts = 0;
    await withFetch(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("connection reset");
        if (attempts === 2) return new Response("busy", { status: 429 });
        return Response.json(responseToken());
      },
      async () => {
        assert.equal((await new StateTokenProvider(config(root, { clientSecret: "secret" }), {}).authorization()).organizationId, "42");
      },
    );
    assert.equal(attempts, 3);
    attempts = 0;
    await withFetch(
      async () => {
        attempts += 1;
        return new Response("unavailable", { status: 503 });
      },
      async () => {
        await assert.rejects(new StateTokenProvider(config(root, { clientSecret: "secret" }), {}).authorization(), /HTTP 503/);
      },
    );
    assert.equal(attempts, 3);
    attempts = 0;
    await withFetch(
      async () => {
        attempts += 1;
        throw new Error("offline");
      },
      async () => {
        await assert.rejects(new StateTokenProvider(config(root, { clientSecret: "secret" }), {}).authorization(), /OAuth request .* failed/);
      },
    );
    assert.equal(attempts, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replaces credentials when the configured platform account changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-account-"));
  const tokenPath = path.join(root, "state_auth.json");
  try {
    await writeFile(tokenPath, JSON.stringify({ id_token: "old", scope: "runcache:scope:org:42:read", platform_account_id: "12" }));
    await withFetch(
      async (_url, init) => {
        assert.equal(new URLSearchParams(init.body).get("subject_token"), "new-token");
        return Response.json(responseToken());
      },
      async () => {
        const provider = new StateTokenProvider(config(root, { platformAccountId: "13" }), {
          DBT_CLOUD_ACCOUNT_ID: "13",
          DBT_CLOUD_ACCOUNT_HOST: "example.com",
          DBT_CLOUD_TOKEN: "new-token",
        });
        assert.equal((await provider.authorization()).organizationId, "42");
      },
    );
    await assert.rejects(readFile(tokenPath), { code: "ENOENT" });
    await assert.rejects(
      new StateTokenProvider(config(root), {
        DBT_CLOUD_ACCOUNT_ID: "invalid",
        DBT_CLOUD_ACCOUNT_HOST: "example.com",
        DBT_CLOUD_TOKEN: "token",
      }).authorization(),
      /not a valid integer/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshes cached credentials for a different or invalid organization scope", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-scope-"));
  const tokenPath = path.join(root, "state_auth.json");
  try {
    for (const scope of ["runcache:scope:org:42:read", "invalid-scope"]) {
      await writeFile(tokenPath, JSON.stringify({ id_token: jwt({ scope }), scope, expires_at: Date.now() / 1000 + 3600, refresh_token: "old-refresh" }));
      await withFetch(
        async (_url, init) => {
          const fields = new URLSearchParams(init.body);
          assert.equal(fields.get("grant_type"), "refresh_token");
          assert.equal(fields.get("refresh_token"), "old-refresh");
          return Response.json(responseToken("runcache:scope:org:43:read", { refresh_token: "next" }));
        },
        async () => {
          assert.equal((await new StateTokenProvider(config(root, { orgId: "43" }), {}).authorization()).organizationId, "43");
        },
      );
      assert.equal(JSON.parse(await readFile(tokenPath, "utf8")).refresh_token, "next");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retains a fresh token after failed refresh and clears an expired one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-refresh-"));
  const tokenPath = path.join(root, "state_auth.json");
  try {
    const token = jwt({ scope: "runcache:scope:org:42:read" });
    await writeFile(
      tokenPath,
      JSON.stringify({
        id_token: token,
        scope: "runcache:scope:org:42:read",
        expires_at: Date.now() / 1000 + 600,
        refresh_token: "old-refresh",
      }),
    );
    await withFetch(
      async () => new Response("invalid grant", { status: 400 }),
      async () => {
        await assert.rejects(new StateTokenProvider(config(root, { orgId: "43" }), {}).authorization(), /does not grant access to configured organization/);
      },
    );
    await writeFile(
      tokenPath,
      JSON.stringify({
        id_token: token,
        scope: "runcache:scope:org:42:read",
        expires_at: 1,
        refresh_token: "old-refresh",
      }),
    );
    await withFetch(
      async () => new Response("invalid grant", { status: 400 }),
      async () => {
        await assert.rejects(new StateTokenProvider(config(root), {}).authorization(), { code: "STATE_AUTH_INTERACTIVE_REQUIRED" });
      },
    );
    await assert.rejects(readFile(tokenPath), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports malformed JWT claims and configured disabled organizations", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-claims-"));
  try {
    for (const token of ["header.bm90LWpzb24.signature", jwt([]), jwt(null)]) {
      await withFetch(
        async () => Response.json({ id_token: token }),
        async () => {
          await assert.rejects(new StateTokenProvider(config(root, { clientSecret: "test" }), {}).authorization(), /invalid OAuth JWT/);
        },
      );
    }
    await writeFile(path.join(root, "state_auth.json"), JSON.stringify({ id_token: jwt({}), scope: "runcache:scope:app:42:read" }));
    await assert.rejects(new StateTokenProvider(config(root, { orgId: "42" }), {}).authorization(), { code: "STATE_ORGANIZATION_DISABLED" });
    await assert.rejects(new StateTokenProvider(config(root, { orgId: "99" }), {}).authorization(), /does not grant access/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports unreadable State and Cloud credential files", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-files-"));
  t.mock.method(os, "homedir", () => root);
  try {
    const stateDirectory = path.join(root, "state");
    await mkdir(path.join(stateDirectory, "state_auth.json"), { recursive: true });
    await assert.rejects(new StateTokenProvider(config(stateDirectory), {}).authorization(), /Could not read dbt State credentials/);

    await mkdir(path.join(root, ".dbt", "oauth_sessions.json"), { recursive: true });
    const cloudConfig = () => new StateTokenProvider(config(path.join(root, "empty")), {}).authorization();
    await assert.rejects(cloudConfig(), /Could not read dbt Platform sessions/);
    await rm(path.join(root, ".dbt", "oauth_sessions.json"), { recursive: true });
    await mkdir(path.join(root, ".dbt", "dbt_cloud.yml"), { recursive: true });
    await assert.rejects(cloudConfig(), /Could not read dbt Cloud configuration/);
    await rm(path.join(root, ".dbt", "dbt_cloud.yml"), { recursive: true });
    await writeFile(path.join(root, ".dbt", "dbt_cloud.yml"), "context: [");
    await assert.rejects(cloudConfig(), /Could not parse dbt Cloud configuration/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses valid State credentials when the cache cannot be saved", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-cache-write-"));
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  try {
    for (const refresh of [false, true]) {
      const home = path.join(root, String(refresh));
      const tokenPath = path.join(home, "state_auth.json");
      await mkdir(home);
      if (refresh) {
        const scope = "runcache:scope:org:42:read";
        await writeFile(tokenPath, JSON.stringify({ id_token: jwt({ scope }), scope, expires_at: 1, refresh_token: "old" }));
      }
      await withFetch(
        async (_url, init) => {
          const grant = new URLSearchParams(init.body).get("grant_type");
          assert.equal(grant, refresh ? "refresh_token" : "client_credentials");
          if (refresh) await rm(tokenPath);
          await mkdir(tokenPath);
          return Response.json(responseToken());
        },
        async () => {
          const provider = new StateTokenProvider(config(home, { clientSecret: "secret", orgId: "42" }), {});
          assert.equal((await provider.authorization()).organizationId, "42");
        },
      );
    }
    assert.equal(warnings.length, 2);
    assert.ok(warnings.every((message) => message.includes("Could not save dbt State credentials")));
  } finally {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else delete process.stdout.isTTY;
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps authentication available when obsolete credentials cannot be removed", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-cache-remove-"));
  const tokenPath = path.join(root, "state_auth.json");
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
  const unlink = fsPromises.unlink;
  let attempts = 0;
  t.mock.method(fsPromises, "unlink", async (file) => {
    if (file !== tokenPath) return unlink(file);
    attempts++;
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    const scope = "runcache:scope:org:42:read";
    const stored = { id_token: jwt({ scope }), scope, expires_at: 1, refresh_token: "expired" };
    for (const [contents, overrides] of [
      ["invalid json", {}],
      [JSON.stringify({ ...stored, expires_at: Date.now() / 1000 + 3600, platform_account_id: "12" }), { platformAccountId: "13" }],
      [JSON.stringify(stored), {}],
    ]) {
      await writeFile(tokenPath, contents);
      const grants = [];
      await withFetch(
        async (_url, init) => {
          const grant = new URLSearchParams(init.body).get("grant_type");
          grants.push(grant);
          return grant === "refresh_token" ? new Response("invalid grant", { status: 400 }) : Response.json(responseToken());
        },
        async () => {
          const authorization = await new StateTokenProvider(config(root, { ...overrides, clientSecret: "test" }), {}).authorization();
          assert.equal(authorization.organizationId, "42");
        },
      );
      assert.deepEqual(grants, contents === JSON.stringify(stored) ? ["refresh_token", "client_credentials"] : ["client_credentials"]);
      assert.equal(await readFile(tokenPath, "utf8"), contents);
    }
    assert.equal(attempts, 3);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else delete process.stdout.isTTY;
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshes absolute-expiry tokens and retains tokens without an expiry", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-expiry-"));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let requests = 0;
  try {
    await withFetch(
      async () => {
        requests++;
        const scope = `runcache:scope:org:${requests}:read`;
        return Response.json(requests === 1 ? { id_token: jwt({ scope }), expires_at: now / 1000 + 600 } : { id_token: jwt({ scope }) });
      },
      async () => {
        const provider = new StateTokenProvider(config(root, { clientSecret: "secret" }), {});
        assert.equal((await provider.authorization()).organizationId, "1");
        now += 301_000;
        assert.equal((await provider.authorization()).organizationId, "2");
        now += 86_400_000;
        assert.equal((await provider.authorization()).organizationId, "2");
        assert.equal(requests, 2);
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
