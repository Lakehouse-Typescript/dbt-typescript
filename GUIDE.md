# dbt adapters, APIs and development

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Resource cleanup](#resource-cleanup) · [Development](#development) · [Partial parsing](#trace-a-partial-parse)

## CLI and adapter setup

Use [Snowflake Account Usage analytics](docs/resources-and-execution.md#snowflake-analytics-companion) through `dbt snowflake analytics` or the `dbt-typescript/snowflake/analytics` API.

The installed command is `dbt`. Its aliases are `dbt-ts` and `dbt-typescript`.
For MetricFlow, use `mf`, `mf-ts` or `mf-typescript`.

Interactive documentation uses DuckDB WebAssembly in the browser. Install it alongside dbt before generating a site. ADBC connections use a separate native driver manager.

```sh
# Interactive docs
npm install @duckdb/duckdb-wasm
# ADBC adapters
npm install @apache-arrow/adbc-driver-manager
```

[DataFusion](docs/datafusion.md), DuckDB and the Athena AWS SDKs are optional peer dependencies. Install them alongside the package when using those integrations. PostgreSQL and project parsing work with the default installation. For a local project, use `npm install dbt-typescript @duckdb/node-api`. Athena resource operations also use `@aws-sdk/client-athena`, `@aws-sdk/client-glue`, `@aws-sdk/client-lakeformation`, `@aws-sdk/client-s3`, `@aws-sdk/credential-providers`, and `@aws-sdk/lib-storage`.

`init` creates a DuckDB profile by default and guides you through setup in an interactive terminal. The CLI also supports PostgreSQL and the listed ADBC warehouse connections. Use `dbt --help` to see available commands. You can also import the engine from JavaScript or TypeScript with `import { DbtRunner, runDbtCommand } from "dbt-typescript"`.

## Resource cleanup

Use `await using` with `DataFusionAdapter`, `DuckDbAdapter`, `PostgresAdapter` and `SalesforceData360Adapter`
to call `close()` on scope exit.

Keep the adapter in scope across compilation and execution so the connection stays open
for the full run.

## Narrow caught errors

Import `isDbtError` from `dbt-typescript` or `dbt-typescript/errors`.
`isDbtError(error, 'MODEL_NOT_FOUND')` narrows `error.code` to
`'MODEL_NOT_FOUND'`. Pass several values to match any of them, or just `error`
to match the class.

## Development

```sh
npm install
npm run build
npm test
```

### Tests

`npm test` builds the project and runs the Node.js test suite. Tests cover
project parsing and execution, selectors, incremental models, seeds, macros,
adapter behavior, artifacts, and editor navigation. Temporary projects exercise
DuckDB, PostgreSQL, and SQLite ADBC flows. Use `npm run coverage` to view line,
branch, and function coverage, or `npm run typecheck` for a type-only check. CI also checks formatting, lint, and package
creation on Node.js 22 and 24.

### Source formatting and linting

Biome formats the full TypeScript source and test trees. Run `npm run format` to apply the style, `npm run format:check` to verify formatting, and `npm run lint` to run static checks across both trees. CI runs formatting and lint checks on both supported Node.js versions.

The command-line guide covers project selection, common workflows, the semantic-layer commands, and the language server. See [CLI usage](docs/cli.md), [project configuration](docs/project-configuration.md), and [warehouse support](docs/warehouse-support.md) for details.

### Trace a partial parse

Change one input and follow its dependents. The cache tests distinguish nodes
that can be reused from those that need parsing again and cover interrupted
cache writes.

```sh
npm run build
node --test test/partial-parse-cache.test.mjs
```
