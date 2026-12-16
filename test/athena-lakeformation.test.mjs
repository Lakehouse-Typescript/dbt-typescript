import assert from "node:assert/strict";
import test from "node:test";
import { AddLFTagsToResourceCommand, GetResourceLFTagsCommand } from "@aws-sdk/client-lakeformation";
import { addLakeFormationDatabaseTags, applyLakeFormationTags } from "../dist/adapter/adbc/athena-lakeformation.js";

function client({ existing = {}, failCommand, failures } = {}) {
  const calls = [];
  return {
    calls,
    async send(command) {
      calls.push(command);
      if (command.constructor.name === failCommand) throw new Error(`failed ${failCommand}`);
      if (command instanceof GetResourceLFTagsCommand) return existing;
      return failures ? { Failures: failures } : {};
    },
  };
}

const base = { databaseName: "analytics", tableName: "orders", filePath: "models/orders.yml" };

test("skips disabled Lake Formation tag configuration and validates tag shapes", async () => {
  const disabled = client();
  await applyLakeFormationTags({ client: disabled, ...base, config: { enabled: false } });
  assert.deepEqual(disabled.calls, []);

  const invalidConfigs = [
    null,
    [],
    { enabled: "true" },
    { tags: [] },
    { tags: { pii: 1 } },
    { tags_columns: [] },
    { tags_columns: { pii: [] } },
    { tags_columns: { pii: { high: "email" } } },
    { tags_columns: { pii: { high: ["email", 1] } } },
    { inherited_tags: "pii" },
  ];
  for (const config of invalidConfigs) {
    await assert.rejects(
      applyLakeFormationTags({ client: client(), ...base, config }),
      (error) => error.code === "INVALID_MODEL_CONFIG" && error.filePath === base.filePath,
    );
  }
});

test("removes stale table and column tags before applying configured tags", async () => {
  const mocked = client({
    existing: {
      LFTagsOnColumns: [
        {
          Name: "email",
          LFTags: [
            { TagKey: "pii", TagValues: ["sensitive"] },
            { TagKey: "source", TagValues: ["upstream"] },
          ],
        },
        { Name: "phone", LFTags: [{ TagKey: "pii", TagValues: ["sensitive", "restricted"] }] },
        { LFTags: [{ TagKey: "pii", TagValues: ["ignored"] }] },
        { Name: "empty", LFTags: [{ TagValues: ["ignored"] }, { TagKey: "pii", TagValues: [] }] },
      ],
      LFTagsOnTable: [
        { TagKey: "obsolete", TagValues: ["old"] },
        { TagKey: "team", TagValues: ["old"] },
        { TagKey: "source", TagValues: ["upstream"] },
        { TagKey: "empty", TagValues: [] },
      ],
    },
  });
  await applyLakeFormationTags({
    client: mocked,
    ...base,
    catalogId: "catalog-1",
    config: {
      enabled: true,
      tags: { team: "analytics" },
      inherited_tags: ["source"],
      tags_columns: {
        pii: { sensitive: ["email", "phone"], restricted: ["phone"], empty: [] },
      },
    },
  });
  assert.deepEqual(
    mocked.calls.map((command) => command.constructor.name),
    [
      "GetResourceLFTagsCommand",
      "RemoveLFTagsFromResourceCommand",
      "RemoveLFTagsFromResourceCommand",
      "RemoveLFTagsFromResourceCommand",
      "AddLFTagsToResourceCommand",
      "AddLFTagsToResourceCommand",
      "AddLFTagsToResourceCommand",
    ],
  );
  assert.deepEqual(mocked.calls[0].input, {
    Resource: { Table: { DatabaseName: "analytics", Name: "orders" } },
    CatalogId: "catalog-1",
  });
  assert.deepEqual(mocked.calls[1].input.Resource.TableWithColumns.ColumnNames, ["email", "phone"]);
  assert.deepEqual(mocked.calls[2].input.Resource.TableWithColumns.ColumnNames, ["phone"]);
  assert.deepEqual(mocked.calls[3].input.LFTags, [{ TagKey: "obsolete", TagValues: ["old"] }]);
  assert.deepEqual(mocked.calls[4].input.LFTags, [{ TagKey: "team", TagValues: ["analytics"] }]);
  assert.deepEqual(mocked.calls[5].input.Resource.TableWithColumns.ColumnNames, ["email", "phone"]);
  assert.deepEqual(mocked.calls[6].input.Resource.TableWithColumns.ColumnNames, ["phone"]);
});

test("preserves existing tags when config is empty and wraps AWS client errors", async () => {
  const noTags = client({ existing: { LFTagsOnColumns: [], LFTagsOnTable: [] } });
  await applyLakeFormationTags({ client: noTags, ...base, config: { enabled: true } });
  assert.deepEqual(
    noTags.calls.map((command) => command.constructor.name),
    ["GetResourceLFTagsCommand"],
  );

  await assert.rejects(
    applyLakeFormationTags({ client: client({ failCommand: "GetResourceLFTagsCommand" }), ...base, config: { enabled: true } }),
    (error) => error.code === "ATHENA_LF_TAGS_FAILED" && error.cause.message.includes("GetResourceLFTagsCommand"),
  );
  await assert.rejects(
    applyLakeFormationTags({
      client: client({
        existing: { LFTagsOnColumns: [{ Name: "email", LFTags: [{ TagKey: "pii", TagValues: ["sensitive"] }] }] },
        failCommand: "RemoveLFTagsFromResourceCommand",
      }),
      ...base,
      config: { enabled: true },
    }),
    (error) => error.code === "ATHENA_LF_TAGS_FAILED" && error.message.includes("remove Lake Formation column tags"),
  );
  await assert.rejects(
    applyLakeFormationTags({
      client: client({ failures: [{ LFTag: { TagKey: "team" }, Error: { ErrorMessage: "permission denied" } }] }),
      ...base,
      config: { enabled: true, tags: { team: "analytics" } },
    }),
    (error) => error.code === "ATHENA_LF_TAGS_FAILED" && error.message.includes("team: permission denied"),
  );
});

test("adds database tags, skips empty sets, and reports malformed or failed requests", async () => {
  const empty = client();
  await addLakeFormationDatabaseTags({ client: empty, databaseName: "analytics", tags: {} });
  assert.deepEqual(empty.calls, []);

  const added = client();
  await addLakeFormationDatabaseTags({ client: added, databaseName: "analytics", catalogId: "catalog-1", tags: { owner: "data", pii: "restricted" } });
  assert.ok(added.calls[0] instanceof AddLFTagsToResourceCommand);
  assert.deepEqual(added.calls[0].input, {
    Resource: { Database: { Name: "analytics" } },
    LFTags: [
      { TagKey: "owner", TagValues: ["data"] },
      { TagKey: "pii", TagValues: ["restricted"] },
    ],
    CatalogId: "catalog-1",
  });

  await assert.rejects(
    addLakeFormationDatabaseTags({ client: client(), databaseName: "analytics", tags: { owner: 42 } }),
    (error) => error.code === "INVALID_PROFILE",
  );
  await assert.rejects(
    addLakeFormationDatabaseTags({ client: client({ failCommand: "AddLFTagsToResourceCommand" }), databaseName: "analytics", tags: { owner: "data" } }),
    (error) => error.code === "ATHENA_LF_TAGS_FAILED" && error.cause.message.includes("AddLFTagsToResourceCommand"),
  );
  await assert.rejects(
    addLakeFormationDatabaseTags({
      client: client({ failures: [{ Error: { ErrorMessage: "denied" } }] }),
      databaseName: "analytics",
      tags: { owner: "data" },
    }),
    (error) => error.code === "ATHENA_LF_TAGS_FAILED" && error.message.includes("denied"),
  );
});
