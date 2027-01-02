# dbt TypeScript - Compile Jinja templates and run SQL models in Node.js

Build dbt models from TypeScript or the command line in Node.js. You can render Jinja templates, inspect model dependencies and run selected SQL models with DuckDB, DataFusion, PostgreSQL or Apache Arrow ADBC.

Node.js 22.15+ · [`dbt-typescript` on npm](https://www.npmjs.com/package/dbt-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/dbt-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/dbt-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

<a id="install-and-run"></a>

## Quick start

Build the `analytics.example` view locally. Start in a fresh directory and create a project called `analytics`. Choose DuckDB when `dbt init` asks you to set up a local profile.

```sh
npm install --global dbt-typescript @duckdb/node-api
dbt init analytics
cd analytics
dbt parse
dbt run
```

`dbt parse` checks your configuration, then `dbt run` builds the sample view. You can see the model listed as `analytics.example` with `dbt ls --resource-type model`.

## Run from TypeScript

To call the same parser from your code, run `npm install dbt-typescript` in `analytics`, alongside `dbt_project.yml`. Save this as `parse.mjs` and run `node parse.mjs`.

```ts
import { DbtRunner } from 'dbt-typescript';

const run = await new DbtRunner().invoke(['parse']);
if (run.success) console.log(run.result ?? []);
else {
  console.error(run.exception?.message);
  process.exitCode = run.exitCode || 1;
}
```

The script passes the exit code back to your shell. Use `node parse.mjs && dbt run` to build the models after a successful parse.

### Use DataFusion

[Build models in a DataFusion session](docs/datafusion.md) to query registered Parquet sources and serve the resulting tables from TypeScript.

## Command line

Run `dbt --help` to see available options. Run `dbt --version` to check the installed version.

From `analytics`, run `dbt ls --resource-type model` to list models before building them. Use `mf --help` for the separate MetricFlow commands. The [order report](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/order-lineage.md) follows two models into a lineage graph.

[Command line](docs/cli.md) · [Project configuration](docs/project-configuration.md) · [Adapters and development](https://github.com/Lakehouse-Typescript/dbt-typescript/blob/main/GUIDE.md) · [All guides](docs/README.md)

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `dbt`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

Run `npm run` to list the other tools. For example, `npm run --silent cli:mf -- --help` shows the options for `mf`.

### Test the npm archive

From the repository root, install this checkout in a temporary project. The installed `dbt` command reports its compatibility version.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/dbt" --version
```
