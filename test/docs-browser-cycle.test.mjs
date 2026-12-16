import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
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

test("renders cyclic lineage and truncates long graph labels", async () => {
  const ids = ["resources", "filters", "details", "graph", "details-tab", "graph-tab", "status", "search", "project-name", "result-count"];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
  elements.search = new HTMLInputElement("input");
  elements.search.value = "";
  const longName = "orders_with_a_long_resource_name";
  const rows = [
    { unique_id: "model.demo.orders", name: longName },
    { unique_id: "model.demo.report", name: "report" },
    { unique_id: "model.demo.downstream", name: "downstream" },
  ];
  class Database {
    async instantiate() {}
    async registerFileURL() {}
    async connect() {
      return {
        async query(sql) {
          let result = [];
          if (sql.startsWith("DESCRIBE")) result = ["unique_id", "name"].map((column_name) => ({ column_name }));
          else if (sql.includes("dbt.models.parquet")) result = rows;
          else if (sql.includes("dbt.edges.parquet"))
            result = [
              { parent_unique_id: rows[0].unique_id, child_unique_id: rows[1].unique_id },
              { parent_unique_id: rows[1].unique_id, child_unique_id: rows[0].unique_id },
              { parent_unique_id: rows[1].unique_id, child_unique_id: rows[2].unique_id },
            ];
          return { toArray: () => result };
        },
      };
    }
  }
  const globals = {
    document: {
      currentScript: null,
      title: "",
      getElementById: (id) => elements[id] ?? null,
      createElement: (tag) => new Element(tag),
      createElementNS: (_namespace, tag) => new Element(tag),
      createTextNode: (textContent) => ({ textContent }),
    },
    window: { location: { href: "https://docs.example.test/index.html" } },
    Worker: class {},
    HTMLInputElement,
    HTMLButtonElement,
    HTMLScriptElement,
    __cycleDocsDatabase: Database,
  };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const mockModule = "export const DuckDBDataProtocol = { HTTP: 1 }; export class ConsoleLogger {} export const AsyncDuckDB = globalThis.__cycleDocsDatabase;";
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
    elements["graph-tab"].dispatch("click");
    await until(() => elements.status.textContent.includes("3 dependencies in the graph"));
    const node = elements.graph.find((element) => element.attributes?.["aria-label"] === `model: ${longName}`);
    assert.ok(node);
    assert.ok(node.find((element) => element.textContent === longName.slice(0, 27) + "…"));
    const report = elements.graph.find((element) => element.attributes?.["aria-label"] === "model: report");
    const downstream = elements.graph.find((element) => element.attributes?.["aria-label"] === "model: downstream");
    assert.ok(report && downstream);
    const layer = (element) => /^translate\((\d+) /.exec(element.attributes.transform)[1];
    assert.equal(layer(node), layer(report));
    assert.equal(layer(node), layer(downstream));
    let prevented = false;
    node.dispatch("keydown", { key: " ", preventDefault: () => (prevented = true) });
    await until(() => elements["details-tab"].attributes["aria-selected"] === "true");
    await until(() => elements.status.textContent === "3 resources indexed");
    assert.equal(prevented, true);
  } finally {
    hooks.deregister();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  }
});

async function until(predicate) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail("Browser view did not reach the expected state");
}
