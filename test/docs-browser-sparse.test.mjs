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

async function until(predicate) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await tick();
  }
  assert.fail("Browser view did not reach the expected state");
}

test("loads sparse documentation indexes and displays macro SQL", async () => {
  const elements = Object.fromEntries(["resources", "filters", "details", "status", "result-count"].map((id) => [id, new Element(id)]));
  const script = new HTMLScriptElement("script");
  script.src = "https://docs.example.test/site/assets/app.js";
  const registered = [];
  const queries = [];
  class Database {
    async instantiate() {}
    async registerFileURL(name, url) {
      registered.push([name, url]);
    }
    async connect() {
      return {
        async query(sql) {
          queries.push(sql);
          let rows = [];
          if (sql.startsWith("DESCRIBE")) {
            const columns = sql.includes("dbt.models.parquet")
              ? ["name"]
              : sql.includes("dbt.sources.parquet")
                ? ["unique_id", "model"]
                : sql.includes("dbt.macros.parquet")
                  ? ["unique_id", "name"]
                  : sql.includes("dbt.docs_blocks.parquet")
                    ? ["name"]
                    : [];
            rows = columns.map((column_name) => ({ column_name }));
          } else if (sql.includes("dbt.sources.parquet")) {
            rows = [{ unique_id: null }, { unique_id: "source.demo.raw.orders", model: "orders" }, { unique_id: "source.demo.raw.other" }];
          } else if (sql.includes("dbt.macros.parquet"))
            rows = [{ unique_id: "macro.demo.example", name: "example", macro_sql: "{% macro example() %}1{% endmacro %}" }];
          return { toArray: () => rows };
        },
      };
    }
  }
  const globals = {
    document: {
      currentScript: script,
      title: "",
      getElementById: (id) => elements[id] ?? null,
      createElement: (tag) => new Element(tag),
    },
    window: { location: { href: "https://docs.example.test/other/" } },
    Worker: class {},
    HTMLInputElement,
    HTMLButtonElement,
    HTMLScriptElement,
    __sparseDocsDatabase: Database,
  };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const mockModule = "export const DuckDBDataProtocol = { HTTP: 1 }; export class ConsoleLogger {} export const AsyncDuckDB = globalThis.__sparseDocsDatabase;";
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
    assert.equal(elements["result-count"].textContent, "3 resources");
    assert.match(elements.resources.content(), /example.*orders.*source.*source.demo.raw.other/s);
    assert.equal(document.title, "");
    assert.ok(registered.every(([, url]) => url.startsWith("https://docs.example.test/site/index/")));
    assert.equal(
      queries.some((sql) => sql.startsWith("SELECT") && sql.includes("dbt.models.parquet")),
      false,
    );
    assert.equal(
      queries.some((sql) => sql.startsWith("SELECT content")),
      false,
    );
    elements.resources.children.find((element) => element.content().includes("example")).dispatch("click");
    await until(() => elements.details.content().includes("{% macro example() %}"));
    assert.match(elements.details.content(), /SQL.*macro example/s);
  } finally {
    hooks.deregister();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  }
});
