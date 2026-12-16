import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { buildStateSelectorNodeData } from "../dist/project/state-hash.js";

async function withProject(action) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-hash-"));
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    await mkdir(path.join(root, "seeds"), { recursive: true });
    await mkdir(path.join(root, "macros"), { recursive: true });
    await writeFile(
      path.join(root, "dbt_project.yml"),
      ["name: state_hash", "version: '1.0.0'", "config-version: 2", "model-paths: [models]", "seed-paths: [seeds]", "macro-paths: [macros]"].join("\n"),
    );
    await writeFile(path.join(root, "models", "orders.sql"), "select {{ double_value(2) }} as id\n");
    await writeFile(
      path.join(root, "models", "schema.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    description: Order relation",
        "    config:",
        "      materialized: table",
        "      persist_docs:",
        "        relation: true",
        "        columns: true",
        "      contract:",
        "        enforced: true",
        "    columns:",
        "      - name: id",
        "        data_type: integer",
        "        description: Order identifier",
      ].join("\n"),
    );
    await writeFile(path.join(root, "seeds", "customers.csv"), "id,name\n1,Ada\n");
    await writeFile(
      path.join(root, "macros", "values.sql"),
      ["{% macro double_value(value) %}{{ add_one(value) + add_one(value) }}{% endmacro %}", "{% macro add_one(value) %}{{ value + 1 }}{% endmacro %}"].join(
        "\n",
      ),
    );
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await action({ root, discovered });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("builds state hashes for models, macros, contracts, docs, and seed contents", async () => {
  await withProject(async ({ discovered }) => {
    discovered.nodes.find((node) => node.resourceType === "model").database = "state_hash";
    const nodes = await buildStateSelectorNodeData(discovered);
    assert.equal(nodes.length, 2);
    const model = nodes.find((node) => node.node_unique_id === "model.state_hash.orders");
    const seed = nodes.find((node) => node.node_unique_id === "seed.state_hash.customers");
    assert.ok(model);
    assert.ok(seed);
    assert.match(model.node_hash, /^[a-f0-9]{32}$/);
    assert.match(model.node_body_hash, /^[a-f0-9]{32}$/);
    assert.match(model.node_configs_hash, /^[a-f0-9]{32}$/);
    assert.match(model.node_persisted_descriptions_hash, /^[a-f0-9]{32}$/);
    assert.match(model.node_macros_hash, /^[a-f0-9]{32}$/);
    assert.match(model.node_contract_hash, /^[a-f0-9]{32}$/);
    assert.equal(model.node_database_representation, "state_hash.main.orders");
    assert.match(seed.node_hash, /^[a-f0-9]{32}$/);
    assert.equal(seed.node_hash, seed.node_body_hash);
  });
});

test("filters requested state hashes and reflects source code changes", async () => {
  await withProject(async ({ discovered }) => {
    const baseline = await buildStateSelectorNodeData(discovered);
    const modelId = "model.state_hash.orders";
    const seedId = "seed.state_hash.customers";
    const onlySeed = await buildStateSelectorNodeData(discovered, new Set([seedId]));
    assert.deepEqual(
      onlySeed.map((node) => node.node_unique_id),
      [seedId],
    );
    assert.deepEqual(await buildStateSelectorNodeData(discovered, new Set(["model.missing.unknown"])), []);

    const discoveredModel = discovered.nodes.find((node) => node.uniqueId === modelId);
    discoveredModel.rawCode += "select 99 as changed\n";
    const changed = await buildStateSelectorNodeData(discovered, new Set([modelId]));
    assert.notEqual(changed[0].node_body_hash, baseline.find((node) => node.node_unique_id === modelId).node_body_hash);
    assert.equal(changed.length, 1);
  });
});

test("reports a missing seed file with its resolved path", async () => {
  await withProject(async ({ discovered }) => {
    const seed = discovered.nodes.find((node) => node.resourceType === "seed");
    seed.originalFilePath = "seeds/missing.csv";
    await assert.rejects(
      buildStateSelectorNodeData(discovered),
      (error) => error.code === "STATE_HASH_FILE_READ_FAILED" && error.filePath.endsWith("seeds/missing.csv"),
    );
  });
});

test("matches Python JSON hashing for escaped text and numeric metadata", async () => {
  await withProject(async ({ discovered }) => {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    model.unrenderedConfig = {
      meta: {
        text: 'quote " slash \\ controls \b\f\n\r\t\x01 café 🧊',
        nums: [0, -0, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN],
        empty: null,
      },
    };
    const [result] = await buildStateSelectorNodeData(discovered, new Set([model.uniqueId]));
    assert.equal(result.node_configs_hash, "ba8884a6567c88c657f23a7480b1cff4");
  });
});

test("tracks contract and persisted description changes independently", async () => {
  await withProject(async ({ discovered }) => {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    model.unrenderedConfig = undefined;
    const read = async () => (await buildStateSelectorNodeData(discovered, new Set([model.uniqueId])))[0];
    const initial = await read();
    model.description = "Updated order relation";
    const description = await read();
    assert.notEqual(description.node_persisted_descriptions_hash, initial.node_persisted_descriptions_hash);
    assert.equal(description.node_contract_hash, initial.node_contract_hash);
    model.config.contract = { enforced: true, checksum: "provided-checksum" };
    const provided = await read();
    assert.notEqual(provided.node_contract_hash, description.node_contract_hash);
    model.config.contract = { enforced: true, checksum: { checksum: "provided-checksum" } };
    assert.notEqual((await read()).node_contract_hash, provided.node_contract_hash);
    model.config.contract = { enforced: false };
    model.config.persistDocs = { relation: false, columns: false };
    const disabled = await read();
    assert.equal(disabled.node_persisted_descriptions_hash, undefined);
    assert.notEqual(disabled.node_contract_hash, initial.node_contract_hash);
  });
});

test("hashes contract columns consistently across declaration order", () =>
  withProject(async ({ discovered }) => {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    model.columns.push({ name: "amount", dataType: "decimal", description: "Amount" });
    const read = async () => (await buildStateSelectorNodeData(discovered, new Set([model.uniqueId])))[0].node_contract_hash;
    const original = await read();
    model.columns.reverse();
    assert.equal(await read(), original);
    model.columns[0].dataType = "double";
    assert.notEqual(await read(), original);
  }));

test("hashes incomplete models and resources without a source file", () =>
  withProject(async ({ discovered }) => {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    model.rawCode = "";
    model.unrenderedConfig = undefined;
    model.config = {
      materialized: "view",
      contract: { enforced: true },
      persistDocs: { relation: true, columns: true },
      meta: { optional: [undefined] },
    };
    model.description = undefined;
    model.columns = [];
    model.access = 1;
    model.deprecationDate = 1;

    const seed = discovered.nodes.find((node) => node.resourceType === "seed");
    seed.originalFilePath = undefined;
    seed.path = undefined;

    const data = await buildStateSelectorNodeData(discovered);
    const modelData = data.find((node) => node.node_unique_id === model.uniqueId);
    const seedData = data.find((node) => node.node_unique_id === seed.uniqueId);
    assert.ok(modelData);
    assert.equal(modelData.node_body_hash, undefined);
    assert.ok(modelData.node_configs_hash);
    assert.ok(modelData.node_persisted_descriptions_hash);
    assert.ok(modelData.node_contract_hash);
    assert.equal(modelData.node_database_representation, undefined);
    assert.ok(seedData);
    assert.equal(seedData.node_body_hash, undefined);
    assert.equal(seedData.node_hash, "");
  }));
