import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { AthenaClient, GetWorkGroupCommand } from "@aws-sdk/client-athena";
import { DeletePartitionCommand, GetPartitionCommand, GetTableCommand, UpdateTableCommand } from "@aws-sdk/client-glue";
import { AddLFTagsToResourceCommand } from "@aws-sdk/client-lakeformation";
import { DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { AthenaAwsResources } from "../dist/adapter/adbc/athena-aws.js";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const relation = { databaseName: "analytics", tableName: "orders", catalogId: "catalog-1" };

function stubAws(respond) {
  const clientBase = Object.getPrototypeOf(AthenaClient.prototype);
  mock.method(clientBase, "send", async function (command) {
    return respond(command, this);
  });
}

test("builds credential profiles and validates access-key authentication", () => {
  assert.throws(
    () => new AthenaAwsResources({ accessKeyId: "only-key" }),
    (error) => error.code === "INVALID_PROFILE",
  );
  assert.throws(
    () => new AthenaAwsResources({ secretAccessKey: "only-secret" }),
    (error) => error.code === "INVALID_PROFILE",
  );
  const anonymous = new AthenaAwsResources({});
  anonymous.close();
  const regional = new AthenaAwsResources({ region: "us-east-1", accessKeyId: "key", secretAccessKey: "secret", sessionToken: "session" });
  regional.close();
  const named = new AthenaAwsResources({ profileName: "developer", region: "us-west-2" });
  named.close();
});

test("uses the configured Athena credentials for catalog and storage requests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-athena-credentials-"));
  const variables = ["AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE"];
  const previous = variables.map((name) => process.env[name]);
  const adapters = [];
  try {
    const credentialsFile = path.join(root, "credentials");
    await writeFile(credentialsFile, "[analytics]\naws_access_key_id = profile-key\naws_secret_access_key = profile-secret\n");
    process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsFile;
    process.env.AWS_CONFIG_FILE = path.join(root, "config");

    const disconnected = new AdbcAdapter("athena");
    assert.throws(() => disconnected.modelMaterialization.athenaAws(), { code: "ADAPTER_NOT_CONNECTED" });
    assert.throws(() => new AdbcAdapter("snowflake").modelMaterialization.athenaAws(), { code: "INVALID_ADAPTER_OPERATION" });

    for (const [target, expected, region] of [
      [
        { aws_access_key_id: "direct-key", aws_secret_access_key: "direct-secret", aws_session_token: "session", aws_region: "us-east-1" },
        { accessKeyId: "direct-key", secretAccessKey: "direct-secret", sessionToken: "session" },
        "us-east-1",
      ],
      [
        {
          adbc_options: {
            "athena.auth.type": "access_key",
            "athena.auth.access_key.access_key_id": "option-key",
            "athena.auth.access_key.secret_access_key": "option-secret",
            "athena.aws.region": "eu-west-1",
          },
        },
        { accessKeyId: "option-key", secretAccessKey: "option-secret" },
        "eu-west-1",
      ],
      [
        { adbcOptions: { "athena.auth.type": "profile", "athena.auth.profile.profile_name": "analytics" }, region_name: "us-west-2" },
        { accessKeyId: "profile-key", secretAccessKey: "profile-secret" },
        "us-west-2",
      ],
      [
        { aws_profile_name: "analytics", aws_access_key_id: "ignored", aws_secret_access_key: "ignored" },
        { accessKeyId: "profile-key", secretAccessKey: "profile-secret" },
        undefined,
      ],
    ]) {
      const adapter = new AdbcAdapter("athena");
      adapters.push(adapter);
      adapter.profile = { target };
      const resources = adapter.modelMaterialization.athenaAws();
      assert.equal(adapter.modelMaterialization.athenaAws(), resources);
      for (const client of [resources.athena, resources.glue, resources.s3]) {
        const actual = await client.config.credentials();
        for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value);
        if (region) assert.equal(await client.config.region(), region);
      }
    }

    const incomplete = new AdbcAdapter("athena");
    adapters.push(incomplete);
    incomplete.profile = { target: { aws_access_key_id: "only-key" } };
    assert.throws(() => incomplete.modelMaterialization.athenaAws(), { code: "INVALID_PROFILE" });
  } finally {
    await Promise.all(adapters.map((adapter) => adapter.close()));
    for (const [index, name] of variables.entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("caches Athena workgroup output-location checks and retries failed checks", async () => {
  let calls = 0;
  stubAws((command) => {
    assert.ok(command instanceof GetWorkGroupCommand);
    calls += 1;
    if (command.input.WorkGroup === "enforced") {
      return { WorkGroup: { Configuration: { EnforceWorkGroupConfiguration: true, ResultConfiguration: { OutputLocation: "s3://results/" } } } };
    }
    if (command.input.WorkGroup === "missing-output") {
      return { WorkGroup: { Configuration: { EnforceWorkGroupConfiguration: true, ResultConfiguration: { OutputLocation: "" } } } };
    }
    if (command.input.WorkGroup === "failed") throw new Error("workgroup lookup failed");
    return { WorkGroup: { Configuration: { EnforceWorkGroupConfiguration: false } } };
  });
  try {
    const resources = new AthenaAwsResources({ region: "us-east-1" });
    assert.equal(await resources.isWorkGroupOutputLocationEnforced("enforced"), true);
    assert.equal(await resources.isWorkGroupOutputLocationEnforced("enforced"), true);
    assert.equal(await resources.isWorkGroupOutputLocationEnforced("missing-output"), false);
    assert.equal(await resources.isWorkGroupOutputLocationEnforced("not-enforced"), false);
    await assert.rejects(resources.isWorkGroupOutputLocationEnforced("failed"), (error) => error.code === "ATHENA_WORKGROUP_REQUEST_FAILED");
    await assert.rejects(resources.isWorkGroupOutputLocationEnforced("failed"), (error) => error.code === "ATHENA_WORKGROUP_REQUEST_FAILED");
    assert.equal(calls, 5);
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("reads Glue table locations and distinguishes missing resources from failures", async () => {
  stubAws((command) => {
    assert.ok(command instanceof GetTableCommand);
    assert.deepEqual(command.input, { DatabaseName: "analytics", Name: command.input.Name, CatalogId: "catalog-1" });
    if (command.input.Name === "missing") {
      const error = new Error("missing");
      error.name = "EntityNotFoundException";
      throw error;
    }
    if (command.input.Name === "broken") throw new Error("Glue unavailable");
    if (command.input.Name === "empty") return { Table: { StorageDescriptor: { Location: "" } } };
    return { Table: { StorageDescriptor: { Location: "s3://warehouse/orders/" } } };
  });
  try {
    const resources = new AthenaAwsResources({ region: "us-east-1" });
    assert.equal(await resources.getTableLocation(relation), "s3://warehouse/orders/");
    assert.equal(await resources.getTableLocation({ ...relation, tableName: "empty" }), undefined);
    assert.equal(await resources.getTableLocation({ ...relation, tableName: "missing" }), undefined);
    await assert.rejects(resources.getTableLocation({ ...relation, tableName: "broken" }), (error) => error.code === "ATHENA_GLUE_REQUEST_FAILED");
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("persists Glue descriptions, metadata, and matching column properties", async () => {
  const updates = [];
  stubAws((command) => {
    if (command instanceof GetTableCommand) {
      return {
        Table: {
          Name: "orders",
          Description: "Old description",
          Owner: "dbt",
          UnknownField: "discarded",
          Parameters: { comment: "old", custom: "kept" },
          StorageDescriptor: {
            Columns: [
              { Name: "ID", Comment: "old id" },
              { Name: "Customer", Parameters: { sensitivity: "old" } },
            ],
          },
        },
      };
    }
    if (command instanceof UpdateTableCommand) {
      updates.push(command.input);
      return {};
    }
    throw new Error(`Unexpected Glue command ${command.constructor.name}`);
  });
  try {
    const resources = new AthenaAwsResources({ region: "us-east-1" });
    const description = `\n  ${"界".repeat(700)}  `;
    const missing = await resources.persistTableDocs(relation, {
      description,
      columns: [
        { name: "id", description: "\n identifier \n" },
        { name: "Customer", quote: true, description: "Client", meta: { sensitivity: "high", rank: 2 } },
        { name: "customer", quote: true, description: "Quoted mismatch" },
        { name: "absent", description: "Missing" },
      ],
      tableMetadata: {
        dbt_type: "table",
        nested: { important: true },
        blank: undefined,
        "bad\uD800key": "ignored",
        ["k".repeat(256)]: "ignored",
      },
    });
    assert.deepEqual(missing, ["customer", "absent"]);
    assert.equal(updates.length, 1);
    const update = updates[0];
    assert.equal(update.DatabaseName, "analytics");
    assert.equal(update.CatalogId, "catalog-1");
    assert.equal(update.TableInput.Name, "orders");
    assert.equal(Object.hasOwn(update.TableInput, "UnknownField"), false);
    assert.ok(Buffer.byteLength(update.TableInput.Description, "utf8") <= 2048);
    assert.ok(Buffer.byteLength(update.TableInput.Description, "utf8") > 2040);
    assert.ok(update.TableInput.Description.endsWith("..."));
    assert.equal(update.TableInput.Parameters.comment, update.TableInput.Description);
    assert.equal(update.TableInput.Parameters.custom, "kept");
    assert.equal(update.TableInput.Parameters.dbt_type, "table");
    assert.equal(update.TableInput.Parameters.nested, '{"important":true}');
    assert.equal(Object.hasOwn(update.TableInput.Parameters, "blank"), false);
    assert.equal(update.TableInput.StorageDescriptor.Columns[0].Comment, "identifier");
    assert.equal(update.TableInput.StorageDescriptor.Columns[1].Comment, "Client");
    assert.equal(update.TableInput.StorageDescriptor.Columns[1].Parameters.sensitivity, "high");
    assert.equal(update.TableInput.StorageDescriptor.Columns[1].Parameters.rank, "2");
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("returns missing columns without updating unchanged Glue metadata", async () => {
  let updateCount = 0;
  stubAws((command) => {
    if (command instanceof GetTableCommand) {
      return {
        Table: {
          Name: "orders",
          Description: "current",
          Parameters: { comment: "current", dbt_type: "table" },
          StorageDescriptor: { Columns: [{ Name: "id", Comment: "ID" }] },
        },
      };
    }
    if (command instanceof UpdateTableCommand) updateCount += 1;
    return {};
  });
  try {
    const resources = new AthenaAwsResources({});
    const missing = await resources.persistTableDocs(
      { databaseName: "analytics", tableName: "orders" },
      {
        description: "current",
        columns: [
          { name: "id", description: "ID" },
          { name: "missing", description: "absent" },
        ],
        tableMetadata: { dbt_type: "table" },
      },
    );
    assert.deepEqual(missing, ["missing"]);
    assert.equal(updateCount, 0);
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("reports missing and inaccessible Glue tables while persisting documentation", async () => {
  stubAws((command) => {
    if (command instanceof GetTableCommand && command.input.Name === "missing") {
      const error = new Error("not found");
      error.name = "ResourceNotFoundException";
      throw error;
    }
    if (command instanceof GetTableCommand) throw new Error("permission denied");
    if (command instanceof UpdateTableCommand) throw new Error("update denied");
    return {};
  });
  try {
    const resources = new AthenaAwsResources({});
    await assert.rejects(
      resources.persistTableDocs({ databaseName: "analytics", tableName: "missing" }, { columns: [], tableMetadata: {} }),
      (error) => error.code === "PERSIST_DOCS_RELATION_NOT_FOUND",
    );
    await assert.rejects(
      resources.persistTableDocs({ databaseName: "analytics", tableName: "broken" }, { columns: [], tableMetadata: {} }),
      (error) => error.code === "ATHENA_GLUE_REQUEST_FAILED",
    );
    mock.restoreAll();
    stubAws((command) => {
      if (command instanceof GetTableCommand) return { Table: { Name: "orders", StorageDescriptor: { Columns: [] } } };
      if (command instanceof UpdateTableCommand) throw new Error("update denied");
      return {};
    });
    await assert.rejects(
      resources.persistTableDocs({ databaseName: "analytics", tableName: "orders" }, { description: "new", columns: [], tableMetadata: {} }),
      (error) => error.code === "ATHENA_GLUE_REQUEST_FAILED" && error.message.includes("Could not persist Athena documentation"),
    );
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("validates seed upload locations and options and uploads CSV content", async () => {
  const resources = new AthenaAwsResources({ region: "us-east-1" });
  await assert.rejects(resources.uploadSeedCsv("https://bucket/path", "seed.csv", Buffer.from("a,b\n")), (error) => error.code === "INVALID_S3_LOCATION");
  await assert.rejects(resources.uploadSeedCsv("s3:///path", "seed.csv", Buffer.from("a,b\n")), (error) => error.code === "INVALID_S3_LOCATION");
  await assert.rejects(
    resources.uploadSeedCsv("s3://bucket/path/", "seed.csv", Buffer.from("a,b\n"), { Unsupported: true, Bad: true }),
    (error) => error.code === "INVALID_MODEL_CONFIG" && error.message.includes("Unsupported, Bad"),
  );
  const puts = [];
  stubAws((command) => {
    if (command instanceof PutObjectCommand) {
      puts.push(command.input);
      return { ETag: "etag" };
    }
    throw new Error(`Unexpected S3 command ${command.constructor.name}`);
  });
  try {
    await resources.uploadSeedCsv("s3://bucket/prefix/", "/seed.csv", Buffer.from("id\n1\n"), { ContentEncoding: "gzip" });
    assert.equal(puts.length, 1);
    assert.equal(puts[0].Bucket, "bucket");
    assert.equal(puts[0].Key, "prefix/seed.csv");
    assert.equal(puts[0].ContentType, "text/csv");
    assert.equal(puts[0].ContentEncoding, "gzip");
  } finally {
    resources.close();
    mock.restoreAll();
  }
});

test("wraps S3 upload failures", async () => {
  stubAws((command) => {
    if (command instanceof PutObjectCommand) throw new Error("upload denied");
    return {};
  });
  try {
    const resources = new AthenaAwsResources({});
    await assert.rejects(
      resources.uploadSeedCsv("s3://bucket/path", "seed.csv", Buffer.from("id\n1\n")),
      (error) => error.code === "ATHENA_S3_UPLOAD_FAILED" && error.cause.message === "upload denied",
    );
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("deletes partition objects across S3 pages before removing the Glue partition", async () => {
  const calls = [];
  stubAws((command) => {
    calls.push(command);
    if (command instanceof GetPartitionCommand) return { Partition: { StorageDescriptor: { Location: "s3://bucket/data/" } } };
    if (command instanceof ListObjectsV2Command && command.input.ContinuationToken === undefined) {
      return { Contents: [{ Key: "data/a" }, {}, { Key: "data/b" }], IsTruncated: true, NextContinuationToken: "next" };
    }
    if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: "data/c" }], IsTruncated: false };
    if (command instanceof DeleteObjectsCommand) return {};
    if (command instanceof DeletePartitionCommand) return {};
    throw new Error(`Unexpected AWS command ${command.constructor.name}`);
  });
  try {
    const resources = new AthenaAwsResources({});
    await resources.deletePartition(relation, ["2026-01"]);
    assert.deepEqual(
      calls.map((command) => command.constructor.name),
      ["GetPartitionCommand", "ListObjectsV2Command", "DeleteObjectsCommand", "ListObjectsV2Command", "DeleteObjectsCommand", "DeletePartitionCommand"],
    );
    assert.equal(calls[1].input.Bucket, "bucket");
    assert.equal(calls[1].input.Prefix, "data/");
    assert.equal(calls[3].input.ContinuationToken, "next");
    assert.deepEqual(calls[2].input.Delete.Objects, [{ Key: "data/a" }, { Key: "data/b" }]);
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("skips missing partitions and wraps Glue, S3-list, and S3-delete errors", async () => {
  stubAws((command) => {
    if (command instanceof GetPartitionCommand) {
      const error = new Error("partition missing");
      error.name = "EntityNotFoundException";
      throw error;
    }
    return {};
  });
  try {
    const resources = new AthenaAwsResources({});
    await resources.deletePartition(relation, ["missing"]);
    mock.restoreAll();
    stubAws((command) => {
      if (command instanceof GetPartitionCommand) return { Partition: { StorageDescriptor: { Location: "s3://bucket/data/" } } };
      if (command instanceof ListObjectsV2Command) throw new Error("S3 unavailable");
      return {};
    });
    await assert.rejects(resources.deletePartition(relation, ["broken"]), (error) => error.code === "ATHENA_S3_REQUEST_FAILED");

    mock.restoreAll();
    stubAws((command) => {
      if (command instanceof GetPartitionCommand) return {};
      if (command instanceof DeletePartitionCommand) throw new Error("Glue delete denied");
      return {};
    });
    await assert.rejects(resources.deletePartition(relation, ["broken"]), (error) => error.code === "ATHENA_GLUE_REQUEST_FAILED");

    mock.restoreAll();
    stubAws((command) => {
      if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: "data/a" }] };
      if (command instanceof DeleteObjectsCommand) return { Errors: [{ Key: "data/a", Code: "AccessDenied" }] };
      return {};
    });
    await assert.rejects(
      resources.deleteS3Prefix("s3://bucket/data/"),
      (error) => error.code === "ATHENA_S3_DELETE_FAILED" && error.message.includes("AccessDenied"),
    );

    mock.restoreAll();
    stubAws((command) => {
      if (command instanceof ListObjectsV2Command) throw new Error("list failed");
      return {};
    });
    await assert.rejects(resources.deleteS3Prefix("s3://bucket/data/"), (error) => error.code === "ATHENA_S3_REQUEST_FAILED");
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("wraps Lake Formation client methods and validates database tag settings", async () => {
  const calls = [];
  stubAws((command) => {
    calls.push(command);
    if (command instanceof AddLFTagsToResourceCommand) return {};
    return { LFTagsOnColumns: [], LFTagsOnTable: [] };
  });
  try {
    const resources = new AthenaAwsResources({});
    await resources.applyLakeFormationTags(relation, { enabled: true, tags: { team: "analytics" } }, "models/orders.yml");
    await resources.addLakeFormationDatabaseTags("analytics", { owner: "data" }, "catalog-1");
    assert.ok(calls.some((command) => command instanceof AddLFTagsToResourceCommand));
    assert.ok(calls.some((command) => command.input.Resource?.Database?.Name === "analytics"));
    await assert.rejects(resources.addLakeFormationDatabaseTags("analytics", { owner: 1 }), (error) => error.code === "INVALID_PROFILE");
    resources.close();
  } finally {
    mock.restoreAll();
  }
});

test("protects bucket roots and malformed S3 locations from deletion", async () => {
  const resources = new AthenaAwsResources({});
  stubAws(() => {
    throw new Error("Unexpected AWS request");
  });
  try {
    for (const [location, code] of [
      ["not a URL", "INVALID_S3_LOCATION"],
      ["s3://bucket/", "UNSAFE_S3_DELETE"],
      ["s3://bucket/%ZZ", "INVALID_S3_LOCATION"],
    ]) {
      await assert.rejects(resources.deleteS3Prefix(location), { code });
    }
  } finally {
    resources.close();
    mock.restoreAll();
  }
});

test("reports missing Glue table responses and partition and object request failures", async () => {
  stubAws((command) => {
    if (command instanceof GetTableCommand) return {};
    if (command instanceof GetPartitionCommand) throw new Error("partition unavailable");
    if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: "data/file" }] };
    if (command instanceof DeleteObjectsCommand) throw new Error("delete unavailable");
    throw new Error("Unexpected AWS request");
  });
  const resources = new AthenaAwsResources({});
  try {
    await assert.rejects(resources.persistTableDocs(relation, { columns: [], tableMetadata: {} }), { code: "PERSIST_DOCS_RELATION_NOT_FOUND" });
    await assert.rejects(
      resources.deletePartition(relation, ["2026"]),
      (error) => error.code === "ATHENA_GLUE_REQUEST_FAILED" && error.cause.message === "partition unavailable",
    );
    await assert.rejects(
      resources.deleteS3Prefix("s3://bucket/data"),
      (error) => error.code === "ATHENA_S3_DELETE_FAILED" && error.cause.message === "delete unavailable",
    );
  } finally {
    resources.close();
    mock.restoreAll();
  }
});

test("skips unserializable Glue metadata while preserving valid values", async () => {
  const updates = [];
  stubAws((command) => {
    if (command instanceof GetTableCommand) return { Table: { Name: "orders" } };
    if (command instanceof UpdateTableCommand) updates.push(command.input.TableInput);
    return {};
  });
  const resources = new AthenaAwsResources({});
  const circular = {};
  circular.self = circular;
  try {
    await resources.persistTableDocs(relation, { columns: [], tableMetadata: { circular, valid: "value" } });
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].Parameters, { valid: "value" });
  } finally {
    resources.close();
    mock.restoreAll();
  }
});
