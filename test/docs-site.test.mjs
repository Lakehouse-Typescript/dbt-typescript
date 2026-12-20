import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DbtRunner } from "../dist/cli/runner.js";
import test from "node:test";
import {
  copyDocumentationArtifacts,
  copyProjectAssets,
  documentationHtml,
  docsAppHtml,
  refreshDocumentationAssets,
  serveDocumentation,
  syncDocumentationIndex,
} from "../dist/cli/docs.js";
import { loadProject } from "../dist/config/project.js";
import { TemplateRenderer } from "../dist/compiler/renderer.js";
import { discoverProject } from "../dist/project/discover.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-doc-site-"));
  const write = async (name, content) => {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  try {
    await write("dbt_project.yml", "name: analytics\nversion: '1.0'\nconfig-version: 2\nasset-paths: [assets]\n");
    await write("models/orders.sql", "select 1 as id");
    await write(
      "models/schema.yml",
      "version: 2\nmodels:\n  - name: orders\n    description: 'Orders <safe>'\n    columns:\n      - name: id\n        data_type: integer\n        description: 'Order ID'\n",
    );
    await write("models/overview.md", "{% docs __overview__ %}# Overview\n\n- One\n- Two{% enddocs %}");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    await run({ root, write, project, discovered });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("renders escaped project documentation and the interactive shell", async () =>
  fixture(async ({ project, discovered }) => {
    const html = documentationHtml(project, discovered);
    assert.match(html, /Orders &lt;safe&gt;/);
    assert.match(html, /<h1>Overview<\/h1>/);
    assert.match(html, /<li>One<\/li><li>Two<\/li>/);
    assert.match(html, /<code>id<\/code> <span>integer<\/span>/);
    assert.match(docsAppHtml(project), /assets\/app.js/);
    assert.match(docsAppHtml(project), /analytics documentation/);
  }));

test("links model dependencies in static documentation", () =>
  fixture(async ({ write, project }) => {
    await write("models/report.sql", "select * from {{ ref('orders') }}");
    const discovered = await discoverProject(project, { partialParse: false });
    const report = discovered.nodes.find((node) => node.name === "report");
    new TemplateRenderer({ discovered }).render(report, report.rawCode);
    const html = documentationHtml(project, discovered);
    assert.match(html, /<h3>Dependencies<\/h3><ul><li><a href="#model\.analytics\.orders">model\.analytics\.orders<\/a><\/li><\/ul>/);
  }));

test("renders semantic resources, saved queries and exposure ownership in documentation", async () =>
  fixture(async ({ write, project }) => {
    await write(
      "models/schema.yml",
      JSON.stringify({
        version: 2,
        models: [{ name: "orders" }],
        semantic_models: [
          {
            name: "orders",
            model: "ref('orders')",
            defaults: { agg_time_dimension: "ordered_at" },
            entities: [{ name: "order", type: "primary", expr: "id" }],
            dimensions: [{ name: "ordered_at", type: "time", type_params: { time_granularity: "day" } }],
            measures: [{ name: "order_count", agg: "count", expr: "id" }],
          },
        ],
        metrics: [{ name: "order_count", label: "Orders <count>", type: "simple", type_params: { measure: "order_count" } }],
        saved_queries: [
          {
            name: "orders_by_day",
            label: "Orders by day",
            query_params: { metrics: ["order_count"], group_by: ["order__ordered_at"] },
            exports: [{ name: "daily", config: { export_as: "table" } }],
          },
        ],
        exposures: [
          {
            name: "dashboard",
            type: "dashboard",
            label: "Sales",
            maturity: "high",
            url: "https://example.test/?a=1&b=2",
            owner: { name: "Finance", email: "finance@example.test" },
            depends_on: ["ref('orders')", "metric('order_count')"],
          },
        ],
      }),
    );
    const discovered = await discoverProject(project, { partialParse: false });
    const html = documentationHtml(project, discovered);
    for (const pattern of [
      /semantic model · analytics/,
      /<strong>Entity<\/strong>/,
      /<strong>Dimension<\/strong>/,
      /<strong>Measure<\/strong>/,
      /Orders &lt;count&gt;/,
      /orders_by_day/,
      /finance@example.test/,
      /Maturity: high/,
      /a=1&amp;b=2/,
      /href="#model.analytics.orders"/,
      /<code>daily<\/code> · table/,
    ])
      assert.match(html, pattern);
  }));

test("renders optional documentation metadata and multiple exposure contacts", async () =>
  fixture(async ({ project, discovered }) => {
    discovered.exposures.push({
      uniqueId: "exposure.analytics.sales",
      name: "sales",
      packageName: "analytics",
      type: "dashboard",
      owner: { name: "Sales & Finance", email: ["sales@example.test", "finance@example.test"] },
      description: "First line\nSecond line",
      dependsOn: [],
    });
    discovered.semanticModels.push({
      uniqueId: "semantic_model.analytics.orders",
      name: "orders",
      packageName: "analytics",
      modelName: "orders",
      description: "# Orders\n\n- Current\n- Archived",
      entities: [{ name: "id", type: "primary", description: "Order ID" }],
      dimensions: [],
      measures: [],
      dependsOn: ["model.analytics.orders"],
    });
    discovered.metrics.push({
      uniqueId: "metric.analytics.orders",
      name: "orders",
      packageName: "analytics",
      type: "simple",
      definition: { agg: "count" },
      description: "Order count",
      label: "Orders",
      dependsOn: [],
    });
    discovered.savedQueries.push({
      uniqueId: "saved_query.analytics.daily",
      name: "daily",
      packageName: "analytics",
      label: "Daily orders",
      description: "Daily summary",
      metricNames: ["orders"],
      exports: [{ name: "table", config: {} }],
      dependsOn: [],
    });
    const html = documentationHtml(project, discovered);
    for (const expected of [
      "Sales &amp; Finance",
      "sales@example.test · finance@example.test",
      "First line<br>Second line",
      "<h1>Orders</h1>",
      "Order ID",
      "Aggregation: count",
      "Order count",
      "Daily orders",
      "Daily summary",
      "<code>table</code>",
    ]) {
      assert.ok(html.includes(expected), expected);
    }
  }));

test("renders an empty project and resources with minimal documentation", async () =>
  fixture(async ({ root, write, project }) => {
    await Promise.all(["models/orders.sql", "models/schema.yml", "models/overview.md"].map((file) => rm(path.join(root, file))));
    const empty = documentationHtml(project, await discoverProject(project, { partialParse: false }));
    for (const message of [
      "No documented resources were found.",
      "No semantic models were defined.",
      "No metrics were defined.",
      "No saved queries were defined.",
      "No exposures were defined.",
    ]) {
      assert.ok(empty.includes(message));
    }
    assert.doesNotMatch(empty, /<div class="overview">/);

    await write("models/orders.sql", "select 1 as id");
    await write(
      "models/schema.yml",
      JSON.stringify({
        version: 2,
        models: [{ name: "orders", columns: [{ name: "id" }] }],
        sources: [{ name: "raw", tables: [{ name: "events" }] }],
        exposures: [{ name: "dashboard", type: "dashboard", owner: { name: "Finance" }, depends_on: [] }],
      }),
    );
    const html = documentationHtml(project, await discoverProject(project, { partialParse: false }));
    assert.match(html, /<li><code>id<\/code><\/li>/);
    assert.match(html, /<h2>events<\/h2>/);
    assert.match(html, /<p class="relation">Finance<\/p>/);
    assert.doesNotMatch(html, /Orders &lt;safe&gt;/);
  }));

test("copies project assets and synchronizes documentation artifacts", async () =>
  fixture(async ({ root, write, project }) => {
    await write(".dbtignore", "assets/ignored.txt\n");
    await write("assets/keep.txt", "keep");
    await write("assets/ignored.txt", "ignored");
    await write("assets/nested/file.txt", "nested");
    await symlink(path.join(root, "assets/keep.txt"), path.join(root, "assets/link.txt"));
    const target = path.join(root, "target");
    await copyProjectAssets(project, target);
    assert.equal(await readFile(path.join(target, "assets/keep.txt"), "utf8"), "keep");
    assert.equal(await readFile(path.join(target, "assets/link.txt"), "utf8"), "keep");
    await assert.rejects(stat(path.join(target, "assets/ignored.txt")), { code: "ENOENT" });
    await write("generated/index.html", "index");
    await write("generated/manifest.json", "{}");
    await write("generated/index/part.txt", "part");
    await copyDocumentationArtifacts(path.join(root, "generated"), path.join(root, "output"));
    assert.equal(await readFile(path.join(root, "output/manifest.json"), "utf8"), "{}");
    await syncDocumentationIndex(path.join(root, "output/index"), path.join(root, "output"));
    await syncDocumentationIndex(path.join(root, "output/index"), path.join(root, "other"));
    await syncDocumentationIndex(path.join(root, "output/index"), path.join(root, "output"));
    await syncDocumentationIndex(path.join(root, "output/index/part.txt"), path.join(root, "output"));
    assert.equal(await readFile(path.join(root, "output/index"), "utf8"), "part");
    await refreshDocumentationAssets(path.join(root, "generated"));
    assert.ok((await stat(path.join(root, "generated/assets/app.js"))).isFile());
  }));

test("rejects assets outside the project and recursive targets", async () =>
  fixture(async ({ root, write, project }) => {
    await write("file.txt", "file");
    for (const assetPaths of [[".."], ["."], ["file.txt"], ["assets"]]) {
      if (assetPaths[0] === "assets") await write("assets/file", "x");
      const target = assetPaths[0] === "assets" ? path.join(root, "assets/out") : path.join(root, "target");
      await assert.rejects(
        copyProjectAssets({ ...project, config: { ...project.config, assetPaths } }, target),
        (error) => error.code === "INVALID_ASSET_PATH",
      );
    }
  }));

test("serves files, ranges and errors from generated documentation", async (t) =>
  fixture(async ({ root, write, project, discovered }) => {
    let server;
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (_port, host, callback) {
      server = this;
      return listen.call(this, 0, host, callback);
    });
    t.mock.method(console, "log", () => {});
    let regenerated = 0;
    const dependencies = {
      async regenerate(_options, directory) {
        regenerated++;
        for (const [name, content] of [
          ["index.html", "<h1>Docs</h1>"],
          ["assets/app.js", "abcdef"],
          ["assets/duckdb-browser-mvp.worker.js", "worker"],
          ["assets/duckdb-mvp.wasm", "wasm"],
          ["index/dbt.models.parquet", "parquet"],
        ])
          await write(path.relative(root, path.join(directory, name)), content);
      },
      writeJsonEnabled() {
        return false;
      },
    };
    const options = { project, discovered, args: { port: "12345", host: "127.0.0.1", noOpen: true } };
    await assert.rejects(serveDocumentation({ ...options, args: { port: "0" } }, dependencies), (error) => error.code === "CLI_USAGE");
    try {
      await serveDocumentation(options, dependencies);
      assert.equal(regenerated, 1);
      const url = "http://127.0.0.1:" + server.address().port;
      assert.equal(await (await fetch(url)).text(), "<h1>Docs</h1>");
      const range = await fetch(url + "/assets/app.js", { headers: { range: "bytes=1-3" } });
      assert.equal(range.status, 206);
      assert.equal(await range.text(), "bcd");
      assert.equal((await fetch(url + "/assets/app.js", { method: "HEAD" })).status, 200);
      const suffix = await fetch(url + "/assets/app.js", { headers: { range: "bytes=-2" } });
      assert.equal(suffix.status, 206);
      assert.equal(suffix.headers.get("content-range"), "bytes 4-5/6");
      assert.equal(await suffix.text(), "ef");
      const openRange = await fetch(url + "/assets/app.js", { method: "HEAD", headers: { range: "bytes=2-" } });
      assert.equal(openRange.status, 206);
      assert.equal(openRange.headers.get("content-length"), "4");
      assert.equal(await openRange.text(), "");
      const wasm = await fetch(url + "/assets/duckdb-mvp.wasm");
      assert.equal(wasm.headers.get("content-type"), "application/wasm");
      assert.equal(await wasm.text(), "wasm");
      assert.equal((await fetch(url + "/assets/app.js", { headers: { range: "bytes=99-" } })).status, 416);
      assert.equal((await fetch(url + "/assets/app.js", { headers: { range: "invalid" } })).status, 416);
      assert.equal((await fetch(url + "/assets/app.js", { headers: { range: "bytes=4-2" } })).status, 416);
      assert.equal((await fetch(url + "/%")).status, 400);
      await write(path.join(project.config.targetPath, "assets", "site.css"), "body {}");
      await write(path.join(project.config.targetPath, "data.json"), "{}");
      assert.equal((await fetch(url + "/assets/site.css")).headers.get("content-type"), "text/css; charset=utf-8");
      assert.equal((await fetch(url + "/data.json")).headers.get("content-type"), "application/json; charset=utf-8");
      assert.equal((await fetch(url + "/", { method: "POST" })).status, 405);
      assert.equal((await fetch(url + "/missing")).status, 404);
      assert.equal((await fetch(url + "/..%2Fprivate")).status, 403);
    } finally {
      if (server) await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  }));

test("opens documentation with the platform browser command and reports launch failures", async (t) =>
  fixture(async ({ write, project, discovered }) => {
    let server;
    const listen = Server.prototype.listen;
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const launches = [];
    const warnings = [];
    t.mock.method(Server.prototype, "listen", function (_port, host, callback) {
      server = this;
      return listen.call(this, 0, host, callback);
    });
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", (message) => warnings.push(message));
    t.mock.method(childProcess, "spawn", (command, args, options) => {
      launches.push({ command, args, options });
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit("error", new Error("Browser unavailable")));
      return child;
    });
    syncBuiltinESMExports();
    try {
      const dependencies = {
        async regenerate() {
          for (const name of ["index.html", "assets/app.js", "assets/duckdb-browser-mvp.worker.js", "assets/duckdb-mvp.wasm", "index/dbt.models.parquet"])
            await write("target/" + name, "generated");
        },
        writeJsonEnabled: () => false,
      };
      for (const [osPlatform, command, prefix] of [
        ["linux", "xdg-open", []],
        ["darwin", "open", []],
        ["win32", "rundll32.exe", ["url.dll,FileProtocolHandler"]],
      ]) {
        Object.defineProperty(process, "platform", { ...platform, value: osPlatform });
        await serveDocumentation({ project, discovered, args: { port: "12345", host: "0.0.0.0" } }, dependencies);
        await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        server = undefined;
        const launch = launches.at(-1);
        assert.equal(launch.command, command);
        assert.deepEqual(launch.args, [...prefix, "http://127.0.0.1:12345"]);
        assert.equal(launch.options.detached, true);
      }
      assert.equal(warnings.filter((message) => message.includes("Open this URL")).length, 3);
    } finally {
      if (server?.listening) await new Promise((resolve) => server.close(resolve));
      Object.defineProperty(process, "platform", platform);
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }));

test("renders the static and interactive documentation pages with escaped project content", () => {
  const project = { config: { name: "sales & operations" } };
  const discovered = {
    docs: [{ packageName: "sales & operations", name: "__overview__", contents: "# Welcome" }],
    nodes: [
      {
        resourceType: "model",
        packageName: "sales & operations",
        uniqueId: "model.sales_ops.events",
        name: "events <today>",
        schema: "main",
        alias: "events",
        description: "Customer <events>",
        columns: [{ name: "event_type &", description: "A useful label" }],
        dependsOn: [],
      },
    ],
    sources: [],
    exposures: [],
    semanticModels: [],
    metrics: [],
    savedQueries: [],
  };

  const staticPage = documentationHtml(project, discovered);
  const interactivePage = docsAppHtml(project);
  assert.match(staticPage, /sales &amp; operations documentation/);
  assert.match(staticPage, /events &lt;today&gt;/);
  assert.match(staticPage, /event_type &amp;/);
  assert.match(interactivePage, /<h1 id="project-name">sales &amp; operations<\/h1>/);
});

test("renders optional resource details and escapes documentation content", () => {
  const project = { config: { name: "analytics" } };
  const discovered = {
    docs: [{ packageName: "analytics", name: "__overview__", contents: "# Overview\n\n- First & second\n- Third\n\nLine one\nLine two" }],
    nodes: [
      {
        resourceType: "model",
        packageName: "analytics",
        uniqueId: "model.analytics.orders",
        name: "orders",
        database: "warehouse",
        schema: "sales",
        alias: "orders",
        description: "Orders <daily>",
        columns: [{ name: "id", dataType: "INTEGER", description: "Order ID" }],
        dependsOn: ["source.analytics.raw.orders"],
      },
      {
        resourceType: "model",
        packageName: "analytics",
        uniqueId: "model.analytics.empty",
        name: "empty",
        schema: "sales",
        alias: "empty",
        columns: [],
        dependsOn: [],
      },
    ],
    sources: [
      {
        resourceType: "source",
        packageName: "analytics",
        uniqueId: "source.analytics.raw.orders",
        name: "orders",
        schema: "raw",
        alias: "orders",
        columns: [],
      },
    ],
    exposures: [
      {
        uniqueId: "exposure.analytics.dashboard",
        type: "dashboard",
        packageName: "analytics",
        name: "dashboard",
        owner: { name: "Finance", email: ["a@example.com", "b@example.com"] },
        label: "Sales & trends",
        maturity: "high",
        url: "https://example.com",
        description: "Dashboard details",
        dependsOn: ["model.analytics.orders"],
      },
      { uniqueId: "exposure.analytics.draft", type: "analysis", packageName: "analytics", name: "draft", owner: {}, dependsOn: [] },
    ],
    semanticModels: [
      {
        uniqueId: "semantic_model.analytics.orders",
        packageName: "analytics",
        name: "orders",
        modelName: "orders",
        description: "Order semantics",
        entities: [{ name: "order", type: "primary" }],
        dimensions: [{ name: "status", type: "categorical", description: "Status & state" }],
        measures: [{ name: "total" }],
        dependsOn: ["model.analytics.orders"],
      },
    ],
    metrics: [
      {
        uniqueId: "metric.analytics.total",
        packageName: "analytics",
        name: "total",
        type: "simple",
        definition: { agg: "sum" },
        label: "Total sales",
        description: "Sales total",
        dependsOn: ["semantic_model.analytics.orders"],
      },
      { uniqueId: "metric.analytics.count", packageName: "analytics", name: "count", type: "simple", definition: {}, dependsOn: [] },
    ],
    savedQueries: [
      {
        uniqueId: "saved_query.analytics.sales",
        packageName: "analytics",
        name: "sales",
        label: "Sales report",
        description: "Daily report",
        metricNames: ["total"],
        exports: [
          { name: "sales_table", config: { export_as: "table" } },
          { name: "sales_view", config: {} },
        ],
        dependsOn: ["metric.analytics.total"],
      },
      { uniqueId: "saved_query.analytics.empty", packageName: "analytics", name: "empty", metricNames: [], exports: [], dependsOn: [] },
    ],
  };
  const html = documentationHtml(project, discovered);
  for (const fragment of [
    "<h1>Overview</h1>",
    "<ul><li>First &amp; second</li><li>Third</li></ul>",
    "<p>Line one<br>Line two</p>",
    "warehouse.sales.orders",
    "<span>INTEGER</span>",
    "Orders &lt;daily&gt;",
    'href="#source.analytics.raw.orders"',
    "Finance · a@example.com · b@example.com",
    "Sales &amp; trends",
    "Maturity: high",
    "Status &amp; state",
    "Aggregation: sum",
    "<li><code>sales_table</code> · table</li><li><code>sales_view</code></li>",
    'href="#metric.analytics.total"',
  ])
    assert.ok(html.includes(fragment), fragment);
  assert.match(html, /<article id="model\.analytics\.empty">[\s\S]*?<\/article>/);
});

test("copies documentation artifacts and synchronizes an index from inside its target", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-docs-site-test-"));
  try {
    const source = path.join(root, "source");
    const target = path.join(root, "target");
    await mkdir(path.join(source, "assets"), { recursive: true });
    await mkdir(path.join(source, "index"), { recursive: true });
    await writeFile(path.join(source, "index.html"), "<h1>Project</h1>");
    await writeFile(path.join(source, "catalog.json"), "{}");
    await writeFile(path.join(source, "manifest.json"), "{}");
    await writeFile(path.join(source, "assets", "app.js"), "export {};");
    await writeFile(path.join(source, "index", "dbt.models.parquet"), "catalog");

    await copyDocumentationArtifacts(source, target, false);
    await assert.rejects(readFile(path.join(target, "manifest.json")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(target, "assets", "app.js"), "utf8"), "export {};");
    assert.equal(await readFile(path.join(target, "index", "dbt.models.parquet"), "utf8"), "catalog");

    await copyDocumentationArtifacts(source, target, true);
    assert.equal(await readFile(path.join(target, "manifest.json"), "utf8"), "{}");

    const nestedSource = path.join(target, "index", "generated");
    await mkdir(nestedSource, { recursive: true });
    await writeFile(path.join(nestedSource, "dbt.models.parquet"), "updated catalog");
    await syncDocumentationIndex(nestedSource, target);
    assert.equal(await readFile(path.join(target, "index", "dbt.models.parquet"), "utf8"), "updated catalog");
    assert.deepEqual(await readdir(target), ["assets", "catalog.json", "index", "index.html", "manifest.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("regenerates and serves documentation without a warehouse profile", async (t) =>
  fixture(async ({ root }) => {
    let server;
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (_port, host, callback) {
      server = this;
      return listen.call(this, 0, host, callback);
    });
    t.mock.method(console, "log", () => {});
    try {
      const result = await new DbtRunner().invoke(["docs", "serve", "--no-open", "--port", "12345"], {
        projectDirectory: root,
        profilesDirectory: path.join(root, "missing-profiles"),
        sendAnonymousUsageStats: false,
      });
      assert.equal(result.exitCode, 0, result.exception?.message);
      const target = path.join(root, "target");
      const manifest = JSON.parse(await readFile(path.join(target, "manifest.json"), "utf8"));
      assert.ok(manifest.nodes["model.analytics.orders"]);
      const response = await fetch(`http://127.0.0.1:${server.address().port}/index/dbt.models.parquet`);
      assert.equal(response.status, 200);
      assert.ok((await response.arrayBuffer()).byteLength > 0);
    } finally {
      if (server?.listening) await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  }));

test("generates and serves a documentation site from a temporary DuckDB project", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-docs-generate-e2e-"));
  const projectDirectory = path.join(root, "project");
  const profilesDirectory = path.join(root, "profiles");
  try {
    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await mkdir(profilesDirectory, { recursive: true });
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      ["name: docs_site_e2e", "version: '1.0.0'", "config-version: 2", "profile: docs_site_e2e"].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "models", "events.sql"), "select 1 as event_id");
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      ["docs_site_e2e:", "  target: dev", "  outputs:", "    dev:", "      type: duckdb", "      path: ./warehouse.duckdb", "      schema: main"].join("\n"),
    );

    const result = await new DbtRunner().invoke(["docs", "generate"], { projectDirectory, profilesDirectory });
    assert.equal(result.exitCode, 0, result.exception?.message);
    const index = await readFile(path.join(projectDirectory, "target", "index.html"), "utf8");
    assert.match(index, /docs_site_e2e documentation/);
    assert.match(index, /id="graph-tab"/);
    assert.ok((await readFile(path.join(projectDirectory, "target", "assets", "app.js"), "utf8")).includes("graph"));
    assert.ok((await readFile(path.join(projectDirectory, "target", "index", "dbt.models.parquet"))).length > 0);

    await rm(path.join(projectDirectory, "target"), { recursive: true, force: true });
    let server;
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (_port, host, callback) {
      server = this;
      return listen.call(this, 0, host, callback);
    });
    try {
      const served = await new DbtRunner().invoke(["docs", "serve", "--no-open", "--port", "12345"], { projectDirectory, profilesDirectory });
      assert.equal(served.exitCode, 0, served.exception?.message);
      const response = await fetch(`http://127.0.0.1:${server.address().port}/index/dbt.models.parquet`);
      assert.equal(response.status, 200);
      assert.ok((await response.arrayBuffer()).byteLength > 0);
    } finally {
      if (server) await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reuses current documentation and regenerates when the manifest is newer", async (t) =>
  fixture(async ({ root, write, project, discovered }) => {
    const directory = path.join(root, project.config.targetPath);
    for (const [name, content] of [
      ["index.html", "current"],
      ["manifest.json", "{}"],
      ["assets/app.js", "app"],
      ["assets/duckdb-browser-mvp.worker.js", "worker"],
      ["assets/duckdb-mvp.wasm", "wasm"],
      ["index/dbt.models.parquet", "index"],
    ])
      await write(path.relative(root, path.join(directory, name)), content);
    const { utimes } = await import("node:fs/promises");
    const old = new Date("2025-01-01T00:00:00Z");
    const newer = new Date("2025-01-02T00:00:00Z");
    await utimes(path.join(directory, "index.html"), newer, newer);
    await utimes(path.join(directory, "manifest.json"), old, old);
    let server;
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (_port, host, callback) {
      server = this;
      return listen.call(this, 0, host, callback);
    });
    t.mock.method(console, "log", () => {});
    let generated = 0;
    const dependencies = {
      regenerate: async () => {
        generated++;
      },
      writeJsonEnabled: () => true,
    };
    const options = { project, discovered, args: { port: "12345", host: "127.0.0.1", noOpen: true } };
    const close = () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    try {
      await serveDocumentation(options, dependencies);
      assert.equal(generated, 0);
      await close();
      await utimes(path.join(directory, "manifest.json"), newer, newer);
      await utimes(path.join(directory, "index.html"), old, old);
      await serveDocumentation({ ...options, args: { ...options.args, outputDirectory: "published" } }, dependencies);
      assert.equal(generated, 1);
      assert.equal(await readFile(path.join(root, "published", "index.html"), "utf8"), "current");
      assert.equal((await fetch("http://127.0.0.1:" + server.address().port + "/assets")).status, 404);
    } finally {
      if (server?.listening) await close();
    }
  }));

test("resolves documentation server settings from environment and command options", async (t) =>
  fixture(async ({ root, write, project, discovered }) => {
    const keys = ["DBT_DOCS_PORT", "DBT_DOCS_HOST", "DBT_DOCS_TARGET_PATH"];
    const previous = keys.map((key) => process.env[key]);
    const listen = Server.prototype.listen;
    const launches = [];
    const messages = [];
    let server;
    t.mock.method(Server.prototype, "listen", function (port, host, callback) {
      launches.push({ port, host });
      server = this;
      return listen.call(this, 0, "127.0.0.1", callback);
    });
    t.mock.method(console, "log", (message) => messages.push(message));
    const close = () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    const generated = [];
    const dependencies = {
      async regenerate(_options, directory) {
        generated.push(directory);
        for (const name of ["index.html", "assets/app.js", "assets/duckdb-browser-mvp.worker.js", "assets/duckdb-mvp.wasm", "index/dbt.models.parquet"]) {
          await write(path.relative(root, path.join(directory, name)), "generated");
        }
      },
      writeJsonEnabled: () => false,
    };
    Object.assign(process.env, { DBT_DOCS_PORT: "24680", DBT_DOCS_HOST: "::", DBT_DOCS_TARGET_PATH: "env-target" });
    try {
      await serveDocumentation({ project, discovered, args: { noOpen: true } }, dependencies);
      await close();
      await serveDocumentation({ project, discovered, args: { port: "34567", host: "::1", targetPath: "flag-target", noOpen: true } }, dependencies);
      await close();
      assert.deepEqual(launches, [
        { port: 24680, host: "::" },
        { port: 34567, host: "::1" },
      ]);
      assert.deepEqual(generated, [path.join(root, "env-target"), path.join(root, "flag-target")]);
      assert.deepEqual(messages, ["Serving documentation at http://[::1]:24680", "Serving documentation at http://[::1]:34567"]);
    } finally {
      if (server?.listening) await close();
      for (const [index, key] of keys.entries()) {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      }
    }
  }));

test("surfaces filesystem errors while checking documentation artifacts", { skip: process.platform === "win32" }, async () =>
  fixture(async ({ root, write, project, discovered }) => {
    let regenerated = 0;
    const dependencies = {
      async regenerate() {
        regenerated++;
      },
      writeJsonEnabled: () => false,
    };
    for (const [targetPath, failingFile] of [
      ["index-error", "index.html"],
      ["manifest-error", "manifest.json"],
      ["asset-error", "assets/app.js"],
    ]) {
      if (failingFile !== "index.html") await write(`${targetPath}/index.html`, "current");
      const link = path.join(root, targetPath, failingFile);
      await mkdir(path.dirname(link), { recursive: true });
      await symlink(path.basename(link), link);
      await assert.rejects(serveDocumentation({ project, discovered, args: { targetPath, noOpen: true } }, dependencies), { code: "ELOOP" });
    }
    assert.equal(regenerated, 0);
    await assert.rejects(copyDocumentationArtifacts(path.join(root, "index-error"), path.join(root, "published")), { code: "ELOOP" });
  }),
);
