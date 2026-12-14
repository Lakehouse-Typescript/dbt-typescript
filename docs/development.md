# Development guide

This guide covers the local build, quality checks, and test layout for contributors.

## Set up the repository

Use Node.js 22.15 or newer, install the dependencies, then build the TypeScript sources:

```sh
npm install
npm run build
```

The build emits JavaScript and declaration files under `dist/`. The test suite imports those built modules, and `npm test` rebuilds them before running the tests.

## Run the checks

```sh
npm test
npm run coverage
npm run typecheck
npm run lint
npm run format:check
```

`npm run coverage` prints line, branch, and function coverage for the Node.js test suite. `npm run typecheck` checks TypeScript without emitting files. `npm run lint` checks source and tests, while `npm run format:check` verifies selected CLI, compiler, planner, adapter modules, and the test directory.

## Test layout

| Area | Test files | Coverage focus |
| --- | --- | --- |
| CLI and project execution | `duckdb-e2e.test.mjs`, `seed-macro-e2e.test.mjs` | Temporary DuckDB projects, commands, incremental models, snapshots, seed loading, macros, and query output |
| Rendering and project graph | `compiler-renderer.test.mjs`, `dependency-graph.test.mjs`, `selectors.test.mjs` | Jinja rendering, ephemeral dependencies, graph ordering, and resource selection |
| Adapters and loading | `adbc-retry.test.mjs`, `postgres-adapter.test.mjs`, `salesforce-adapter.test.mjs`, `seed-csv.test.mjs` | Retry classification, query metadata, JWT refresh, and CSV normalization |
| State and language tools | `state.test.mjs`, `state-run-cache.test.mjs`, `lsp.test.mjs` | State artifacts, cache requests, selectors, language-server navigation, and diagnostics |
| Semantic and generated resources | `metricflow-planner.test.mjs`, `generic-test-names.test.mjs`, `legacy-test-arguments.test.mjs` | Metric query planning and generic-test compatibility |

The end-to-end fixtures create projects and profiles in temporary directories, use local DuckDB files, and remove their files when each test finishes. Focused unit tests import individual compiled modules for smaller behavior checks.

## Add a focused test

Place Node.js tests in `test/` with a `.test.mjs` suffix. Build-backed tests can import the corresponding module from `../dist/`; `npm test` performs the build before discovery. For end-to-end command behavior, create a temporary project and invoke the CLI entrypoint in a child process with explicit project and profiles directories. Use `DbtRunner` for focused command behavior, and call exported functions directly for parser or planner checks.
