import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { SalesforceData360Adapter } from "../dist/adapter/salesforce/salesforce-adapter.js";

test("authenticates with JWT, refreshes an expired token, and returns Data 360 query metadata", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-salesforce-"));
  const privateKeyPath = path.join(root, "key.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));

  let tokenCount = 0;
  let queryCount = 0;
  const queryRequests = [];
  context.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(input);
    if (url.pathname === "/services/oauth2/token") {
      tokenCount += 1;
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      assert.ok(body.get("assertion"));
      return new Response(JSON.stringify({ access_token: `token-${tokenCount}`, instance_url: "https://example.my.salesforce.test" }), { status: 200 });
    }
    if (url.pathname.endsWith("/ssot/query-sql")) {
      queryCount += 1;
      queryRequests.push({ authorization: init.headers.authorization, body: JSON.parse(init.body) });
      if (queryCount === 1) return new Response(JSON.stringify({ message: "expired token" }), { status: 401 });
      return new Response(
        JSON.stringify({
          metadata: {
            fields: [
              { name: "order_id", type: "Integer" },
              { name: "status", type: "Text" },
            ],
          },
          rows: [[42, "ready"]],
          rowCount: 1,
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected Salesforce request: ${url.pathname}`);
  });

  const adapter = new SalesforceData360Adapter();
  try {
    await adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "salesforce",
      schema: "commerce",
      threads: 1,
      credentials: {},
      target: {
        type: "salesforce",
        method: "jwt_bearer",
        client_id: "client-id",
        username: "analyst@example.test",
        login_url: "https://login.salesforce.test",
        private_key_path: privateKeyPath,
        api_version: "64.0",
      },
    });

    const result = await adapter.execute("select order_id, status from orders", { fetch: true });
    assert.deepEqual(result, {
      columns: ["order_id", "status"],
      columnTypes: ["Integer", "Text"],
      rows: [[42, "ready"]],
      rowCount: 1,
    });
    assert.equal(tokenCount, 2);
    assert.equal(queryCount, 2);
    assert.deepEqual(
      queryRequests.map((request) => request.authorization),
      ["Bearer token-1", "Bearer token-2"],
    );
    assert.deepEqual(queryRequests[1].body, { sql: "select order_id, status from orders", adaptiveTimeout: 15, rowLimit: 2000 });
    assert.equal(adapter.quote('Odd"Name'), '"Odd""Name"');
    assert.equal(adapter.renderRelation({ identifier: "orders" }), '"orders__dll"');
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unsupported Salesforce authentication methods", async () => {
  const adapter = new SalesforceData360Adapter();
  await assert.rejects(
    adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "salesforce",
      schema: "commerce",
      threads: 1,
      credentials: {},
      target: {
        type: "salesforce",
        method: "password",
        client_id: "client-id",
        username: "analyst@example.test",
        login_url: "https://login.salesforce.test",
        private_key_path: "/unused/key.pem",
      },
    }),
    { code: "UNSUPPORTED_AUTH_METHOD" },
  );
});
