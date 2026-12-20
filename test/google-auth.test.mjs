import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import fsPromises from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { googleCloudAccessToken, googleCloudNotebookIdentity } from "../dist/adapter/adbc/google-auth.js";

const managedEnvironment = ["HOME", "CLOUDSDK_CONFIG", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN", "DBT_ENGINE_GOOGLE_AUTH_CACHE_DIR"];

async function withEnvironment(values, run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "dbt-google-auth-home-"));
  const original = Object.fromEntries(managedEnvironment.map((key) => [key, process.env[key]]));
  for (const key of managedEnvironment) delete process.env[key];
  process.env.HOME = home;
  process.env.CLOUDSDK_CONFIG = path.join(home, "cloudsdk");
  process.env.DBT_ENGINE_GOOGLE_AUTH_CACHE_DIR = path.join(home, "cache");
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run({ home, cache: process.env.DBT_ENGINE_GOOGLE_AUTH_CACHE_DIR });
  } finally {
    for (const key of managedEnvironment) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    await rm(home, { recursive: true, force: true });
  }
}

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

function profile(target = {}, database = "analytics") {
  return { database, schema: "main", target };
}

function serviceAccount() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    type: "service_account",
    client_email: `dbt-${Math.random().toString(36).slice(2)}@example.iam.gserviceaccount.com`,
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
    token_uri: "https://oauth.example/token",
  };
}

function tokenResponse(accessToken = "google-access-token", expiresIn = 3600) {
  return new Response(JSON.stringify({ access_token: accessToken, expires_in: expiresIn }), { status: 200 });
}

function authorizedUserCacheKey(credentials) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        type: "authorized-user",
        refreshToken: credentials.refresh_token,
        clientId: credentials.client_id,
        clientSecret: credentials.client_secret,
        tokenUri: credentials.token_uri ?? "https://oauth2.googleapis.com/token",
      }),
    )
    .digest("hex");
}

test("reuses disk tokens and tightens cache permissions", async () => {
  await withEnvironment({}, async ({ cache }) => {
    const credentials = { refresh_token: `disk-${Math.random()}`, client_id: "client", client_secret: "secret" };
    await mkdir(cache, { mode: 0o755 });
    const tokenPath = path.join(cache, `${authorizedUserCacheKey(credentials)}.json`);
    await writeFile(tokenPath, JSON.stringify({ accessToken: "cached-token", expiresAt: Date.now() + 600_000 }), { mode: 0o644 });
    await chmod(cache, 0o755);
    await chmod(tokenPath, 0o644);
    await withFetch(
      async () => {
        throw new Error("A valid disk token should avoid a refresh");
      },
      async () => assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "cached-token"),
    );
    if (process.platform !== "win32") {
      assert.equal((await stat(cache)).mode & 0o777, 0o700);
      assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
    }
  });
});

test("rechecks the disk token after another process releases its lock", async () => {
  await withEnvironment({}, async ({ cache }) => {
    const credentials = { refresh_token: `race-${Math.random()}`, client_id: "client", client_secret: "secret" };
    await mkdir(cache, { mode: 0o700 });
    const tokenPath = path.join(cache, `${authorizedUserCacheKey(credentials)}.json`);
    const lockPath = `${tokenPath}.lock`;
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, hostname: os.hostname() }));
    const otherProcess = new Promise((resolve, reject) => {
      setTimeout(async () => {
        try {
          await writeFile(tokenPath, JSON.stringify({ accessToken: "other-process-token", expiresAt: Date.now() + 600_000 }), { mode: 0o600 });
          await unlink(lockPath);
          resolve();
        } catch (error) {
          reject(error);
        }
      }, 100);
    });
    await withFetch(
      async () => {
        throw new Error("The other process already refreshed the token");
      },
      async () => assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "other-process-token"),
    );
    await otherProcess;
    await assert.rejects(stat(lockPath), { code: "ENOENT" });
  });
});

test("keeps token writes out of a symlinked cache directory", { skip: process.platform === "win32" }, async () => {
  await withEnvironment({}, async ({ home, cache }) => {
    const destination = path.join(home, "other-directory");
    await mkdir(destination);
    await symlink(destination, cache, "dir");
    const credentials = { refresh_token: `symlink-${Math.random()}`, client_id: "client", client_secret: "secret" };
    let requests = 0;
    await withFetch(
      async () => {
        requests++;
        return tokenResponse("uncached-token");
      },
      async () => {
        assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "uncached-token");
        assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "uncached-token");
      },
    );
    assert.equal(requests, 1);
    assert.deepEqual(await readdir(destination), []);
  });
});

test("uses direct profile and environment access tokens without credential discovery", async () => {
  await withEnvironment({}, async () => {
    await withFetch(
      async () => {
        throw new Error("direct tokens should not fetch");
      },
      async () => {
        assert.equal(await googleCloudAccessToken(profile({ access_token: "profile-token" })), "profile-token");
        assert.equal(await googleCloudAccessToken(profile({ token: "legacy-token" })), "legacy-token");
      },
    );
  });
  await withEnvironment({ GOOGLE_OAUTH_ACCESS_TOKEN: "environment-token" }, async () => {
    assert.equal(await googleCloudAccessToken(profile()), "environment-token");
  });
});

test("exchanges and caches service-account credentials on disk", async () => {
  await withEnvironment({}, async ({ cache }) => {
    const credentials = serviceAccount();
    let requests = 0;
    await withFetch(
      async (url, init) => {
        requests += 1;
        assert.equal(String(url), credentials.token_uri);
        assert.equal(init.method, "POST");
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
        const [, claims, signature] = fields.get("assertion").split(".");
        assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, credentials.client_email);
        assert.ok(signature.length > 100);
        return tokenResponse("service-token", 3600);
      },
      async () => {
        const firstProfile = profile({ credentials_json: credentials });
        assert.equal(await googleCloudAccessToken(firstProfile), "service-token");
        assert.equal(await googleCloudAccessToken(firstProfile), "service-token");
        assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "service-token");
      },
    );
    assert.equal(requests, 1);
    const files = await readdir(cache);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[a-f0-9]{64}\.json$/);
    const saved = JSON.parse(await readFile(path.join(cache, files[0]), "utf8"));
    assert.equal(saved.accessToken, "service-token");
    assert.ok(saved.expiresAt > Date.now());
  });
});

test("shares an in-flight refresh between profiles and supports authorized-user credentials", async () => {
  await withEnvironment({}, async () => {
    const credentials = {
      refresh_token: `refresh-${Math.random()}`,
      client_id: "oauth-client",
      client_secret: "oauth-secret",
      token_uri: "https://oauth.example/refresh",
    };
    let requests = 0;
    await withFetch(
      async (url, init) => {
        requests += 1;
        assert.equal(String(url), credentials.token_uri);
        const fields = new URLSearchParams(init.body);
        assert.equal(fields.get("grant_type"), "refresh_token");
        assert.equal(fields.get("refresh_token"), credentials.refresh_token);
        return tokenResponse("authorized-user-token", 1800);
      },
      async () => {
        const target = { credentials_json: JSON.stringify(credentials) };
        const values = await Promise.all([googleCloudAccessToken(profile(target)), googleCloudAccessToken(profile(target))]);
        assert.deepEqual(values, ["authorized-user-token", "authorized-user-token"]);
      },
    );
    assert.equal(requests, 1);
  });
});

test("recovers stale Google token locks and waits for live owners", async (t) => {
  await withEnvironment({}, async ({ cache }) => {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const old = new Date(Date.now() - 300_000);
    await withFetch(
      async () => tokenResponse(),
      async () => {
        for (const owner of ["invalid", "remote", "dead", "live"]) {
          const credentials = {
            refresh_token: `refresh-${owner}-${Math.random()}`,
            client_id: "client",
            client_secret: "secret",
            token_uri: "https://oauth.example/token",
          };
          const identity = {
            type: "authorized-user",
            refreshToken: credentials.refresh_token,
            clientId: "client",
            clientSecret: "secret",
            tokenUri: credentials.token_uri,
          };
          const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
          const lock = path.join(cache, `${key}.json.lock`);
          const token = path.join(cache, `${key}.json`);
          await writeFile(lock, owner === "invalid" ? "{" : JSON.stringify({ hostname: owner === "remote" ? "other-host" : os.hostname(), pid: 123456 }));
          await utimes(lock, old, old);
          const kill = t.mock.method(process, "kill", () => {
            if (owner === "dead") throw Object.assign(new Error("process not found"), { code: "ESRCH" });
            return true;
          });
          let release;
          if (owner === "live") release = new Promise((resolve, reject) => setTimeout(() => unlink(lock).then(resolve, reject), 80));
          try {
            assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "google-access-token");
            await release;
            assert.equal((await stat(token)).mode & 0o777, 0o600);
            await assert.rejects(stat(lock), { code: "ENOENT" });
          } finally {
            kill.mock.restore();
          }
        }
      },
    );
  });
});

test("loads keyfiles and application-default credential files", async () => {
  await withEnvironment({}, async ({ home }) => {
    const credentials = serviceAccount();
    const keyfile = path.join(home, "service-account.json");
    await writeFile(keyfile, JSON.stringify(credentials));
    await withFetch(
      async () => tokenResponse("keyfile-token"),
      async () => {
        assert.equal(await googleCloudAccessToken(profile({ keyfile })), "keyfile-token");
      },
    );
  });

  await withEnvironment({}, async ({ home }) => {
    const credentials = serviceAccount();
    const applicationFile = path.join(home, "application.json");
    await writeFile(applicationFile, JSON.stringify(credentials));
    process.env.GOOGLE_APPLICATION_CREDENTIALS = applicationFile;
    await withFetch(
      async () => tokenResponse("application-token"),
      async () => {
        assert.equal(await googleCloudAccessToken(profile()), "application-token");
      },
    );
  });

  await withEnvironment({}, async ({ home }) => {
    const credentials = serviceAccount();
    const cloudSdk = path.join(home, "cloudsdk");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(cloudSdk, { recursive: true }));
    await writeFile(path.join(cloudSdk, "application_default_credentials.json"), JSON.stringify(credentials));
    await withFetch(
      async () => tokenResponse("adc-token"),
      async () => {
        assert.equal(await googleCloudAccessToken(profile()), "adc-token");
      },
    );
  });
});

test("falls back to metadata tokens and reports unavailable or invalid credentials", async () => {
  await withEnvironment({}, async () => {
    await withFetch(
      async (url) => {
        assert.match(String(url), /metadata\.google\.internal/);
        return new Response("not authorized", { status: 403 });
      },
      async () => {
        await assert.rejects(googleCloudAccessToken(profile()), (error) => error.code === "GOOGLE_AUTH_FAILED");
      },
    );
  });

  await withEnvironment({}, async () => {
    await withFetch(
      async (url, init) => {
        assert.match(String(url), /metadata\.google\.internal\/computeMetadata/);
        assert.equal(init.headers["Metadata-Flavor"], "Google");
        return new Response(JSON.stringify({ access_token: "metadata-token", expires_in: 180 }), { status: 200 });
      },
      async () => assert.equal(await googleCloudAccessToken(profile()), "metadata-token"),
    );
  });

  await withEnvironment({}, async ({ home }) => {
    const invalid = path.join(home, "broken.json");
    await writeFile(invalid, "{");
    await assert.rejects(googleCloudAccessToken(profile({ keyfile: invalid })), (error) => error.code === "GOOGLE_AUTH_FAILED");
  });
});

test("uses metadata when inline credentials do not contain a usable identity", async (t) => {
  t.mock.method(os, "hostname", () => "incomplete-inline-credentials");
  await withEnvironment({}, async () => {
    const requests = [];
    await withFetch(
      async (url) => {
        requests.push(String(url));
        return tokenResponse("metadata-fallback");
      },
      async () => {
        for (const credentials of ["null", "[]", {}, { client_email: "service@example.com" }, { refresh_token: "incomplete" }]) {
          assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "metadata-fallback");
        }
      },
    );
    assert.equal(requests.length, 1);
    assert.match(requests[0], /metadata\.google\.internal.*\/token$/);
  });
});

test("resolves notebook service-account identities before user identity lookup", async () => {
  await withEnvironment({}, async () => {
    assert.deepEqual(await googleCloudNotebookIdentity(profile({ impersonate_service_account: "runner@example.com" })), {
      serviceAccount: "runner@example.com",
    });
    assert.deepEqual(await googleCloudNotebookIdentity(profile({ serviceAccountEmail: "other@example.com" })), {
      serviceAccount: "other@example.com",
    });

    const credentials = serviceAccount();
    assert.deepEqual(await googleCloudNotebookIdentity(profile({ credentials_json: credentials })), { serviceAccount: credentials.client_email });
    assert.deepEqual(
      await googleCloudNotebookIdentity(
        profile({
          credentials_json: {
            service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/runner%40example.com:generateAccessToken",
          },
        }),
      ),
      { serviceAccount: "runner@example.com" },
    );
  });
});

test("uses metadata and OAuth userinfo to resolve notebook execution identities", async () => {
  await withEnvironment({}, async () => {
    await withFetch(
      async (url, init) => {
        if (String(url).endsWith("/email")) {
          assert.equal(init.headers["Metadata-Flavor"], "Google");
          return new Response("not-an-email", { status: 200 });
        }
        assert.equal(String(url), "https://www.googleapis.com/oauth2/v2/userinfo");
        return new Response("{}", { status: 401 });
      },
      async () => {
        await assert.rejects(googleCloudNotebookIdentity(profile()), (error) => error.code === "GOOGLE_AUTH_FAILED" && error.message.includes("HTTP 401"));
      },
    );
  });

  await withEnvironment({ GOOGLE_OAUTH_ACCESS_TOKEN: "notebook-token" }, async () => {
    await withFetch(
      async (url, init) => {
        assert.equal(String(url), "https://www.googleapis.com/oauth2/v2/userinfo");
        assert.equal(init.headers.authorization, "Bearer notebook-token");
        return new Response(JSON.stringify({ email: "analyst@example.com" }), { status: 200 });
      },
      async () => assert.deepEqual(await googleCloudNotebookIdentity(profile()), { executionUser: "analyst@example.com" }),
    );
  });

  await withEnvironment({ GOOGLE_OAUTH_ACCESS_TOKEN: "notebook-token" }, async () => {
    await withFetch(
      async () => new Response("{}", { status: 500 }),
      async () => {
        await assert.rejects(googleCloudNotebookIdentity(profile()), (error) => error.code === "GOOGLE_AUTH_FAILED");
      },
    );
  });
});

test("rejects failed service-account and OAuth token exchanges", async () => {
  await withEnvironment({}, async () => {
    const credentials = serviceAccount();
    await withFetch(
      async () => new Response(JSON.stringify({ error: { message: "bad signature" } }), { status: 400 }),
      async () => {
        await assert.rejects(googleCloudAccessToken(profile({ credentials_json: credentials })), /HTTP 400: .*bad signature/);
      },
    );
  });
  await withEnvironment({}, async () => {
    const credentials = { refresh_token: `refresh-${Math.random()}`, client_id: "id", client_secret: "secret" };
    await withFetch(
      async () => new Response("{}", { status: 200 }),
      async () => {
        await assert.rejects(googleCloudAccessToken(profile({ credentials_json: credentials })), /token refresh failed/);
      },
    );
  });
});

test("loads inline credential paths and recovers from unusable token caches", async () => {
  await withEnvironment({}, async ({ home, cache }) => {
    const credentials = {
      refresh_token: `refresh-${Math.random()}`,
      client_id: "client",
      client_secret: "secret",
      token_uri: "https://oauth.example/token",
    };
    const credentialPath = path.join(home, "credentials.json");
    await writeFile(credentialPath, JSON.stringify(credentials));
    await writeFile(cache, "not a directory");
    let requests = 0;
    await withFetch(
      async () => {
        requests++;
        return tokenResponse("refreshed");
      },
      async () => {
        const first = profile({ keyfile_json: credentialPath });
        const second = profile({ credentials_json: credentials });
        assert.equal(await googleCloudAccessToken(first), "refreshed");
        assert.equal(await googleCloudAccessToken(second), "refreshed");
      },
    );
    assert.equal(requests, 1);
  });
});

test("replaces malformed cached tokens and rejects malformed token responses", async () => {
  await withEnvironment({}, async ({ cache }) => {
    const credentials = {
      refresh_token: `refresh-${Math.random()}`,
      client_id: "client",
      client_secret: "secret",
      token_uri: "https://oauth.example/token",
    };
    const key = createHash("sha256")
      .update(
        JSON.stringify({
          type: "authorized-user",
          refreshToken: credentials.refresh_token,
          clientId: "client",
          clientSecret: "secret",
          tokenUri: credentials.token_uri,
        }),
      )
      .digest("hex");
    await mkdir(cache, { mode: 0o700 });
    const tokenPath = path.join(cache, key + ".json");
    await writeFile(tokenPath, "{");
    await withFetch(
      async () => tokenResponse("replacement"),
      async () => assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "replacement"),
    );
    assert.equal(JSON.parse(await readFile(tokenPath, "utf8")).accessToken, "replacement");
    const invalid = { ...credentials, refresh_token: `invalid-${Math.random()}` };
    await withFetch(
      async () => new Response("not json", { status: 200 }),
      async () => assert.rejects(googleCloudAccessToken(profile({ credentials_json: invalid })), { code: "GOOGLE_AUTH_FAILED" }),
    );
  });
});

test("cleans up token locks and temporary files when the cache cannot be replaced", async () => {
  await withEnvironment({}, async ({ cache }) => {
    const credentials = { refresh_token: `refresh-${Math.random()}`, client_id: "client", client_secret: "secret" };
    await mkdir(cache, { mode: 0o700 });
    const tokenPath = path.join(cache, authorizedUserCacheKey(credentials) + ".json");
    await mkdir(tokenPath);
    await withFetch(
      async () => tokenResponse("uncached"),
      async () => assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "uncached"),
    );
    assert.deepEqual(await readdir(cache), [path.basename(tokenPath)]);
    assert.equal((await stat(tokenPath)).isDirectory(), true);
  });
});

test("returns a token when cache cleanup also fails", async (t) => {
  await withEnvironment({}, async ({ cache }) => {
    const credentials = { refresh_token: `refresh-${Math.random()}`, client_id: "client", client_secret: "secret" };
    await mkdir(cache, { mode: 0o700 });
    await mkdir(path.join(cache, authorizedUserCacheKey(credentials) + ".json"));
    const attempted = [];
    const originalUnlink = fsPromises.unlink;
    t.mock.method(fsPromises, "unlink", async (file) => {
      if (String(file).startsWith(cache)) {
        attempted.push(String(file));
        throw Object.assign(new Error("cleanup denied"), { code: "EACCES" });
      }
      return originalUnlink(file);
    });
    syncBuiltinESMExports();
    try {
      await withFetch(
        async () => tokenResponse("uncached"),
        async () => assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "uncached"),
      );
      assert.ok(attempted.some((file) => file.endsWith(".tmp")));
      assert.ok(attempted.some((file) => file.endsWith(".lock")));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
});

test("removes incomplete cache files when writing fails", async (t) => {
  for (const suffix of [".lock", ".tmp"]) {
    await withEnvironment({}, async ({ cache }) => {
      const credentials = { refresh_token: `refresh-${Math.random()}`, client_id: "client", client_secret: "secret" };
      const originalOpen = fsPromises.open;
      let failedWrites = 0;
      let closedHandles = 0;
      const open = t.mock.method(fsPromises, "open", async (file, ...args) => {
        const handle = await originalOpen(file, ...args);
        if (!String(file).startsWith(cache) || !String(file).endsWith(suffix)) return handle;
        return {
          writeFile: async () => {
            failedWrites++;
            throw Object.assign(new Error("cache write failed"), { code: "EIO" });
          },
          sync: () => handle.sync(),
          close: async () => {
            await handle.close();
            closedHandles++;
            if (suffix === ".tmp") throw new Error("cache close failed");
          },
        };
      });
      syncBuiltinESMExports();
      try {
        await withFetch(
          async () => tokenResponse("uncached"),
          async () => assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "uncached"),
        );
        assert.equal(failedWrites, 1);
        assert.equal(closedHandles, 1);
        assert.deepEqual(await readdir(cache), []);
      } finally {
        open.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }
});

test("continues when another process removes a token lock during cleanup", async (t) => {
  for (const failure of ["stale lock", "lock write"]) {
    await withEnvironment({}, async ({ cache }) => {
      const credentials = { refresh_token: `refresh-${Math.random()}`, client_id: "client", client_secret: "secret" };
      await mkdir(cache, { mode: 0o700 });
      const lock = path.join(cache, authorizedUserCacheKey(credentials) + ".json.lock");
      if (failure === "stale lock") {
        await writeFile(lock, "{");
        const old = new Date(Date.now() - 300_000);
        await utimes(lock, old, old);
      }

      const originalOpen = fsPromises.open;
      const originalUnlink = fsPromises.unlink;
      let raced = false;
      const open = t.mock.method(fsPromises, "open", async (file, ...args) => {
        const handle = await originalOpen(file, ...args);
        if (failure !== "lock write" || file !== lock) return handle;
        return {
          writeFile: async () => {
            throw Object.assign(new Error("lock write failed"), { code: "EIO" });
          },
          close: () => handle.close(),
        };
      });
      const unlink = t.mock.method(fsPromises, "unlink", async (file) => {
        await originalUnlink(file);
        if (file === lock && !raced) {
          raced = true;
          throw Object.assign(new Error("lock already removed"), { code: "ENOENT" });
        }
      });
      syncBuiltinESMExports();
      try {
        await withFetch(
          async () => tokenResponse("recovered"),
          async () => assert.equal(await googleCloudAccessToken(profile({ credentials_json: credentials })), "recovered"),
        );
        assert.equal(raced, true, failure);
        await assert.rejects(stat(lock), { code: "ENOENT" });
      } finally {
        open.mock.restore();
        unlink.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }
});

test("resolves a notebook service account from the metadata service", async () => {
  await withEnvironment({}, async () => {
    await withFetch(
      async (url) => {
        assert.match(String(url), /service-accounts\/default\/email$/);
        return new Response("runner@example.com\n");
      },
      async () => assert.deepEqual(await googleCloudNotebookIdentity(profile()), { serviceAccount: "runner@example.com" }),
    );
  });
});

test("uses the default token endpoint and lifetime for credentials without expiry", async () => {
  await withEnvironment({}, async ({ cache }) => {
    const account = serviceAccount();
    delete account.token_uri;
    const user = { refresh_token: `refresh-${Math.random()}`, client_id: "client", client_secret: "secret" };
    const grants = [];
    await withFetch(
      async (url, init) => {
        assert.equal(String(url), "https://oauth2.googleapis.com/token");
        grants.push(init.body.get("grant_type"));
        return new Response(JSON.stringify({ access_token: `token-${grants.length}` }), { status: 200 });
      },
      async () => {
        for (const credentials of [account, user]) {
          const first = await googleCloudAccessToken(profile({ credentials_json: credentials }));
          const second = await googleCloudAccessToken(profile({ credentials_json: credentials }));
          assert.equal(first, second);
        }
      },
    );
    assert.deepEqual(grants, ["urn:ietf:params:oauth:grant-type:jwt-bearer", "refresh_token"]);
    const entries = await readdir(cache);
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      const token = JSON.parse(await readFile(path.join(cache, entry), "utf8"));
      const seconds = (token.expiresAt - Date.now()) / 1000;
      assert.ok(seconds > 3500 && seconds <= 3600);
    }
  });
});

test("falls back from metadata identity to the token owner", async (t) => {
  t.mock.method(os, "hostname", () => `metadata-${Math.random()}`);
  await withEnvironment({}, async () => {
    const requests = [];
    await withFetch(
      async (url) => {
        const address = String(url);
        requests.push(address);
        if (address.endsWith("/email")) throw new Error("metadata unavailable");
        if (address.endsWith("/token")) return new Response(JSON.stringify({ access_token: "metadata-access" }));
        assert.equal(address, "https://www.googleapis.com/oauth2/v2/userinfo");
        return new Response(JSON.stringify({ email: "owner@example.com" }));
      },
      async () => assert.deepEqual(await googleCloudNotebookIdentity(profile()), { executionUser: "owner@example.com" }),
    );
    assert.equal(requests.length, 3);
  });
});

test("loads direct OAuth credentials and expands home-relative keyfiles", async (t) => {
  await withEnvironment({}, async ({ home }) => {
    t.mock.method(os, "homedir", () => home);
    const direct = { refresh_token: `direct-${Math.random()}`, client_id: "client", client_secret: "secret" };
    const keyfile = { refresh_token: `file-${Math.random()}`, client_id: "client", client_secret: "secret" };
    await writeFile(path.join(home, "credentials.json"), JSON.stringify(keyfile));
    const refreshed = [];
    await withFetch(
      async (_url, init) => {
        const refreshToken = init.body.get("refresh_token");
        refreshed.push(refreshToken);
        return tokenResponse(refreshToken === direct.refresh_token ? "direct-token" : "file-token");
      },
      async () => {
        assert.equal(await googleCloudAccessToken(profile(direct)), "direct-token");
        assert.equal(await googleCloudAccessToken(profile({ keyfile_path: "~/credentials.json" })), "file-token");
      },
    );
    assert.deepEqual(refreshed, [direct.refresh_token, keyfile.refresh_token]);
  });
});

test("uses the default gcloud directory when CLOUDSDK_CONFIG is unset", async (t) => {
  await withEnvironment({ CLOUDSDK_CONFIG: undefined }, async ({ home }) => {
    t.mock.method(os, "homedir", () => home);
    const directory = path.join(home, ".config", "gcloud");
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "application_default_credentials.json"),
      JSON.stringify({ refresh_token: `adc-${Math.random()}`, client_id: "client", client_secret: "secret" }),
    );
    await withFetch(
      async () => tokenResponse("default-adc-token"),
      async () => assert.equal(await googleCloudAccessToken(profile()), "default-adc-token"),
    );
  });
});

test("rejects malformed metadata and userinfo responses", async (t) => {
  t.mock.method(os, "hostname", () => `malformed-metadata-${Math.random()}`);
  await withEnvironment({}, async () => {
    await withFetch(
      async () => new Response("not json", { status: 200 }),
      async () => assert.rejects(googleCloudAccessToken(profile()), { code: "GOOGLE_AUTH_FAILED" }),
    );
  });
  await withEnvironment({}, async () => {
    await withFetch(
      async (url) => {
        assert.equal(String(url), "https://www.googleapis.com/oauth2/v2/userinfo");
        return new Response("not json", { status: 200 });
      },
      async () => assert.rejects(googleCloudNotebookIdentity(profile({ access_token: "direct-token" })), { code: "GOOGLE_AUTH_FAILED" }),
    );
  });
});
