import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ADBC_ADAPTER_TYPES,
  configureAdapterProjectFlags,
  createAdapterForProfile,
  findAdapterProfileTemplateFile,
  registerAdapter,
} from "../dist/adapter/registry.js";

const methods = [
  "connect",
  "close",
  "execute",
  "quote",
  "renderRelation",
  "relationExists",
  "getRelationMetadata",
  "getColumnsInRelation",
  "createSchema",
  "dropSchema",
  "dropRelation",
  "renameRelation",
  "expandTargetColumnTypes",
  "createModel",
  "createSnapshot",
  "loadSeed",
];
const adapter = (type) => ({ type, ...Object.fromEntries(methods.map((name) => [name, () => {}])) });
const profile = (adapterType, target = {}) => ({ adapterType, target });

test("registers factories and validates their instances and flags", async () => {
  assert.throws(() => registerAdapter("bad-type", () => {}), { code: "INVALID_ADAPTER_TYPE" });
  assert.throws(() => registerAdapter("invalid", null), { code: "INVALID_ADAPTER_FACTORY" });
  const instance = adapter("custom");
  instance.setProjectFlags = (...flags) => {
    instance.flags = flags;
  };
  registerAdapter(" Custom ", () => instance);
  assert.throws(() => registerAdapter("custom", () => instance), { code: "ADAPTER_ALREADY_REGISTERED" });
  const project = { config: { raw: { flags: { feature: true } } } };
  assert.equal(await createAdapterForProfile(profile("custom"), { project, userSettingsFlags: { other: true } }), instance);
  assert.deepEqual(instance.flags, [{ feature: true }, { other: true }]);
  configureAdapterProjectFlags(instance, { config: { raw: { flags: [] } } });
  assert.deepEqual(instance.flags, [{}, undefined]);
  registerAdapter("custom", () => null, { replace: true });
  await assert.rejects(createAdapterForProfile(profile("custom")), { code: "INVALID_ADAPTER" });
  registerAdapter("custom", () => ({ type: "custom" }), { replace: true });
  await assert.rejects(createAdapterForProfile(profile("custom")), /does not implement connect/);
});

test("loads external adapter packages and finds their profile templates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-package-"));
  const saved = process.env.DBT_ADAPTER_PACKAGE;
  delete process.env.DBT_ADAPTER_PACKAGE;
  try {
    const packageDir = path.join(root, "node_modules", "dbt-ts-adapter-example");
    const templateDir = path.join(packageDir, "dbt", "include", "example");
    await mkdir(templateDir, { recursive: true });
    await writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: "dbt-ts-adapter-example", main: "index.cjs" }));
    await writeFile(path.join(templateDir, "profile_template.yml"), "fixed: {type: example}\n");
    const source = "exports.createAdapter = () => ({type:'example', ...Object.fromEntries(" + JSON.stringify(methods) + ".map(name => [name, () => {}]))});";
    await writeFile(path.join(packageDir, "index.cjs"), source);
    assert.equal(await findAdapterProfileTemplateFile("example", root), path.join(templateDir, "profile_template.yml"));
    assert.equal((await createAdapterForProfile(profile("example"), { baseDirectory: root })).type, "example");
    assert.equal(await createAdapterForProfile(profile("missing"), { baseDirectory: root }), undefined);
    assert.equal(await findAdapterProfileTemplateFile("missing", root), undefined);
    const badDir = path.join(root, "node_modules", "dbt-ts-adapter-bad");
    await mkdir(badDir);
    await writeFile(path.join(badDir, "package.json"), JSON.stringify({ name: "dbt-ts-adapter-bad", main: "index.cjs" }));
    await writeFile(path.join(badDir, "index.cjs"), "exports.other = 1;");
    await assert.rejects(createAdapterForProfile(profile("bad"), { baseDirectory: root }), { code: "INVALID_ADAPTER_PACKAGE" });
  } finally {
    if (saved === undefined) delete process.env.DBT_ADAPTER_PACKAGE;
    else process.env.DBT_ADAPTER_PACKAGE = saved;
    await rm(root, { recursive: true, force: true });
  }
});

test("creates every built-in adapter without opening a connection", async () => {
  for (const type of ["duckdb", "postgres", "salesforce", ...ADBC_ADAPTER_TYPES]) {
    const instance = await createAdapterForProfile(profile(type));
    assert.equal(instance.type, type);
    for (const method of methods) assert.equal(typeof instance[method], "function", type + "." + method);
  }
});

test("resolves package overrides and missing profile templates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-override-"));
  const previous = process.env.DBT_ADAPTER_PACKAGE;
  delete process.env.DBT_ADAPTER_PACKAGE;
  try {
    const directory = path.join(root, "node_modules", "custom-adapter");
    await mkdir(path.join(directory, "lib"), { recursive: true });
    await writeFile(path.join(directory, "package.json"), JSON.stringify({ name: "custom-adapter", main: "lib/index.cjs" }));
    await writeFile(
      path.join(directory, "lib", "index.cjs"),
      "module.exports = () => ({type:'example', ...Object.fromEntries(" + JSON.stringify(methods) + ".map(name => [name, () => {}]))});",
    );
    const instance = await createAdapterForProfile(profile("example", { adapter_package: "custom-adapter" }), { baseDirectory: root });
    assert.equal(instance.type, "example");
    process.env.DBT_ADAPTER_PACKAGE = "custom-adapter";
    assert.equal(await findAdapterProfileTemplateFile("example", root), undefined);
  } finally {
    if (previous === undefined) delete process.env.DBT_ADAPTER_PACKAGE;
    else process.env.DBT_ADAPTER_PACKAGE = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("reports broken adapter dependencies and invalid adapter identities", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-adapter-errors-"));
  try {
    const writePackage = async (name, manifest, source) => {
      const directory = path.join(root, "node_modules", name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "package.json"), JSON.stringify({ name, type: "module", ...manifest }));
      await writeFile(path.join(directory, "index.mjs"), source);
    };
    await writePackage("dbt-ts-adapter-broken", { main: "index.mjs" }, "import 'uninstalled-adapter-dependency'; export const createAdapter = () => null;");
    await assert.rejects(createAdapterForProfile(profile("broken"), { baseDirectory: root }), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    await writePackage("dbt-ts-adapter-private", { exports: { "./other": "./index.mjs" } }, "export const createAdapter = () => null;");
    await assert.rejects(createAdapterForProfile(profile("private"), { baseDirectory: root }), {
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    });
    registerAdapter("wrongidentity", () => adapter("different"));
    await assert.rejects(createAdapterForProfile(profile("wrongidentity")), { code: "INVALID_ADAPTER" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
