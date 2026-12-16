# dbt-typescript

`dbt-typescript` is a TypeScript implementation of dbt's project compiler and execution engine. It reads standard dbt project files, builds SQL dependency graphs, renders Jinja models and macros, and runs selected resources through warehouse adapters.

The project follows dbt v2's project and artifact conventions, with project-level keys, flags, and resource config paths validated during parsing. Project-owned YAML inputs receive source-aware structural checks, including recursive alias detection. Existing `macros`, `data-paths`, and `target-path` project settings remain supported with dbt deprecation warnings where applicable. Use `seed-paths` for seed files, and set `--target-path` or `DBT_ENGINE_TARGET_PATH` to choose a custom artifact directory. DuckDB and PostgreSQL adapters are bundled, and an Apache Arrow ADBC adapter connects projects to additional warehouse platforms, including Athena, Lake Compute, Trino, and Starburst.

The package also includes a namespaced Snowflake Account Usage analytics companion, available through `dbt-typescript snowflake analytics` and the `dbt-typescript/snowflake/analytics` API export.

## Contents

- [Documentation index](docs/README.md)
- [Changelog](CHANGELOG.md)
- [Install and run](#install-and-run)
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

## Install and run

Use Node.js 22.15 or newer. Install the package globally, create a project, and run it:

```sh
npm install --global dbt-typescript
dbt-typescript init analytics
cd analytics
dbt-typescript parse
dbt-typescript run
```

`init` creates a DuckDB profile by default and guides you through setup in an interactive terminal. The CLI also supports PostgreSQL and the listed ADBC warehouse connections. Use `dbt-typescript --help` to see available commands. The `dbt-ts` alias is available for shorter commands, and `mf-typescript` runs semantic-layer commands. You can also import the engine from JavaScript or TypeScript with `import { DbtRunner, runDbtCommand } from "dbt-typescript"`.

## Development

```sh
npm install
npm run build
npm test
```

### Tests

`npm test` compiles the TypeScript sources and runs the Node.js test suite. Tests in `test/` cover selectors, incremental configuration and merge execution, retry plan restoration from run results, seed CSV parsing and CLI loading, project initialization and typed profile-template defaults, generated documentation HTML and artifact exports, source and model freshness, field and query measurements, metadata fallback, threshold statuses, artifact results, exit codes, project macro execution, compiler rendering, dependency graphs, MetricFlow planning, all 11 ADBC warehouse profile mappings, adapter capabilities, warehouse-specific relation metadata, DDL, and incremental SQL, SQL error handling and retry classification, PostgreSQL query metadata and project execution, Salesforce JWT and query handling, legacy generic-test arguments, query output, state artifacts, and LSP navigation. Temporary DuckDB projects exercise parsing, builds, tests, incremental updates, snapshot versioning, seeds, macros, inline queries, and source freshness end to end. The PostgreSQL adapter also runs a complete temporary project against an embedded PostgreSQL-compatible server through the `pg` client. CI installs the SQLite ADBC driver and exercises metadata lookup, column discovery, CSV seed inserts, query results, relation rename/drop and transaction behavior, and SQL error handling through the ADBC adapter. Run `npm run coverage` to view the test suite's line, branch, and function coverage. `npm run typecheck` checks the TypeScript sources without emitting build output. CI runs the tests, linter, formatter check, build, and package dry run on Node.js 22 and 24.

### Source formatting and linting

Biome formats the full TypeScript source and test trees. Run `npm run format` to apply the style, `npm run format:check` to verify formatting, and `npm run lint` to run static checks across both trees. CI runs formatting and lint checks on both supported Node.js versions.

The package provides the `dbt-typescript` command and the shorter `dbt-ts` alias. Use `mf-typescript` for semantic-layer commands. Run a command from a dbt project directory, pass `--project-dir`, or set `DBT_ENGINE_PROJECT_DIR`. The CLI option takes precedence over the environment variable; without either, dbt searches the current directory and its parents. Artifact output defaults to `target/`; `--target-path` takes precedence over `DBT_ENGINE_TARGET_PATH`, which takes precedence over `target-path` in `dbt_project.yml`:

`dbt-typescript --version` reports the dbt runtime version, and `dbt-typescript --version --format json` returns it as a machine-readable `version` field.

```sh
dbt-typescript init analytics
dbt-typescript parse
dbt-typescript compile
dbt-typescript run
dbt-typescript run --empty
dbt-typescript run --sample "3 days"
dbt-typescript test
dbt-typescript test --select test_type:unit
dbt-typescript retry
dbt-typescript clone --state target/manifest.json
dbt-typescript run-operation refresh_reporting --args '{include_archive: true}'
dbt-typescript run-operation --sql "ANALYZE"
dbt-typescript build
dbt-typescript check
dbt-typescript check dimensions_consistent --limit 20
dbt-typescript snapshot
dbt-typescript freshness --resource-type source
dbt-typescript show --select example --limit 5
dbt-typescript show --info models --limit 20 --output json
dbt-typescript show --inline "select name from {{ info_schema('models') }}"
dbt-typescript docs generate
dbt-typescript docs serve
dbt-typescript deps
dbt-typescript system install-drivers
dbt-typescript format --check
dbt-typescript format models/marts
dbt-typescript lint --changed
dbt-typescript lint --rules DBT02,DBT03,DBT04
dbt-typescript ls --select tag:nightly
mf-typescript list metrics
mf-typescript list saved-queries --show-exports --show-parameters
mf-typescript list dimensions --metrics revenue
mf-typescript list dimension-values --metrics revenue --dimension country
mf-typescript query --metrics revenue --group-by metric_time__month --start-time 2025-01-01 --end-time 2026-01-01
mf-typescript query --metrics revenue --group-by country --csv revenue.csv
dbt-typescript mf query --saved-query monthly_revenue --output csv
dbt-typescript sl query --metrics revenue --group-by metric_time__month
dbt-typescript sl validate
```

The command engine is also available from TypeScript. `runDbtCommand` returns the command exit code; `DbtRunner.invoke` returns success, the exit code, resource results, an unhandled error, and the catalog when generated. Calls made through these APIs are serialized within the process.

```ts
import { DbtRunner, runDbtCommand } from "dbt-typescript";

const exitCode = await runDbtCommand(["build", "--select", "tag:nightly"]);
const result = await new DbtRunner().invoke(["build", "--write-catalog"], { projectDirectory: "./analytics" });
for (const resource of result.result ?? []) console.log(`${resource.unique_id}: ${resource.status}`);
const catalog = result.catalog;
```

Start the project-aware editor language server with `dbt-typescript lsp`. It communicates over stdio and provides SQL diagnostics, project-aware Jinja and SQL completions, documentation block completions and navigation, expression types and column lineage, dbt relation and CTE column hover, CTE preview code lenses, definitions, project-wide references, and document symbols. Set `static_analysis: strict` or launch with `--static-analysis strict` to include schema diagnostics.

`init` creates a starter project and writes its profile to `~/.dbt/profiles.yml` (or the directory passed with `--profiles-dir`). In a terminal, choose from DuckDB, PostgreSQL, Athena, Exasol, BigQuery, ClickHouse, Databricks, Redshift, Snowflake, Spark, Trino, and Starburst; non-interactive setup uses DuckDB. Running `init` inside an existing project configures its profile from `dbt_project.yml`, reusing an existing profile when available. Adapter packages can provide `dbt/include/<adapter>/profile_template.yml`; add `profile_template.yml` beside `dbt_project.yml` to define the project's own fixed values and typed prompts with hints, defaults, hidden input, and a selected target. When present, the project template defines the profile setup flow; otherwise, `init` uses the selected adapter's template. Use `--profile` to attach an existing profile during `init` or override the project profile on other commands. Use `--skip-profile-setup` to defer profile configuration. Credential values use `env_var()` placeholders so secrets stay in the environment for the built-in adapter setup.

Salesforce Data 360 profiles use `type: salesforce` and JWT bearer authentication. Set `client_id`, `private_key_path`, `login_url`, and `username`; the active data space defaults to `default`. Table models can create Profile DLOs from declared sources:

```yaml
company:
  target: dev
  outputs:
    dev:
      type: salesforce
      method: jwt_bearer
      client_id: "{{ env_var('SF_CLIENT_ID') }}"
      private_key_path: "{{ env_var('SF_PRIVATE_KEY_PATH') }}"
      login_url: "https://login.salesforce.com"
      username: "{{ env_var('SF_USERNAME') }}"
```

Configure a model with `primary_key` and `category: Profile`, use `__dll` model names, and return columns ending in `__c`:

```sql
{{ config(materialized='table', primary_key='customer_id__c', category='Profile') }}

select
    id__c as customer_id__c,
    first_name__c,
    last_name__c
from {{ source('default', 'raw_customers__dll') }}
```

Athena profiles use `type: athena`; AWS SDK credentials are discovered automatically, and `aws_profile_name` selects a named profile. Set `region_name`, `work_group`, and `s3_staging_dir` to configure the query context and output location. `database` or `catalog` selects the Athena data catalog, and `schema` selects the Glue database. Static AWS credentials and session tokens can be supplied through environment-backed profile fields. Install the Athena community ADBC driver with `dbc install athena`.

Lake Compute profiles use `type: lakecompute` and default the schema to `main`. Set `DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER=true` when using a Lake Compute profile, node-level `adapter` configuration, or `--adapter`. Set `token` for the default token method, or choose `method: api_key`, `method: okta_browser`, or `method: fivetran` with the corresponding credential fields. `base_url` defaults to the production endpoint and can use `DBT_COMPUTE_BASE_URL`; `organization`, `warehouse`, `affinity`, `timeout_seconds`, `dialect`, and `catalog_bundle` configure query execution. The Lake Compute ADBC driver is downloaded on first use or pre-cached with `dbt-typescript system install-drivers`.

Exasol profiles use `type: exasol`; set `host`, `user`, `password`, and `schema`, with port `8563` as the default. `dsn` accepts an `exasol://` connection URI, and `encryption`, `validate_server_certificate`, `certificate_fingerprint`, `transport`, `connection_timeout`, `query_timeout`, and `timestamp_format` configure the connection. `init` creates an environment-backed profile, and `dbc install exasol` installs the Exasol community ADBC driver. Table and incremental models accept `distribute_by_config`, `partition_by_config`, and `primary_key_config` as a column name or column list. Exasol models also support persisted table and view documentation, grants, enforced contracts, schema reconciliation, snapshots, and microbatch incrementals.

```sql
{{ config(
    materialized='table',
    distribute_by_config=['customer_id'],
    partition_by_config='order_date',
    primary_key_config=['customer_id']
) }}
```

Athena table and incremental models support `table_type: hive` or `iceberg`; CTAS models use Parquet by default and accept a configured `format`, while contract and seed tables use Parquet data in S3. Set `s3_data_dir` on the profile or model to choose the data root, or configure `external_location` for a Hive table. Iceberg incrementals can use `merge` with `unique_key`; Athena snapshots support both table types, with Hive snapshots rebuilt through CTAS and Iceberg snapshots merged in place.

Set `persist_docs: {relation: true, columns: true}` to store model descriptions, column comments, and dbt metadata in the Glue Data Catalog.

Configure Athena Lake Formation tags with `lf_tags_config: {enabled: true, tags: {team: analytics}, tags_columns: {classification: {internal: [customer_id]}}, inherited_tags: [environment]}`. Enabled configurations synchronize table and column tags, while `inherited_tags` preserves tag keys managed by the surrounding catalog. Set `lf_tags_database` in the Athena profile to add key/value tags to Glue databases when dbt creates their schemas.

Trino profiles use `type: trino`; Starburst profiles use `type: starburst`. Both accept `host`, `database` or `catalog`, `schema`, and optional `user`, `password`, and `port` settings. Starburst uses the Trino ADBC driver. OAuth and client certificate fields map to ADBC connection options, while `adbc_uri` and `adbc_options` configure custom deployments. Install the Trino community ADBC driver with `dbc install trino`.

DuckDB SQL models can use `materialized: external` to write CSV, JSON, or Parquet files and expose them through a DuckDB view. Configure `location` or use `external_root` in the profile to choose the output path; `format`, `options`, and the format-specific `csv_read_options`, `json_read_options`, and `parquet_read_options` tune file writing and reading. Partitioned and multi-file output is supported.

DuckDB supports Iceberg REST catalogs, AWS Glue, S3 Tables, Snowflake Horizon, Databricks Unity Catalog, and DuckLake through `catalogs.yml`. Set `flags.use_catalogs_v2: true`, configure a `duckdb` block for each catalog, and choose it from a model with `catalog_name`. The adapter installs the required DuckDB extensions, creates profile-backed secrets before catalog attachment, and maps `attach_as` to the DuckDB database alias. Iceberg models support `table` and `incremental` materializations; DuckLake uses `table_format: default` with a `metadata_path`.

```yaml
## License

Apache-2.0.
