# dbt TypeScript — SQL models and data transformations

Compile dbt projects, render Jinja models and macros, and run SQL transformations from TypeScript. The compiler reads standard dbt project files and builds a dependency graph so you can select the resources to run.

Node.js 22.15.0+ · [`dbt-typescript` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#install-and-run) · [TypeScript API](#run-from-typescript) · [Partial parsing](#trace-a-partial-parse) · [Features](https://github.com/Lakehouse-Typescript/dbt-typescript/blob/main/FEATURES.md) · [Guides](docs/README.md) · [Development](#development) · [License](LICENSE)

The project follows dbt v2 project and artifact conventions, validates
configuration during parsing, and runs models through DuckDB, PostgreSQL, or
Apache Arrow ADBC adapters. See the [project configuration](docs/project-configuration.md)
and [warehouse support](docs/warehouse-support.md) guides for settings and
adapter details.

The package also includes a namespaced Snowflake Account Usage analytics companion, available through `dbt snowflake analytics` and the `dbt-typescript/snowflake/analytics` API export.

## Contents

- [Documentation index](docs/README.md)
- [Install and run](#install-and-run)
- [Command-line usage](docs/cli.md)
- [Development](#development)
  - [Tests](#tests)
  - [Source formatting and linting](#source-formatting-and-linting)
  - [Development guide](docs/development.md)
- [Project configuration](docs/project-configuration.md)
- [SQL analysis and selection](docs/sql-analysis-and-selection.md)
- [Warehouse support](docs/warehouse-support.md)
- [Resources and execution](docs/resources-and-execution.md)
  - [Snowflake analytics companion](docs/resources-and-execution.md#snowflake-analytics-companion)
- [Packages and project layout](docs/packages-and-layout.md)
- [SQL formatting and linting](docs/sql-quality.md)
- [License](#license)

## Run from TypeScript

Install `dbt-typescript` in your project. In the directory containing
`dbt_project.yml`, save the example as `parse.mjs` and run `node parse.mjs`.
The runner checks your project before model execution. Use the exit code to run the warehouse step
only after a successful parse, for example `node parse.mjs && npx dbt run`.

```ts
import { DbtRunner } from 'dbt-typescript';

const run = await new DbtRunner().invoke(['parse']);
if (run.success) console.log(run.result ?? []);
else {
  console.error(run.exception?.message);
  process.exitCode = run.exitCode || 1;
}
```

For a command-line wrapper, `runDbtCommand` returns the numeric exit code.

## Install and run

The installed command is `dbt`. Its aliases are `dbt-ts` and `dbt-typescript`.
For MetricFlow, use `mf`, `mf-ts` or `mf-typescript`.

Use Node.js 22.15 or newer. Install the package globally, create a project, and run it:

```sh
npm install --global dbt-typescript @duckdb/node-api
dbt init analytics
cd analytics
dbt parse
dbt run
```

To check model selection before running a larger project, use `dbt ls --resource-type model`
from the project directory. Choose a name from the output and run
`dbt run --select MODEL_NAME` with that name to build just that model.

Interactive documentation uses DuckDB WebAssembly in the browser. Install it alongside dbt before generating a site. ADBC connections use a separate native driver manager.

```sh
# Interactive docs
npm install @duckdb/duckdb-wasm
# ADBC adapters
npm install @apache-arrow/adbc-driver-manager
```

DuckDB and the Athena AWS SDKs are optional peer dependencies. Install them alongside the package when using those integrations. PostgreSQL and project parsing work with the default installation. For a local project, use `npm install dbt-typescript @duckdb/node-api`. Athena resource operations also use `@aws-sdk/client-athena`, `@aws-sdk/client-glue`, `@aws-sdk/client-lakeformation`, `@aws-sdk/client-s3`, `@aws-sdk/credential-providers`, and `@aws-sdk/lib-storage`.

`init` creates a DuckDB profile by default and guides you through setup in an interactive terminal. The CLI also supports PostgreSQL and the listed ADBC warehouse connections. Use `dbt --help` to see available commands. You can also import the engine from JavaScript or TypeScript with `import { DbtRunner, runDbtCommand } from "dbt-typescript"`.

## Resource cleanup

Use `await using` with `DuckDbAdapter`, `PostgresAdapter` and `SalesforceData360Adapter`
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

## License

Apache-2.0.

[lh-pkg]: https://www.npmjs.com/package/dbt-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
