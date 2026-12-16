import assert from "node:assert/strict";
import test from "node:test";
import { resolveDependencies } from "../dist/index.js";

function fixture(rawCode) {
  const model = (name, packageName, extra = {}) => ({
    name,
    packageName,
    uniqueId: `model.${packageName}.${name}`,
    resourceType: "model",
    rawCode: "",
    refs: [],
    sources: [],
    dependsOn: [],
    ...extra,
  });
  const report = model("report", "root", { rawCode, originalFilePath: "models/report.sql" });
  const orders = model("orders", "root");
  const vendor = model("orders", "vendor", { uniqueId: "model.vendor.orders.v2", version: 2, latestVersion: 2 });
  return {
    report,
    orders,
    vendor,
    discovered: {
      project: { config: { name: "root", raw: {} } },
      nodes: [report, orders, vendor],
      sourceDefinitions: new Map([["root.raw.events", { name: "events" }]]),
    },
  };
}

test("resolves public dependency references with packages and versions", () => {
  const { discovered, report, vendor } = fixture(
    "select * from {{ ref('vendor', 'orders', version=2) }} join {{ ref('vendor', 'orders', version=2) }} on true " +
      "join {{ ref('vendor', 'orders', v='2') }} on true join {{ source('raw', 'events') }} on true",
  );
  resolveDependencies(discovered);
  assert.deepEqual(report.refs, [
    ["orders", "vendor", 2],
    ["orders", "vendor", "2"],
  ]);
  assert.deepEqual(report.sources, [["raw", "events"]]);
  assert.deepEqual(report.dependsOn, [vendor.uniqueId, "source.root.raw.events"]);
  resolveDependencies(discovered);
  assert.equal(report.refs.length, 2);
  assert.deepEqual(report.sources, [["raw", "events"]]);
  assert.equal(report.dependsOn.length, 2);
});

test("resolves seed and snapshot references without duplicating sources", () => {
  const { discovered, report, orders } = fixture("{{ ref('customers') }} {{ ref('history') }} {{ source('raw', 'events') }} {{ source('raw', 'events') }}");
  const seed = { ...orders, name: "customers", uniqueId: "seed.root.customers", resourceType: "seed" };
  const snapshot = { ...orders, name: "history", uniqueId: "snapshot.root.history", resourceType: "snapshot" };
  discovered.nodes.push(seed, snapshot);
  resolveDependencies(discovered);
  resolveDependencies(discovered);
  assert.deepEqual(report.refs, [["customers"], ["history"]]);
  assert.deepEqual(report.sources, [["raw", "events"]]);
  assert.deepEqual(report.dependsOn, [seed.uniqueId, snapshot.uniqueId, "source.root.raw.events"]);
});

test("resolves unversioned public dependency references", () => {
  const { discovered, report, orders } = fixture("{{ ref('orders') }}");
  resolveDependencies(discovered);
  assert.deepEqual(report.refs, [["orders"]]);
  assert.deepEqual(report.dependsOn, [orders.uniqueId]);
});

test("resolves the latest version of an unversioned package reference", () => {
  const { discovered, report, vendor } = fixture("{{ ref('vendor', 'orders') }}");
  discovered.nodes.push({ ...vendor, uniqueId: "model.vendor.orders.v1", version: 1 });
  resolveDependencies(discovered);
  assert.deepEqual(report.refs, [["orders", "vendor"]]);
  assert.deepEqual(report.dependsOn, [vendor.uniqueId]);
  vendor.latestVersion = 3;
  discovered.nodes.at(-1).latestVersion = 3;
  assert.throws(() => resolveDependencies(discovered), { code: "REF_NOT_FOUND" });
});

test("resolves explicitly versioned references in the current package", () => {
  const { discovered, report, orders } = fixture("{{ ref('orders', version=1) }} {{ ref('orders', v='2') }} {{ ref('orders') }}");
  Object.assign(orders, { uniqueId: "model.root.orders.v1", version: 1, latestVersion: 2 });
  const latest = { ...orders, uniqueId: "model.root.orders.v2", version: 2 };
  discovered.nodes.push(latest);
  resolveDependencies(discovered);
  assert.deepEqual(report.refs, [["orders", undefined, 1], ["orders", undefined, "2"], ["orders"]]);
  assert.deepEqual(report.dependsOn, [orders.uniqueId, latest.uniqueId]);
});

test("reports missing dependencies with the model path", () => {
  for (const [source, code] of [
    ["{{ ref('missing') }}", "REF_NOT_FOUND"],
    ["{{ ref('vendor', 'orders', version=1) }}", "REF_NOT_FOUND"],
    ["{{ source('raw', 'missing') }}", "SOURCE_NOT_FOUND"],
  ]) {
    const { discovered } = fixture(source);
    assert.throws(
      () => resolveDependencies(discovered),
      (error) => error.code === code && error.filePath === "models/report.sql",
    );
  }
});
