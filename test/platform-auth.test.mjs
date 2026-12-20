import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDbtLoginCommand, showPlatformLoginStatus } from "../dist/project/platform-auth.js";

const DEFAULT_CLIENT_ID = "854ad54c885f03bbe6ca7eb1e75593fb";

function jwt(claims) {
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

function accessToken({ accountId = "42", userId = "7", host = "acme.getdbt.com" } = {}) {
  return jwt({
    sub: userId,
    "https://dbt.com/account_id": accountId,
    iss: `https://${host}/oauth/authorize`,
  });
}

async function withIsolation(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "dbt-platform-auth-home-"));
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dbt-platform-auth-cwd-"));
  const originalHome = process.env.HOME;
  const originalCwd = process.cwd();
  process.env.HOME = home;
  process.chdir(cwd);
  try {
    await run({ home, cwd });
  } finally {
    process.chdir(originalCwd);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await Promise.all([rm(home, { recursive: true, force: true }), rm(cwd, { recursive: true, force: true })]);
  }
}

async function withLogs(run) {
  const previous = console.log;
  const lines = [];
  console.log = (...values) => lines.push(values.join(" "));
  try {
    return { result: await run(), lines };
  } finally {
    console.log = previous;
  }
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

test("reports environment service tokens and personal access tokens", async () => {
  const { result: serviceResult, lines: serviceLines } = await withLogs(() =>
    showPlatformLoginStatus({
      DBT_CLOUD_ACCOUNT_HOST: "acme.getdbt.com",
      DBT_CLOUD_TOKEN: "service-token",
      DBT_CLOUD_ACCOUNT_ID: "42",
    }),
  );
  assert.equal(serviceResult, 0);
  assert.ok(serviceLines.some((line) => line.includes("authenticated (via environment variables)")));
  assert.ok(serviceLines.some((line) => line.includes("service token")));
  assert.ok(serviceLines.some((line) => line.includes("account ID:    42")));

  const { result: patResult, lines: patLines } = await withLogs(() =>
    showPlatformLoginStatus({
      DBT_CLOUD_ACCOUNT_HOST: "https://acme.getdbt.com/",
      DBT_CLOUD_TOKEN: "dbtu_personal-token",
      DBT_CLOUD_ACCOUNT_ID: "0042",
    }),
  );
  assert.equal(patResult, 0);
  assert.ok(patLines.some((line) => line.includes("personal access token")));
});

test("reports unauthenticated status and invalid credential sources", async () => {
  await withIsolation(async () => {
    const { result, lines } = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(result, 1);
    assert.ok(lines.some((line) => line === "Status: unauthenticated"));
    assert.ok(lines.some((line) => line.includes("oauth_sessions.json")));
  });

  await withIsolation(async () => {
    const { result, lines } = await withLogs(() =>
      showPlatformLoginStatus({
        DBT_CLOUD_ACCOUNT_HOST: "acme.getdbt.com",
        DBT_CLOUD_TOKEN: "token",
        DBT_CLOUD_ACCOUNT_ID: "not-a-number",
      }),
    );
    assert.equal(result, 1);
    assert.ok(lines.some((line) => line.includes("not a valid integer")));
  });
});

test("reports unreadable and malformed session caches", async () => {
  await withIsolation(async ({ home }) => {
    const directory = path.join(home, ".dbt");
    const cachePath = path.join(directory, "oauth_sessions.json");
    await mkdir(cachePath, { recursive: true });
    const unreadable = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(unreadable.result, 1);
    assert.ok(unreadable.lines.some((line) => line.includes("Could not read dbt Platform sessions")));
    await rm(cachePath, { recursive: true });
    await writeFile(cachePath, JSON.stringify({ sessions: {} }));
    const malformed = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(malformed.result, 1);
    assert.ok(malformed.lines.some((line) => line.includes("sessions at") && line.includes("invalid")));
  });
});

test("reports unreadable Cloud configuration and accepts an environment credential", async () => {
  await withIsolation(async ({ cwd }) => {
    await mkdir(path.join(cwd, "dbt_cloud.yml"));
    const unreadable = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(unreadable.result, 1);
    assert.ok(unreadable.lines.some((line) => line.includes("Could not read dbt Cloud configuration")));

    const environment = await withLogs(() =>
      showPlatformLoginStatus({ DBT_CLOUD_ACCOUNT_HOST: "acme.getdbt.com", DBT_CLOUD_ACCOUNT_ID: "42", DBT_CLOUD_TOKEN: "token" }),
    );
    assert.equal(environment.result, 0);
    assert.ok(environment.lines.some((line) => line.includes("authenticated (via environment variables)")));
  });
});

test("reads an unexpired OAuth session and formats its expiry", async () => {
  await withIsolation(async ({ home }) => {
    const directory = path.join(home, ".dbt");
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "oauth_sessions.json"),
      JSON.stringify({
        version: 3,
        sessions: [
          {
            client_id: DEFAULT_CLIENT_ID,
            access_token: accessToken(),
            account_host: "acme.getdbt.com",
            account_id: 42,
            user_id: 7,
            expires_at: Math.floor(Date.now() / 1000) + 7200,
          },
          { client_id: "another-client", access_token: "ignored" },
        ],
      }),
    );
    const { result, lines } = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(result, 0);
    assert.ok(lines.some((line) => line.includes("authenticated (via OAuth)")));
    assert.ok(lines.some((line) => line.includes("account host:  acme.getdbt.com")));
    assert.ok(lines.some((line) => line.includes("user ID:       7")));
    assert.match(
      lines.find((line) => line.includes("expires:")),
      /in 1h 59m|in 2h 0m/,
    );
  });
});

test("refreshes expired OAuth sessions and saves the rotated credentials", async () => {
  await withIsolation(async ({ home }) => {
    const directory = path.join(home, ".dbt");
    const cachePath = path.join(directory, "oauth_sessions.json");
    await mkdir(directory, { recursive: true });
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 4,
        sessions: [
          {
            client_id: DEFAULT_CLIENT_ID,
            access_token: accessToken(),
            refresh_token: "refresh-current",
            account_host: "https://acme.getdbt.com/",
            account_id: "42",
            user_id: "7",
            expires_at: Math.floor(Date.now() / 1000) - 10,
          },
          { client_id: "another-client", account_id: 9 },
        ],
      }),
    );
    await withFetch(
      async (url, init) => {
        assert.equal(String(url), "https://acme.getdbt.com/oauth/token");
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("grant_type"), "refresh_token");
        assert.equal(fields.get("refresh_token"), "refresh-current");
        return new Response(
          JSON.stringify({
            access_token: accessToken(),
            refresh_token: "refresh-next",
            expires_in: 1800,
            scope: "account:read identity:read",
          }),
          { status: 200 },
        );
      },
      async () => {
        const { result, lines } = await withLogs(() => showPlatformLoginStatus({}));
        assert.equal(result, 0);
        assert.ok(lines.some((line) => line.includes("authenticated (via OAuth)")));
      },
    );
    const saved = JSON.parse(await readFile(cachePath, "utf8"));
    assert.equal(saved.version, 4);
    assert.equal(saved.sessions[0].refresh_token, "refresh-next");
    assert.ok(saved.sessions[0].expires_at > Math.floor(Date.now() / 1000));
  });
});

test("rejects expired, malformed, and cross-account OAuth sessions", async () => {
  await withIsolation(async ({ home }) => {
    const directory = path.join(home, ".dbt");
    await mkdir(directory, { recursive: true });
    const cachePath = path.join(directory, "oauth_sessions.json");
    await writeFile(
      cachePath,
      JSON.stringify({
        sessions: [
          { client_id: DEFAULT_CLIENT_ID, access_token: accessToken(), account_host: "acme.getdbt.com", account_id: "42", user_id: "7", expires_at: 1 },
        ],
      }),
    );
    const expired = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(expired.result, 1);
    assert.ok(expired.lines.some((line) => line.includes("credentials expired")));

    await writeFile(cachePath, "{");
    const malformed = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(malformed.result, 1);
    assert.ok(malformed.lines.some((line) => line.includes("sessions at") && line.includes("invalid")));

    await writeFile(
      cachePath,
      JSON.stringify({
        sessions: [
          {
            client_id: DEFAULT_CLIENT_ID,
            access_token: accessToken(),
            refresh_token: "refresh-current",
            account_host: "acme.getdbt.com",
            account_id: "42",
            user_id: "7",
            expires_at: 1,
          },
        ],
      }),
    );
    await withFetch(
      async () => new Response(JSON.stringify({ access_token: accessToken({ accountId: "43" }), expires_in: 3600 }), { status: 200 }),
      async () => {
        const mismatch = await withLogs(() => showPlatformLoginStatus({}));
        assert.equal(mismatch.result, 1);
        assert.ok(mismatch.lines.some((line) => line.includes("different account")));
      },
    );
  });
});

test("loads a matching credential from dbt_cloud.yml", async () => {
  await withIsolation(async ({ cwd }) => {
    await writeFile(
      path.join(cwd, "dbt_cloud.yml"),
      [
        "context:",
        "  active-project: 123",
        "  active-host: acme.getdbt.com",
        "projects:",
        "  - project-id: 123",
        "    account-id: 42",
        "    account-host: acme.getdbt.com",
        "    token-value: dbtu_from-yaml",
      ].join("\n"),
    );
    const { result, lines } = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(result, 0);
    assert.ok(lines.some((line) => line.includes("authenticated (via dbt_cloud.yml)")));
    assert.ok(lines.some((line) => line.includes("personal access token")));
  });
});

test("reports refresh failures and tries other matching sessions before falling back", async () => {
  await withIsolation(async ({ home, cwd }) => {
    const directory = path.join(home, ".dbt");
    const cachePath = path.join(directory, "oauth_sessions.json");
    await mkdir(directory, { recursive: true });
    const session = {
      client_id: DEFAULT_CLIENT_ID,
      access_token: accessToken(),
      refresh_token: "refresh-first",
      account_host: "acme.getdbt.com",
      account_id: "42",
      user_id: "7",
      expires_at: 1,
    };
    await writeFile(cachePath, JSON.stringify({ sessions: [session] }));
    for (const [response, message] of [
      [
        () => {
          throw new Error("offline");
        },
        /Could not refresh/,
      ],
      [() => new Response("expired", { status: 401 }), /credentials expired/],
      [() => new Response("unavailable", { status: 503 }), /HTTP 503/],
      [() => new Response("{"), /invalid JSON/],
      [() => Response.json({}), /did not return an access token/],
      [() => Response.json({ access_token: "invalid" }), /not a valid JWT/],
      [() => Response.json({ access_token: accessToken({ host: "other.getdbt.com" }) }), /different account/],
    ]) {
      await withFetch(response, async () => {
        const result = await withLogs(() => showPlatformLoginStatus({}));
        assert.equal(result.result, 1);
        assert.match(result.lines.join("\n"), message);
      });
    }

    await writeFile(cachePath, JSON.stringify({ sessions: [session, { ...session, refresh_token: "refresh-second" }] }));
    await withFetch(
      async (_url, init) => {
        const token = new URLSearchParams(init.body).get("refresh_token");
        return token === "refresh-first" ? new Response("expired", { status: 401 }) : Response.json({ access_token: accessToken() });
      },
      async () => assert.equal((await withLogs(() => showPlatformLoginStatus({}))).result, 0),
    );
    const saved = JSON.parse(await readFile(cachePath, "utf8"));
    assert.equal(saved.sessions[0].expires_at, 1);
    assert.equal(saved.sessions[1].refresh_token, "refresh-second");
    assert.ok(saved.sessions[1].expires_at > Date.now() / 1000);

    await writeFile(cachePath, "{");
    await writeFile(
      path.join(cwd, "dbt_cloud.yml"),
      ["context: {active-project: 123}", "projects:", "  - {project-id: 123, account-id: 42, account-host: acme.getdbt.com, token-value: service}"].join("\n"),
    );
    const fallback = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(fallback.result, 0);
    assert.match(fallback.lines.join("\n"), /authenticated \(via dbt_cloud.yml\)/);
  });
});

test("reports invalid claims in refreshed platform credentials", async () => {
  await withIsolation(async ({ home }) => {
    const directory = path.join(home, ".dbt");
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "oauth_sessions.json"),
      JSON.stringify({
        sessions: [
          {
            client_id: DEFAULT_CLIENT_ID,
            access_token: accessToken(),
            refresh_token: "refresh",
            account_host: "acme.getdbt.com",
            account_id: "42",
            user_id: "7",
            expires_at: 1,
          },
        ],
      }),
    );
    for (const [token, message] of [
      ["invalid", /not a valid JWT/],
      ["header.e25vdCBqc29u.signature", /Could not decode/],
      [jwt([]), /Could not decode/],
      [jwt({ sub: "invalid" }), /valid sub claim/],
      [jwt({ sub: 7 }), /valid https:\/\/dbt\.com\/account_id claim/],
      [jwt({ sub: 7, "https://dbt.com/account_id": 42 }), /missing its issuer/],
      [jwt({ sub: 7, "https://dbt.com/account_id": 42, iss: "invalid issuer" }), /Could not read the account host/],
      [jwt({ sub: 7, "https://dbt.com/account_id": 42, iss: "mailto:example" }), /Could not read the account host/],
    ]) {
      await withFetch(
        async () => Response.json({ access_token: token }),
        async () => {
          const status = await withLogs(() => showPlatformLoginStatus({}));
          assert.equal(status.result, 1);
          assert.match(status.lines.join("\n"), message);
        },
      );
    }
  });
});

test("validates cloud configuration and selects only matching projects", async () => {
  await withIsolation(async ({ cwd }) => {
    const file = path.join(cwd, "dbt_cloud.yml");
    for (const [contents, message] of [
      ["[", /Could not parse/],
      ["[]", /Could not parse/],
      ["context: {active-project: 1}\nprojects: [{project-id: 1, account-id: 42, account-host: host}]", /token-value is empty/],
      [
        "context: {active-project: 1}\nprojects: [{project-id: 1, account-id: invalid, account-host: host, token-value: token}]",
        /account-id.*not a valid integer/,
      ],
      ["context: {active-project: 1}\nprojects: [null, 3, {project-id: 2}]", /Status: unauthenticated$/m],
    ]) {
      await writeFile(file, contents);
      const status = await withLogs(() => showPlatformLoginStatus({}));
      assert.equal(status.result, 1);
      assert.match(status.lines.join("\n"), message);
    }
    await writeFile(file, "context: {active-project: 1}\nprojects: [{project-id: 1, account-id: 42, token-value: token}]");
    const missingHost = await withLogs(() => showPlatformLoginStatus({}));
    assert.equal(missingHost.result, 1);
    assert.match(missingHost.lines.join("\n"), /Status: unauthenticated$/m);
  });
});

test("resolves cloud projects using explicit host and project settings", async () => {
  await withIsolation(async ({ cwd }) => {
    await writeFile(path.join(cwd, "dbt_project.yml"), "dbt-cloud: {project-id: 22, account-host: second.getdbt.com}");
    await writeFile(
      path.join(cwd, "dbt_cloud.yml"),
      [
        "context: {active-project: 11, active-host: first.getdbt.com}",
        "projects:",
        "  - {project-id: 22, account-id: 1, account-host: first.getdbt.com, token-value: first}",
        "  - {project-id: 22, account-id: 2, account-host: second.getdbt.com, token-value: second}",
        "  - {project-id: 33, account-id: 3, account-host: third.getdbt.com, token-value: third}",
      ].join("\n"),
    );
    const project = await withLogs(() => showPlatformLoginStatus({}));
    assert.match(project.lines.join("\n"), /account ID: {4}2/);
    const override = await withLogs(() =>
      showPlatformLoginStatus({
        DBT_CLOUD_PROJECT_ID: "33",
        DBT_CLOUD_ACCOUNT_HOST: "third.getdbt.com",
      }),
    );
    assert.match(override.lines.join("\n"), /account ID: {4}3/);
    const missing = await withLogs(() => showPlatformLoginStatus({ DBT_CLOUD_ACCOUNT_HOST: "missing.getdbt.com" }));
    assert.equal(missing.result, 1);
  });
});

test("validates login subcommands and requires a terminal for interactive login", async () => {
  await assert.rejects(runDbtLoginCommand(["wat"], {}), (error) => error.code === "CLI_USAGE");
  await assert.rejects(runDbtLoginCommand(["status", "extra"], {}), (error) => error.code === "CLI_USAGE");
  await assert.rejects(runDbtLoginCommand([], {}), (error) => error.code === "CLI_USAGE");
});

test("handles interactive login callbacks and token exchange", async (t) => {
  await withIsolation(async ({ home }) => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const log = console.log;
    let server;
    let authorization;
    let callbackStatus;
    let scenario = "success";
    let closed = 0;
    const launches = [];
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    t.mock.method(http, "createServer", () => {
      server = new EventEmitter();
      server.listen = (_port, _host, callback) => queueMicrotask(callback);
      server.close = () => closed++;
      return server;
    });
    t.mock.method(childProcess, "spawn", (command, args) => {
      launches.push({ command, args });
      return Object.assign(new EventEmitter(), { unref() {} });
    });
    syncBuiltinESMExports();
    console.log = (line) => {
      if (typeof line !== "string" || !line.startsWith("https://")) return;
      authorization = new URL(line);
      queueMicrotask(() => {
        const query = new URLSearchParams({
          state: authorization.searchParams.get("state"),
          code: "authorization-code",
          account_url: "https://acme.getdbt.com",
        });
        if (scenario === "invalid-state") query.set("state", "wrong");
        if (scenario === "denied") query.set("error", "access_denied");
        if (scenario === "missing-account") query.delete("account_url");
        if (scenario === "invalid-account") query.set("account_url", "file:///invalid");
        const response = {
          writeHead(status) {
            callbackStatus = status;
          },
          end() {},
        };
        server.emit("request", { url: "/?" + query }, response);
      });
    };
    try {
      await withFetch(
        async (url, init) => {
          assert.equal(String(url), scenario === "host-login" ? "https://acme.getdbt.com/oauth/token?account_id=42" : "https://acme.getdbt.com/oauth/token");
          const body = new URLSearchParams(init.body);
          assert.equal(body.get("code"), "authorization-code");
          assert.equal(createHash("sha256").update(body.get("code_verifier")).digest("base64url"), authorization.searchParams.get("code_challenge"));
          if (scenario === "network-error") throw new Error("offline");
          if (scenario === "http-error") return new Response("denied", { status: 403 });
          if (scenario === "invalid-json") return new Response("{");
          if (scenario === "missing-token") return new Response("{}");
          if (scenario === "minimal-token") {
            return Response.json({ access_token: accessToken({ accountId: "9007199254740993", userId: "9007199254740995" }) });
          }
          return Response.json({ access_token: accessToken(), refresh_token: "refresh", id_token: "identity", expires_in: 1800, scope: "account:read" });
        },
        async () => {
          const cacheDirectory = path.join(home, ".dbt");
          const cachePath = path.join(cacheDirectory, "oauth_sessions.json");
          await mkdir(cacheDirectory, { recursive: true });
          await writeFile(cachePath, "{");
          await assert.rejects(runDbtLoginCommand([], {}), { code: "DBT_PLATFORM_AUTH_MALFORMED" });
          assert.ok(authorization.searchParams.get("scope"));
          assert.equal(await readFile(cachePath, "utf8"), "{");
          await rm(cachePath);

          assert.equal(await runDbtLoginCommand([], { DBT_OAUTH_SCOPES: "extra:read account:read" }), 0);
          assert.equal(callbackStatus, 200);
          assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
          assert.match(authorization.searchParams.get("scope"), /extra:read/);
          const cache = JSON.parse(await readFile(path.join(home, ".dbt", "oauth_sessions.json"), "utf8"));
          assert.equal(cache.sessions[0].refresh_token, "refresh");
          assert.equal(cache.sessions[0].id_token, "identity");
          for (scenario of ["invalid-state", "denied", "missing-account", "invalid-account", "network-error", "http-error", "invalid-json", "missing-token"]) {
            await assert.rejects(runDbtLoginCommand([], {}), { code: "DBT_PLATFORM_AUTH_FAILED" });
            assert.equal(callbackStatus, scenario === "denied" ? 500 : ["invalid-state", "missing-account"].includes(scenario) ? 400 : 200);
          }
          scenario = "host-login";
          assert.equal(await runDbtLoginCommand([], { DBT_CLOUD_LOGIN_HOST: "acme.getdbt.com", DBT_CLOUD_LOGIN_ACCOUNT_ID: "42" }), 0);
          assert.equal(authorization.pathname, "/oauth/authorize");
          assert.equal(authorization.searchParams.get("account_id"), "42");
          assert.equal(JSON.parse(await readFile(path.join(home, ".dbt", "oauth_sessions.json"), "utf8")).sessions.length, 1);
          await assert.rejects(runDbtLoginCommand([], { DBT_CLOUD_REGISTER_URL: "not a URL" }), { code: "DBT_PLATFORM_AUTH_FAILED" });
          assert.equal(closed, 12);
          scenario = "minimal-token";
          const started = Math.floor(Date.now() / 1000);
          assert.equal(await runDbtLoginCommand([], {}), 0);
          const sessions = JSON.parse(await readFile(path.join(home, ".dbt", "oauth_sessions.json"), "utf8")).sessions;
          const minimal = sessions.find((session) => session.account_id === "9007199254740993");
          assert.equal(minimal.user_id, "9007199254740995");
          assert.deepEqual(minimal.scopes, []);
          assert.equal(minimal.refresh_token, undefined);
          assert.equal(minimal.id_token, undefined);
          assert.ok(minimal.expires_at >= started + 3600 && minimal.expires_at <= Math.floor(Date.now() / 1000) + 3600);
          scenario = "success";
          const platform = Object.getOwnPropertyDescriptor(process, "platform");
          try {
            for (const [name, command] of [
              ["darwin", "open"],
              ["win32", "rundll32.exe"],
              ["linux", "xdg-open"],
            ]) {
              Object.defineProperty(process, "platform", { ...platform, value: name });
              assert.equal(await runDbtLoginCommand([], {}), 0);
              const launch = launches.at(-1);
              assert.equal(launch.command, command);
              assert.deepEqual(launch.args, name === "win32" ? ["url.dll,FileProtocolHandler", authorization.toString()] : [authorization.toString()]);
            }
          } finally {
            Object.defineProperty(process, "platform", platform);
          }
        },
      );
    } finally {
      console.log = log;
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete process.stdout.isTTY;
    }
  });
});

test("reports login startup and browser failures and closes timed out callbacks", async (t) => {
  await withIsolation(async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const log = console.log;
    const warn = console.warn;
    const timeout = globalThis.setTimeout;
    const warnings = [];
    let scenario = "startup";
    let closed = 0;
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    t.mock.method(http, "createServer", () => {
      const server = new EventEmitter();
      server.listen = (_port, _host, ready) => queueMicrotask(() => (scenario === "startup" ? server.emit("error", new Error("port busy")) : ready()));
      server.close = () => closed++;
      return server;
    });
    t.mock.method(childProcess, "spawn", () => {
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit("error", new Error("browser unavailable")));
      return child;
    });
    t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => timeout(callback, delay === 600_000 ? 5 : delay, ...args));
    syncBuiltinESMExports();
    console.log = () => {};
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      await assert.rejects(runDbtLoginCommand([], {}), (error) => error.code === "DBT_PLATFORM_AUTH_FAILED" && /port/.test(error.message));
      scenario = "timeout";
      await assert.rejects(runDbtLoginCommand([], {}), (error) => error.code === "DBT_PLATFORM_AUTH_FAILED" && /timed out/.test(error.message));
      assert.equal(closed, 1);
      assert.ok(warnings.some((line) => line.includes("Cannot open browser")));
      assert.ok(warnings.some((line) => line.startsWith("https://")));
    } finally {
      console.log = log;
      console.warn = warn;
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete process.stdout.isTTY;
    }
  });
});
