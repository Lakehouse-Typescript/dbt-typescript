import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setImmediate as tick } from "node:timers/promises";

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.style = {};
    this.className = "";
    this.textContent = "";
    this.clientWidth = 900;
    this.clientHeight = 600;
    this.classList = {
      add: (name) => {
        this.className += ` ${name}`;
      },
      toggle: (name, enabled) => {
        this.attributes[`class:${name}`] = enabled;
      },
    };
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  toggleAttribute(name, enabled) {
    this.attributes[name] = enabled;
  }
  addEventListener(name, callback) {
    this.listeners[name] = callback;
  }
  dispatch(name, event = {}) {
    this.listeners[name]?.(event);
  }
  querySelector(selector) {
    return this.find((node) => selector === ".lineage-canvas" && node.className === "lineage-canvas");
  }
  find(predicate) {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const found = child.find?.(predicate);
      if (found) return found;
    }
    return null;
  }
  content() {
    return this.textContent + this.children.map((child) => child.content?.() ?? "").join(" ");
  }
}
class HTMLInputElement extends Element {}
class HTMLButtonElement extends Element {}
class HTMLScriptElement extends Element {}

async function until(predicate) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail("Browser view did not reach the expected state");
}
const startupMode = ["download", "connection", "empty"].includes(process.argv[2]) ? process.argv[2] : undefined;

test("loads documentation, filters resources, and navigates lineage", { skip: startupMode !== undefined }, async () => {
  const ids = ["resources", "filters", "details", "graph", "details-tab", "graph-tab", "status", "search", "project-name", "result-count"];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
  elements.search = new HTMLInputElement("input");
  elements.search.value = "";
  elements["graph-tab"] = new HTMLButtonElement("button");
  const rows = [
    {
      unique_id: "model.demo.orders",
      name: "orders",
      description: "# Orders\n\n- First\n- Second",
      schema_name: "main",
      alias: "orders",
      package_name: "demo",
      tags: ["sales", "daily"],
      raw_code: "select 1",
    },
    {
      unique_id: "model.demo.report",
      name: "report",
      description: "Daily report",
      database_name: "warehouse",
      schema_name: "sales",
      identifier: "report",
      original_file_path: "models/report.sql",
      materialized: "view",
      group: "finance",
      owner_name: "Finance",
      owner_email: ["finance@example.test"],
      url: "https://example.test/report",
    },
  ];
  const queries = [];
  const registered = [];
  let failDetails = false;
  let failGraph = false;
  let emptyDetails = false;
  class Database {
    async instantiate(url) {
      assert.match(url, /duckdb-mvp.wasm$/);
    }
    async connect() {
      return {
        query: async (sql) => {
          queries.push(sql);
          let result = [];
          if (sql.startsWith("DESCRIBE"))
            result = ["unique_id", "name", "description", "schema_name", "alias", "content"].map((column_name) => ({ column_name }));
          else if (sql.includes("dbt.project.parquet")) result = [{ project_name: "demo" }];
          else if (sql.includes("dbt.docs_blocks.parquet")) result = [{ content: "# Overview\n\nProject details" }];
          else if (sql.includes("dbt.models.parquet")) {
            if (failDetails && sql.includes("WHERE unique_id")) throw new Error("details unavailable");
            result = sql.includes("WHERE unique_id") ? (emptyDetails ? [] : rows.filter((row) => sql.includes(row.unique_id))) : rows;
          } else if (sql.includes("dbt.sources.parquet")) {
            result = [{ unique_id: "source.demo.raw.orders", name: "raw_orders", relation_name: "raw.orders" }];
          } else if (sql.includes("dbt.node_columns.parquet"))
            result = [
              { column_name: "id", data_type: "INT", description: "Key" },
              { column_name: "amount", data_type_actual: "DECIMAL", comment: "Amount" },
              { column_name: "status", data_type_inferred: "VARCHAR" },
              { column_name: "date", data_type_declared: "DATE" },
            ];
          else if (sql.includes("dbt.edges.parquet")) {
            if (failGraph && !sql.includes("WHERE")) throw new Error("graph unavailable");
            result = [
              { parent_unique_id: rows[0].unique_id, child_unique_id: rows[1].unique_id },
              { parent_unique_id: rows[0].unique_id, child_unique_id: rows[1].unique_id },
              { parent_unique_id: "source.demo.raw.orders", child_unique_id: rows[1].unique_id },
              { parent_unique_id: rows[1].unique_id, child_unique_id: rows[1].unique_id },
              { parent_unique_id: "missing", child_unique_id: rows[1].unique_id },
              { parent_unique_id: "missing", child_unique_id: rows[0].unique_id },
            ];
          } else if (sql.includes("dbt.column_lineage.parquet")) result = [{ parent_column_name: "id", child_column_name: "id" }];
          return { toArray: () => result };
        },
      };
    }
    async registerFileURL(name, url) {
      registered.push([name, url]);
    }
  }
  const globals = {
    document: {
      currentScript: null,
      title: "",
      getElementById: (id) => elements[id],
      createElement: (tag) => new Element(tag),
      createElementNS: (_ns, tag) => new Element(tag),
      createTextNode: (text) => ({ textContent: text }),
    },
    window: { location: { href: "https://docs.example.test/index.html" } },
    Worker: class {},
    HTMLInputElement,
    HTMLButtonElement,
    HTMLScriptElement,
    __docsTestDatabase: Database,
  };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const mockModule = "export const DuckDBDataProtocol = { HTTP: 1 }; export class ConsoleLogger {} export const AsyncDuckDB = globalThis.__docsTestDatabase;";
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@duckdb/duckdb-wasm" && context.parentURL?.includes("/project/docs-browser.js")) {
        return { url: `data:text/javascript,${encodeURIComponent(mockModule)}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    await import("../dist/project/docs-browser.js");
    await until(() => elements.status.textContent === "3 resources indexed");
    assert.equal(document.title, "demo documentation");
    assert.match(elements.details.content(), /Overview/);
    assert.equal(elements["result-count"].textContent, "3 resources");
    elements.filters.find((node) => node.textContent === "source").dispatch("click");
    assert.equal(elements["result-count"].textContent, "1 resources");
    elements.filters.find((node) => node.textContent === "All resources").dispatch("click");
    assert.ok(registered.some(([name, url]) => name === "dbt.models.parquet" && url.includes("/index/")));
    elements.search.value = "model.demo.orders";
    elements.search.dispatch("input");
    assert.equal(elements["result-count"].textContent, "1 resources");
    elements.resources.children[0].dispatch("click");
    await until(() => elements.details.content().includes("Column lineage"));
    assert.match(elements.details.content(), /Columns.*Key.*Lineage.*Downstream/s);
    assert.match(elements.details.content(), /select 1/);
    assert.match(elements.details.content(), /sales, daily/);
    const missing = elements.details.find((node) => node.className === "related-link" && node.textContent === "missing");
    assert.equal(missing.disabled, true);
    elements.details.find((node) => node.className === "related-link" && node.textContent === "report").dispatch("click");
    await until(() => elements.details.content().includes("Daily report") && elements.status.textContent === "3 resources indexed");
    assert.match(elements.details.content(), /warehouse.sales.report/);
    assert.match(elements.details.content(), /Materialization.*view.*Group.*finance.*Owner.*Finance.*finance@example.test/s);
    assert.match(elements.details.content(), /amount.*DECIMAL.*Amount.*status.*VARCHAR.*date.*DATE/s);
    elements.details.find((node) => node.className === "related-link" && node.textContent === "orders").dispatch("click");
    await until(() => elements.details.content().includes("select 1"));
    elements["details-tab"].dispatch("click");
    assert.equal(elements["details-tab"].attributes["aria-selected"], "true");
    elements.search.value = "missing";
    elements.search.dispatch("input");
    assert.match(elements.resources.content(), /No matching resources/);
    elements.search.value = "";
    elements.search.dispatch("input");
    failGraph = true;
    elements["graph-tab"].dispatch("click");
    await until(() => elements.status.textContent === "Project lineage could not be loaded.");
    assert.match(elements.graph.content(), /graph unavailable/);
    failGraph = false;
    elements["graph-tab"].dispatch("click");
    await until(() => elements.status.textContent.includes("dependencies in the graph"));
    assert.match(elements.graph.content(), /3 resources · 3 dependencies/);
    const ordersNode = elements.graph.find((node) => node.attributes?.["aria-label"] === "model: orders");
    const sourceNode = elements.graph.find((node) => node.attributes?.["aria-label"] === "source: raw_orders");
    assert.ok(ordersNode && sourceNode);
    const position = (node) => /^translate\((\d+) (\d+)\)$/.exec(node.attributes.transform).slice(1).map(Number);
    const [ordersX, ordersY] = position(ordersNode);
    const [sourceX, sourceY] = position(sourceNode);
    assert.equal(ordersX, sourceX);
    assert.ok(ordersY < sourceY);
    const zoom = elements.graph.find((node) => node.textContent === "+");
    zoom.dispatch("click");
    elements.graph.find((node) => node.textContent === "−").dispatch("click");
    elements.graph.find((node) => node.textContent === "Fit graph").dispatch("click");
    const report = elements.graph.find((node) => node.attributes?.["aria-label"] === "model: report");
    let prevented = false;
    report.dispatch("keydown", {
      key: "Enter",
      preventDefault() {
        prevented = true;
      },
    });
    await until(() => elements.details.content().includes("Daily report"));
    assert.equal(prevented, true);
    assert.equal(elements.graph.attributes.hidden, true);
    failDetails = true;
    elements.resources.children[0].dispatch("click");
    await until(() => elements.status.textContent === "Resource details could not be loaded.");
    assert.match(elements.details.content(), /details unavailable/);
    assert.ok(queries.some((sql) => sql.includes("dbt.edges.parquet")));
    failDetails = false;
    emptyDetails = true;
    elements.resources.children[0].dispatch("click");
    await until(() => elements.status.textContent === "3 resources indexed");
    assert.match(elements.details.content(), /Orders/);
    const edgeLoads = queries.filter((sql) => sql.includes("dbt.edges.parquet") && !sql.includes("WHERE")).length;
    elements["graph-tab"].dispatch("click");
    await until(() => elements.status.textContent.includes("dependencies in the graph"));
    assert.equal(queries.filter((sql) => sql.includes("dbt.edges.parquet") && !sql.includes("WHERE")).length, edgeLoads);
    const graphNode = elements.graph.find((node) => node.attributes?.["aria-label"] === "model: report");
    graphNode.dispatch("keydown", { key: "Escape" });
    assert.equal(elements.graph.attributes.hidden, false);
    graphNode.dispatch("click");
    await until(() => elements.details.content().includes("Daily report"));
  } finally {
    hooks.deregister();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  }
});

async function runStartupScenario(mode) {
  class Database {
    async instantiate() {
      if (mode === "download") throw new Error("WebAssembly unavailable");
    }
    async connect() {
      if (mode === "connection") throw "index connection unavailable";
      return {
        query: async (sql) => ({
          toArray: () => (sql.startsWith("DESCRIBE") ? [{ column_name: "description" }] : []),
        }),
      };
    }
    async registerFileURL() {}
  }

  const ids = ["resources", "filters", "details", "graph", "details-tab", "graph-tab", "status", "search", "project-name", "result-count"];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
  elements.search = new HTMLInputElement("input");
  elements.search.value = "";
  elements["graph-tab"] = new HTMLButtonElement("button");
  Object.assign(globalThis, {
    document: {
      currentScript: null,
      title: "",
      getElementById: (id) => elements[id],
      createElement: (tag) => new Element(tag),
      createElementNS: (_ns, tag) => new Element(tag),
      createTextNode: (text) => ({ textContent: text }),
    },
    window: { location: { href: "https://docs.example.test/index.html" } },
    Worker: class {},
    HTMLInputElement,
    HTMLButtonElement,
    HTMLScriptElement,
    __docsTestDatabase: Database,
  });

  const mockModule = "export const DuckDBDataProtocol = { HTTP: 1 }; export class ConsoleLogger {} export const AsyncDuckDB = globalThis.__docsTestDatabase;";
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@duckdb/duckdb-wasm" && context.parentURL?.includes("/project/docs-browser.js")) {
        return { url: `data:text/javascript,${encodeURIComponent(mockModule)}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    await import("../dist/project/docs-browser.js");
    if (mode === "empty") {
      await until(() => elements.status.textContent === "0 resources indexed");
      assert.equal(elements["graph-tab"].disabled, false);
      assert.match(elements.resources.content(), /No matching resources/);
      elements["graph-tab"].dispatch("click");
      await until(() => elements.status.textContent.includes("dependencies in the graph"));
      assert.match(elements.graph.content(), /0 resources · 0 dependencies/);
    } else {
      const message = mode === "download" ? "WebAssembly unavailable" : "index connection unavailable";
      await until(() => elements.status.textContent === message);
      assert.match(elements.details.content(), /Project index unavailable.*Generate the documentation site/s);
      assert.equal(elements["graph-tab"].disabled, true);
    }
  } finally {
    hooks.deregister();
  }
}

test("reports index startup failures and displays an empty project", async () => {
  if (startupMode) {
    await runStartupScenario(startupMode);
    return;
  }
  const file = fileURLToPath(import.meta.url);
  for (const scenario of ["download", "connection", "empty"]) {
    await promisify(execFile)(process.execPath, [file, scenario]);
  }
});
