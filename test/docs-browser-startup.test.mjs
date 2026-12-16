import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

test("shows a useful message when the documentation index cannot open", async () => {
  const status = {};
  const details = {
    replaceChildren(...children) {
      this.children = children;
    },
  };
  const globals = {
    document: {
      currentScript: null,
      getElementById: (id) => (id === "status" ? status : id === "details" ? details : null),
      createElement: (tag) => ({ tag, textContent: "" }),
    },
    window: { location: { href: "https://docs.example.test/index.html" } },
    Worker: class {},
    HTMLScriptElement: class {},
    HTMLButtonElement: class {},
    __docsStartupDatabase: class {
      async instantiate() {
        throw new Error("index unavailable");
      }
    },
  };
  const previous = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  const mockModule =
    "export const DuckDBDataProtocol = { HTTP: 1 }; export class ConsoleLogger {} export const AsyncDuckDB = globalThis.__docsStartupDatabase;";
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
    for (let index = 0; index < 100 && !details.children; index += 1) await tick();
    assert.equal(status.textContent, "index unavailable");
    assert.equal(details.children?.[0].textContent, "Project index unavailable");
  } finally {
    hooks.deregister();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  }
});
