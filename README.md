# dbt TypeScript — Compile and run SQL models in Node.js

Build dbt projects with TypeScript or the dbt CLI. Render Jinja models and macros, inspect SQL dependencies and run selected transformations with DuckDB, PostgreSQL or Apache Arrow ADBC.

Node.js 22.15+ · [`dbt-typescript` on npm](https://www.npmjs.com/package/dbt-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/dbt-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/dbt-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

<a id="install-and-run"></a>

## Quick start

Start in a fresh directory. Choose DuckDB when prompted to configure the local profile.

```sh
npm install --global dbt-typescript @duckdb/node-api
dbt init analytics
cd analytics
dbt parse
dbt run
```

`dbt init` creates the project, `dbt parse` checks its configuration and `dbt run` builds the sample view. Run `dbt ls --resource-type model` to see `analytics.example`.

## Run from TypeScript

For a local import, run `npm install dbt-typescript` in the directory containing `dbt_project.yml`. Save this as `parse.mjs` and run `node parse.mjs` to inspect the parse result.

```ts
import { DbtRunner } from 'dbt-typescript';

const run = await new DbtRunner().invoke(['parse']);
if (run.success) console.log(run.result ?? []);
else {
  console.error(run.exception?.message);
  process.exitCode = run.exitCode || 1;
}
```

To run the project after a successful parse, use `node parse.mjs && dbt run` with the CLI installed above.

[Command line](docs/cli.md) · [Project configuration](docs/project-configuration.md) · [Adapters and development](https://github.com/Lakehouse-Typescript/dbt-typescript/blob/main/GUIDE.md) · [All guides](docs/README.md)
