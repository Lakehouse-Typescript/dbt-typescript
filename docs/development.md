# Development guide

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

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

`npm run coverage` prints line, branch, and function coverage for the Node.js test suite. Set `DBT_TEST_ADBC_DRIVER` to include ADBC driver-manager execution in the coverage run. `npm run typecheck` runs a read-only TypeScript check. `npm run lint` and `npm run format:check` cover the full `src/` and `test/` trees.

## Test layout

| Area | Test files | Coverage focus |
| --- | --- | --- |
| CLI and project execution | `cli-command-name.test.mjs`, `docs-site.test.mjs`, `duckdb-e2e.test.mjs`, `init-e2e.test.mjs`, `postgres-e2e.test.mjs`, `retry-plan.test.mjs`, `seed-macro-e2e.test.mjs`, `source-freshness-e2e.test.mjs` | CLI entry points, documentation HTML and artifact copying, project initialization, retry plan restoration, temporary DuckDB and PostgreSQL projects, dependency builds, generic tests, incremental models, snapshots, seed loading, source and model freshness, timestamp fields and queries, metadata fallback, threshold results, artifact status, and exit-code behavior |
| Rendering and project graph | `compiler-renderer.test.mjs`, `dependency-graph.test.mjs`, `selectors.test.mjs` | Jinja rendering, ephemeral dependencies, graph ordering, and resource selection |
| ADBC profiles and execution contracts | `adbc-profile-options.test.mjs`, `adbc-contract.test.mjs`, `adbc-execution-contract.test.mjs` | All 11 warehouse profile mappings, driver overrides, relation formatting, constraints, relation discovery, metadata fallbacks, warehouse DDL, and incremental append/merge SQL |
| Adapters and loading | `adbc-e2e.test.mjs`, `adbc-retry.test.mjs`, `postgres-adapter.test.mjs`, `salesforce-adapter.test.mjs`, `seed-csv.test.mjs` | ADBC metadata, column discovery, seed execution, relation rename/drop and transactions, SQL errors, retry classification, PostgreSQL query metadata, JWT refresh, and CSV normalization |
| State and language tools | `state.test.mjs`, `state-run-cache.test.mjs`, `lsp.test.mjs` | State artifacts, cache requests, selectors, language-server navigation, and diagnostics |
| Semantic and generated resources | `metricflow-planner.test.mjs`, `generic-test-names.test.mjs`, `legacy-test-arguments.test.mjs` | Metric query planning and generic-test compatibility |

The end-to-end fixtures create projects and profiles in temporary directories and remove their files when each test finishes. DuckDB tests use local database files; the PostgreSQL adapter test starts an embedded PostgreSQL-compatible server and connects through the same `pg` client used by the adapter. The ADBC test runs when `DBT_TEST_ADBC_DRIVER` points to an SQLite ADBC shared library; CI installs the Apache Arrow SQLite driver and checks metadata lookup, CSV seed inserts, query results, and SQL error handling. To enable it locally on Linux:

```sh
python3 -m pip install adbc-driver-sqlite==1.13.0
DBT_TEST_ADBC_DRIVER="$(python3 -c 'from adbc_driver_sqlite import _driver_path; print(_driver_path())')" npm test
```

Focused unit tests import individual compiled modules for smaller behavior checks.

## Add a focused test

Place Node.js tests in `test/` with a `.test.mjs` suffix. Build-backed tests can import the corresponding module from `../dist/`; `npm test` performs the build before discovery. For end-to-end command behavior, create a temporary project and invoke the CLI entrypoint in a child process with explicit project and profiles directories. Use `DbtRunner` for focused command behavior, and call exported functions directly for parser or planner checks.
