# dbt-typescript

`dbt-typescript` is a TypeScript implementation of dbt's project compiler and execution engine. It reads standard dbt project files, builds SQL dependency graphs, renders Jinja models and macros, and runs selected resources through warehouse adapters.

The project follows dbt v2's project and artifact conventions, with project-level keys, flags, and resource config paths validated during parsing. Project-owned YAML inputs receive source-aware structural checks, including recursive alias detection. Existing `macros`, `data-paths`, and `target-path` project settings remain supported with dbt deprecation warnings where applicable. Use `seed-paths` for seed files, and set `--target-path` or `DBT_ENGINE_TARGET_PATH` to choose a custom artifact directory. DuckDB and PostgreSQL adapters are bundled, and an Apache Arrow ADBC adapter connects projects to additional warehouse platforms, including Athena, Lake Compute, Trino, and Starburst.

## Contents

- [Install and run](#install-and-run)
- [Development](#development)
  - [Tests](#tests)
  - [Source formatting and linting](#source-formatting-and-linting)
  - [Development guide](docs/development.md)
- [SQL static analysis](#sql-static-analysis)
- [Packages](#packages)
- [Project layout](#project-layout)
- [Formatting and linting](#formatting-and-linting)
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

`npm test` compiles the TypeScript sources and runs the Node.js test suite. Tests in `test/` cover selectors, incremental configuration and merge execution, seed CSV parsing and CLI loading, project macro execution, compiler rendering, dependency graphs, MetricFlow planning, ADBC retries, PostgreSQL query metadata, Salesforce JWT and query handling, legacy generic-test arguments, query output, state artifacts, and LSP navigation. Temporary DuckDB projects exercise parsing, builds, tests, incremental updates, snapshot versioning, seeds, macros, and inline queries end to end. Run `npm run coverage` to view the test suite's line, branch, and function coverage. `npm run typecheck` checks the TypeScript sources without emitting build output. CI runs the tests, linter, formatter check, build, and package dry run on Node.js 22 and 24.

### Source formatting and linting

Biome formats selected CLI, compiler, planner, adapter modules, and test files. Run `npm run format` to apply their style, `npm run format:check` to verify formatting, and `npm run lint` to run static checks across the source and test trees. CI runs formatting and lint checks on both supported Node.js versions.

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
# dbt_project.yml
flags:
  use_catalogs_v2: true
```

```yaml
# catalogs.yml
catalogs:
  - name: analytics_lake
    type: iceberg_rest
    table_format: iceberg
    config:
      duckdb:
        endpoint: https://catalog.example.com/iceberg
        warehouse: analytics
        secret: iceberg_credentials
        default_schema: main
```

Set `catalog_name: analytics_lake` in the model config to build into that catalog. DuckLake catalogs use `type: ducklake`, `table_format: default`, and `config.duckdb.metadata_path`, with optional `data_path` and layout settings.

DuckDB profiles use an in-memory database when `path` is omitted; relative database paths resolve from `profiles.yml`, and path schemes such as `md:` stay as connection URIs. The database name defaults from the configured path. Profiles support `config_options` for instance startup, `extensions` for installing and loading extensions at connection time, and `settings` for DuckDB configuration applied after extensions load. Set `disable_transactions: true` to run queries without automatically opening dbt-managed transactions; explicit transaction calls remain available. Use `retries: {connect_attempts: 5, query_attempts: 3, retryable_exceptions: ["IOException"]}` to retry transient connection and query failures. Extensions can be listed by name or as `{name, repo}` mappings. Register signed custom repositories with `extension_repositories`; use `attach` to make additional databases available, with optional `alias`, `type`, `secret`, `read_only`, and adapter-specific `options`. Define storage credentials with `secrets`, including `type`, `provider`, `scope`, and provider-specific fields. `filesystems` maps S3-compatible configurations to DuckDB's native HTTPFS support, including credentials, scoped access, custom endpoints, region, path-style addressing, and TLS settings. Secrets are temporary by default; set `persistent: true` to keep one in DuckDB's local secret store. `use_credential_provider: aws` configures an S3 credential-chain secret.

DuckDB profiles can tune relation behavior for each catalog through `capabilities`. DuckLake paths and attachments receive DuckLake defaults, while MotherDuck catalogs use remote `dbt_temp` staging and run dbt-managed operations in autocommit mode. Override capabilities on the main database or an attachment:

```yaml
capabilities:
  supports_rename: false
  supports_drop_cascade: false
  supports_transactions: true
  supports_foreign_keys: false
  rebuild_indexes_on_alter: true
  native_partitioned_by: true
  uses_remote_temp_schema: true
attach:
  - path: "host=localhost dbname=external"
    alias: external
    type: postgres
    capabilities:
      supports_rename: false
      supports_transactions: false
```

The capability keys control relation rebuilds, schema drops, transactions, foreign-key DDL, index recreation during column changes, native `PARTITIONED BY` clauses, and catalog-local incremental staging. Each attachment resolves its settings by alias or DuckDB database name.

DuckLake models can set `partitioned_by` (alias `partition_by`) and `sorted_by` (alias `sort_by`) to define physical table layout. Initial builds and full refreshes apply the layout before loading rows; later incremental writes use the table's configured layout.

`dbt-typescript debug` reports the project, profile, runtime, Git, adapter, and warehouse connection status. Use `--connection` for a focused connection check, or `--config-dir` to print the profiles directory used by the project.

When you run a command from a directory containing `.env`, the CLI loads its variables before reading CLI environment defaults, profiles, and Jinja. Variables already set in the shell keep precedence over values in `.env`.

Set `DBT_ENGINE_PROFILE`, `DBT_ENGINE_PROFILES_DIR`, and `DBT_ENGINE_TARGET` to choose the profile, profiles directory, and target for a command. The matching `--profile`, `--profiles-dir`, and `--target` options override those environment defaults.

Set personal flag defaults across projects in `~/.dbt/user_settings.yml`. Put them under `flags:`; the CLI and the `parseProject` and `compileProject` APIs load these defaults. Precedence is CLI options, environment variables, project flags, then user settings. Built-in flag names and values use the same schema as `dbt_project.yml`:

`version_check` defaults to `true`. Commands use it to check the root project's `require-dbt-version` and validate installed package requirements against the running dbt version. A root project range outside that version is reported as a compatibility warning, and installed package ranges are enforced during dependency discovery. Set it with `flags.version_check`, `DBT_ENGINE_VERSION_CHECK`, `--version-check`, or `--no-version-check`:

```yaml
flags:
  version_check: false
```

```yaml
flags:
  fail_fast: true
  partial_parse: true
  static_parser: true
  populate_cache: true
  cache_selected_only: false
  allow_jinja_file_extensions: true
```

Feature flags can also be set for one command with repeatable `--feature name[=value]` options, or through the comma-separated `DBT_ENGINE_FEATURES` environment variable. Values accept `true` or `false` (also `1`/`0`, `yes`/`no`, `on`/`off`, `t`/`f`, and `y`/`n`). Feature settings resolve in this order: `--feature`, `DBT_ENGINE_FEATURES`, the matching legacy environment variable, `flags:` in `dbt_project.yml`, `flags:` in `~/.dbt/user_settings.yml`, then the default. For example:

```sh
dbt-typescript run --feature require_ref_searches_node_package_before_root=false
DBT_ENGINE_FEATURES=latest_version_pointer_enabled_by_default=false dbt-typescript run
```

`require_ref_searches_node_package_before_root` defaults to `true` and controls whether `ref()` searches the calling package before the root project. Its legacy environment variable is `DBT_ENGINE_REQUIRE_REF_SEARCHES_NODE_PACKAGE_BEFORE_ROOT`. `latest_version_pointer_enabled_by_default` defaults to `true` and controls pointer views for versioned models; its legacy environment variable is `DBT_LATEST_VERSION_POINTER_ENABLED_BY_DEFAULT`. Both can also be configured under `flags:` in the project or user settings file. The package installer also recognizes `git_deps_fast_path` (default `false`) through `--feature`, `DBT_ENGINE_FEATURES`, or its legacy `DBT_DEPS_GIT_FAST_PATH` environment variable.

dbt-typescript populates relation metadata for project schemas before an execution compile. Set `flags.cache_selected_only` or use `--cache-selected-only` to populate schemas used by the current selection. Set `flags.populate_cache` to `false` or use `--no-populate-cache` to load metadata on demand. `DBT_ENGINE_CACHE_SELECTED_ONLY` and `DBT_ENGINE_POPULATE_CACHE` (and the corresponding `DBT_` environment variable names) set command defaults.

Set `flags.allow_jinja_file_extensions: true` to use Jinja suffixes such as `.sql.j2`, `.sql.jinja`, `.sql.jinja2`, `.md.j2`, `.md.jinja`, and `.md.jinja2` on SQL resources and documentation files.

Prefix custom environment metadata with `DBT_ENV_CUSTOM_ENV_` to expose prefix-stripped values through `dbt_metadata_envs` in Jinja, artifact `metadata.env`, and structured JSON log `info.extra` fields.

Use `DBT_ENV_SECRET_*` values in `profiles.yml` and package configuration for credentials; dbt-typescript redacts their contents from console and file logs, telemetry, query results, and CSV exports.

CLI messages and Jinja `log()` calls write to `logs/dbt.log` by default; pass `info=true` to `log()` to also print that message to stdout. Jinja `print()` is enabled by default and writes to the log and stdout, including with `--quiet`. Set `flags.print` in `dbt_project.yml` or use `DBT_ENGINE_PRINT` to choose the default. Set `--log-format default|text|json|otel` and `--log-level debug|info|warn|error|none` to configure logs; `--debug` (`-d`) includes debug logs, and `--quiet` (`-q`) suppresses routine console logs while keeping printed messages and resource lists visible. Use `--log-format-file default|text|json` and `--log-level-file trace|debug|info|warn|error|none` to set the file format and minimum severity. The file severity defaults to `debug`. Environment variables use the `DBT_ENGINE_LOG_*`, `DBT_ENGINE_DEBUG`, and `DBT_ENGINE_QUIET` names; project `flags` and the profile `config` can also set these values.

OpenTelemetry output includes invocation, command-phase, node, and log records. Set `--log-format otel` to stream records to stdout, `--otel-file-name telemetry.jsonl` to write JSONL under the logs directory, or `--otel-parquet-file-name telemetry.parquet` to write Parquet under `target/metadata`. To export records to an OpenTelemetry collector, set `OTEL_EXPORTER_OTLP_ENDPOINT` and pass `--export-to-otlp`; file and collector exports can be combined.

Anonymous usage statistics follow dbt v2 defaults and are enabled for each invocation. Events include command outcomes, resource run durations, hashed project and resource identifiers, a hash of compiled model code, and the operating system and Node.js versions. Raw SQL, model names, and warehouse credentials are not sent. A random local user identifier in `.user.yml` beside `profiles.yml` connects invocations from the same profile directory. Choose the setting with `flags.send_anonymous_usage_stats` in project or user settings, `config.send_anonymous_usage_stats` in `profiles.yml`, `--send-anonymous-usage-stats` or `--no-send-anonymous-usage-stats`, or `DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS`; `DO_NOT_TRACK=1` opts out. Set `VORTEX_BASE_URL` and `VORTEX_INGEST_ENDPOINT` to use a custom endpoint, or `VORTEX_DEV_MODE=true` to write event payloads as JSONL for local inspection.

Define project-wide Jinja variables in `vars.yml` with a top-level `vars:` mapping, or in the `vars:` section of `dbt_project.yml`. `vars.yml` is loaded before project configuration, so `{{ var('name') }}` can set project config values. Use `var.has_var('name')` to check whether a CLI, project, or package-scoped variable is defined before rendering a conditional. Use `--vars '{name: value}'` to override project defaults; package-scoped values in `vars.yml` can provide different defaults for installed projects. Variables inside the `vars:` section are literal YAML values.

Partial parsing is enabled by default. Repeated commands reuse cached discovery data and Jinja parse results from `target/partial_parse.bin`; changed resources and their downstream dependents are parsed again. Project, profile, package, macro, variable, and environment changes refresh the relevant parse state. Set `flags.partial_parse` in `dbt_project.yml`, or use `DBT_ENGINE_PARTIAL_PARSE` or `DBT_PARTIAL_PARSE` to choose the setting for each environment. For large builds, the experimental `dbt-typescript build --use-fast-test-edges` option reduces test-ordering edges; set `DBT_ENGINE_USE_FAST_TEST_EDGES` to choose this behavior from the environment. Configure the native SQL scanner used for ephemeral CTE injection with `--sqlparse '{MAX_GROUPING_DEPTH: 200, MAX_GROUPING_TOKENS: 20000}'` or `DBT_ENGINE_SQLPARSE`; omitted limits remain unset.

Run `dbt-typescript parse --show-all-deprecations` to see every deprecation notice found while parsing the project.

Use a project-root `.dbtignore` file with `.gitignore` patterns to omit local-only and generated files from project discovery, SQL quality scans, documentation assets, and skill installation. Changes to `.dbtignore` refresh partial-parse input state.

Projects and packages can ship skills under `skill-paths` (default: `skills/`). Set root-project `flags.ai_provider`, `DBT_ENGINE_AI_PROVIDER`, or `--ai-provider` to choose the destination. `deps` and project commands install validated skill copies with source metadata; the root project's `skills:` config can enable or disable package and individual skills. `clean` removes installed copies while preserving hand-authored skills.

The TypeScript static parser is enabled by default for SQL models that use literal `ref()`, `source()`, and `config()` calls. It extracts those calls without rendering the full model during parsing. Set `flags.static_parser`, `DBT_ENGINE_STATIC_PARSER`, or `DBT_STATIC_PARSER` to choose the parser default, or select the invocation behavior with `--static-parser` or `--no-static-parser`. Models outside the static pattern continue through the full Jinja renderer.

Resource configuration under `models:`, `seeds:`, and `snapshots:` can use the selected profile’s `target` values, such as `target.name`, `target.schema`, `target.type`, and `target.threads`, along with `dbt_version`.

Set `query-comment` in `dbt_project.yml` to add Jinja-rendered metadata to warehouse queries. The default comment is JSON with the dbt version, profile, target, and resource ID. Custom comments can use `node`, `target`, `run_started_at`, `invocation_id`, and CLI variables passed with `--vars`. Use `append: true` to place the comment after SQL, or `job-label: true` to apply comment metadata and model labels as BigQuery job labels.

`run-operation` invokes a project or package macro with YAML keyword arguments, or compiles and executes a one-off SQL or Jinja statement with `--sql`.

Use `--warn-error` or `--warn-error-options` to promote selected dbt warnings to errors. Configure warning names under `flags.warn_error_options` in `dbt_project.yml`, or override project settings with `DBT_WARN_ERROR_OPTIONS`. Warning options support `error`, `warn`, and `silence` lists; `error: all` promotes every warning, and `warn` keeps listed warnings at warning level.

Unmatched selection criteria and commands with no selected resources report the `NoNodesForSelectionCriteria` and `NoNodesSelected` warnings. Configure either name in `warn_error_options` to promote or silence it.

## SQL static analysis

Rendered model SQL uses `baseline` analysis by default. Baseline checks SQL syntax and reports findings as warnings. Use `--static-analysis strict` to validate selected models and their upstream model schemas before materialization; strict analysis also derives column types and column lineage for Information Schema artifacts. Seed types are inferred from the full CSV, with configured `column_types` and YAML column types taking precedence. During `dbt-typescript test` and `dbt-typescript build`, strict analysis checks unit-test model SQL against each test's fixture schema and analyzes SQL fixtures before execution. Use `--static-analysis off` to skip analysis for a command. The CLI flag overrides model configuration, and `DBT_STATIC_ANALYSIS` sets the command-wide mode.

Configure individual models or resource paths with `static_analysis`:

```yaml
models:
  analytics:
    staging:
      +static_analysis: strict
```

`static_analysis_config.schema_origin` selects where strict analysis reads a resource's columns. Sources use remote warehouse schemas by default; models and snapshots use analyzed SQL schemas. Set the origin to `local` when YAML declares every column with a `data_type`. For example:

```yaml
models:
  analytics:
    staging:
      +static_analysis_config:
        schema_origin: local
```

Remote source schemas use adapter column metadata and the project schema cache. Set `+sync.schema_refresh_interval` to choose how often cached schemas refresh. During `compile` and `check`, `get_relation` and `load_relation` answer a local model's lookup of its own target as a table relation.

When strict mode has run, `dbt-typescript compile --static-analysis strict --generate-info-schema` writes inferred column types to `dbt.node_columns` and lineage to `dbt.column_lineage`. Static analysis uses the target adapter's SQL dialect; DuckDB, PostgreSQL, Athena, BigQuery, Snowflake, Redshift, Databricks, Spark, Trino, and Starburst dialects are supported. Snowflake model function calls (`model!method(...)`) are analyzed with a `VARIANT` return type while their arguments remain available for schema checks.

Pass `--state <manifest-or-directory> --defer` to resolve unselected `ref()` calls against relations in a saved manifest. `--favor-state` prefers those saved relations when both the current project and state define a relation; `DBT_ENGINE_FAVOR_STATE`, `--favor-state`, and `--no-favor-state` set the invocation default. Selected resources and ephemeral models keep their current project relations, and `retry` carries the state options forward.

Use `--defer-state <manifest-or-directory>` with `--defer --state` when change comparison and deferred relation lookup should use different saved manifests. Without it, deferral uses the `--state` manifest. The `DBT_ENGINE_STATE`, `DBT_ENGINE_DEFER`, and `DBT_ENGINE_DEFER_STATE` environment variables provide the same defaults for automated runs.

Use `dbt-typescript clone --state <manifest-or-directory>` to create pointer views for selected models from a saved manifest. Existing target relations are reused; `--full-refresh` replaces them with views over the saved relations.

Use `--state <manifest-or-directory>` with `--select state:new`, `state:old`, `state:modified`, or `state:unmodified` to compare current resources with a saved manifest. `state:modified` also supports the `body`, `configs`, `relation`, `contract`, `persisted_descriptions`, and `macros` subselectors.

Seed state comparison checks contents below 1 MiB and file paths for seeds at least 1 MiB.

Run freshness in the current and saved environments to write `sources.json` in both artifact directories, then use `dbt-typescript build --select source_status:fresher+ --state <saved-artifacts>` to build sources with newer loaded timestamps and their downstream resources.

Select models and functions by filename with `--select file:stg_orders.sql` or the shorthand `--select stg_orders.sql`. Use `--select unit_test:orders_with_zero_items` to select a unit test; graph operators compose with both methods.

Define reusable selections in a project-root `selectors.yml` file and reference them with `--select selector:<name>`. Definitions support CLI-style expressions, method/value mappings, unions, intersections, exclusions, and graph expansion. A selector marked `default: true` supplies selection criteria to unqualified commands, including `docs generate`.

Property YAML and `selectors.yml` can call custom project macros. Selector defaults can use `target` and the `as_bool` filter to choose criteria for the active profile target.

Indirectly selected data and unit tests use eager selection by default. Set `flags.indirect_selection` in `dbt_project.yml` or `~/.dbt/user_settings.yml` for a project-wide default, set `DBT_ENGINE_INDIRECT_SELECTION` for a command default, or pass `--indirect-selection eager|cautious|buildable|empty` for one invocation. A full YAML selector criterion can set its own mode for that criterion.

When the state directory also contains `run_results.json`, use `result:error`, `result:fail`, `result:warn`, or the other recorded result statuses to select resources from that invocation.

`docs generate` compiles the project, writes `manifest.json`, `catalog.json`, and the dbt Information Schema, and creates a searchable documentation site in `target/`. Configure `asset-paths` in `dbt_project.yml` to copy project images and other static files into the site while preserving their project-relative paths. The site includes `assets/` and a Parquet index in `index/`; the browser queries project metadata with DuckDB-WASM and provides an interactive project lineage graph for models, seeds, snapshots, sources, analyses, tests, exposures, metrics, semantic models, and saved queries. Select a graph node to open its resource details. Use `docs generate --no-compile` to export the existing site and index. `--output-dir` writes a complete copy for static hosting, and `docs serve` previews the site locally on port 8580 and opens it in a browser. Configure the preview with `--host`, `--port`, `DBT_DOCS_HOST`, `DBT_DOCS_PORT`, or `DBT_DOCS_TARGET_PATH`; the docs-only `DBT_DOCS_TARGET_PATH` takes precedence for `docs serve`. `--target-path` and `DBT_ENGINE_TARGET_PATH` set the artifact directory for project commands. `--no-open` keeps the URL in the terminal for manual browser access.

`compile` continues through independent resources when a node fails during compilation, skips its downstream resources, writes successful compiled outputs, and returns a nonzero status with the affected resources recorded in `run_results.json`.

`clean` removes the configured output directory and project clean targets while preserving configured resource paths. Targets outside the project directory are reported and left in place.

DuckDB and PostgreSQL execution adapters support view, table, and ephemeral models, CSV seeds, timestamp and check snapshots, and incremental append, merge, delete+insert, and microbatch strategies with column schema-change modes. DuckDB also supports external models backed by CSV, JSON, and Parquet files. Snapshots support `hard_deletes: ignore`, `invalidate`, and `new_record`, plus custom metadata column names and `dbt_valid_to_current`. PostgreSQL and ClickHouse support materialized view models; PostgreSQL refreshes existing materialized views on regular runs and rebuilds them with `--full-refresh`. Configure PostgreSQL materialized-view indexes with `columns`, `unique`, and `type`; `on_configuration_change: apply|continue|fail` controls how index changes are reconciled. ClickHouse supports managed or external target tables, named view blocks, catchup control, refresh schedules, and enforced column contracts. ClickHouse table targets of project-managed materialized views preserve their data during regular runs; `mv_on_schema_change` supports `fail`, `ignore`, `append_new_columns`, and `sync_all_columns`, defaulting to `fail`. Set `repopulate_from_mvs_on_full_refresh: true` to replay managed view queries into a staged table during `--full-refresh`. ClickHouse views support `sql_security: definer` with an explicit `definer`, or `sql_security: invoker`. ClickHouse table models support data-skipping indexes and query or index projections; index projections use syntax suited to the connected server version. Enforced ClickHouse contracts support per-column codecs and TTL, including when incremental schemas evolve. ClickHouse dictionary models support typed fields, primary keys, ClickHouse or HTTP sources, layout and refresh configuration, optional range clauses, credential overrides, and cluster-aware DDL. ClickHouse `distributed_table` and `distributed_incremental` models create shard-local tables and distributed proxies, support configurable local suffixes, database prefixes, and sharding keys, and require a cluster plus synchronous distributed inserts. Distributed incremental models support append, legacy, delete+insert, and insert_overwrite strategies. Resource selection supports names, tags, test names, resource types, nested config values, paths, `+` and `@` graph expansion, depth limits, and `--exclude`. Use `--resource-type <type>` to include a resource kind and `--exclude-resource-type <type>` to omit one; repeat either flag or pass a quoted whitespace-separated list. `DBT_RESOURCE_TYPES` and `DBT_EXCLUDE_RESOURCE_TYPES` set selection defaults, with `DBT_ENGINE_RESOURCE_TYPES` and `DBT_ENGINE_EXCLUDE_RESOURCE_TYPES` accepted as aliases. Command-line flags take precedence.

DuckDB `table_function` models create late-bound table macros for reusable parameterized queries. Set `parameters` to a comma-separated string or a list of parameter names, then invoke the model with `{{ ref('model_name') }}(value)`; zero-parameter table functions use `{{ ref('model_name') }}()`.

DuckDB table and incremental models accept `indexes` entries with a `columns` list and optional `unique: true`, for example `indexes: [{ columns: ["customer_id"], unique: true }]`.

PostgreSQL table and incremental models also accept `indexes` entries with `columns`, `unique`, and `type`; configured indexes are reconciled on each run.

DuckDB Python models support `table`, `incremental`, and `external` materializations and receive DuckDB relations through `dbt.ref()` and `dbt.source()`, plus `dbt.this`, `dbt.is_incremental`, `dbt.config.get()`, and `dbt.config.meta_get()`. External models write their returned relation to the configured local or remote file location and expose the result as a DuckDB view. Install the DuckDB Python package and model dependencies in the selected Python environment. Set `python_interpreter` on the DuckDB profile target to choose its executable; `DBT_PYTHON_EXECUTABLE` can set the executable for a run, and `python3` is the default.

DuckDB Python models can also run on MotherDuck Flights. Set `submission_method="flight"` in `dbt.config()` for an individual model, or enable Flights by default in the DuckDB profile and opt individual models into local execution with `submission_method="local"`:

```yaml
flights:
  enabled_by_default: true
  instance_type: F16
  timeout_sec: 3600
  poll_interval_sec: 2
  requirements:
    - pandas==2.2.3
```

Flight models can set `packages` and `instance_type` in `dbt.config()`. Profile requirements are combined with model packages, and model package pins take precedence. The runner keeps one Flight per model, updates it when the model source or environment changes, runs it to completion, and returns the intermediate relation to dbt's normal materialization flow. Flight names use the project, database, schema, and model alias by default; define `duckdb__flight_name(parsed_model)` in a project macro to choose another naming scheme. Flights connect to MotherDuck databases under their database names, so Flight model outputs and referenced relations resolve in the same workspace.

Merge incremental models accept `merge_update_columns` or `merge_exclude_columns` to choose which columns are updated when a source row matches an existing row. `incremental_predicates` adds SQL expressions to merge matches and delete+insert deletions; merge expressions can reference `DBT_INTERNAL_DEST` and `DBT_INTERNAL_SOURCE`.

Define a custom incremental strategy with a `get_incremental_<name>_sql(arg_dict)` macro and set `incremental_strategy: <name>`. The macro receives `target_relation`, `temp_relation`, `unique_key`, `dest_columns`, and `incremental_predicates`; return the SQL statement that writes the staged rows to the target. `dest_columns | map(attribute="name")` and `get_quoted_csv(...)` are available for building quoted column lists. Custom strategies run on DuckDB, PostgreSQL, ClickHouse, Snowflake, Redshift, Databricks, Trino, and Starburst. With batched execution enabled, a project-defined `get_incremental_microbatch_sql` macro runs for each batch and can read `model.batch.id`, `model.batch.event_time_start`, and `model.batch.event_time_end`.

Use `dbt-typescript run --empty` or `dbt-typescript build --empty` to execute model SQL while limiting `ref()` and `source()` inputs to zero rows. `DBT_ENGINE_EMPTY`, `--empty`, and `--no-empty` set the invocation default, and the flag also creates seeds with their configured schema and zero data rows. Enable alias-preserving relation names for zero-row `ref()`, `source()`, and `this` relations on DuckDB, BigQuery, Databricks, Redshift, Snowflake, and Spark with this project flag:

```yaml
flags:
  use_v2_empty_sql_rewrite: true
```

For seeds, `dbt-typescript seed --empty` creates tables with the configured or inferred column schema and zero data rows; `build --empty` applies this to selected seeds as well. The flag is preserved by `retry`.

ADBC Athena, BigQuery, Exasol, Snowflake, Redshift, Databricks, and Spark snapshots support timestamp and check strategies with `hard_deletes: ignore`, `invalidate`, and `new_record`. Athena snapshots support `table_type: hive` and `iceberg`; Spark snapshots use `file_format: delta`, `iceberg`, or `hudi`; Databricks defaults to `delta` and also supports `hudi`.

Databricks models with `table_format: iceberg` use Iceberg-compatible Delta tables by default. Set `flags.use_managed_iceberg: true` in `dbt_project.yml` or `user_settings.yml` to create managed Iceberg tables in Unity Catalog.

Model, seed, and snapshot `grants` configs reconcile configured privileges with existing grants on BigQuery, ClickHouse, Databricks, Exasol, PostgreSQL, Redshift, Snowflake, Spark Connect, Trino, and Starburst.

Versioned models define shared properties plus per-version configuration and columns in schema YAML. Version files follow the `<model>_v<version>.sql` convention or set `defined_in`; unpinned `ref()` calls resolve to `latest_version`, while `version=` and `v=` pin a reference. The latest version also creates a pointer view by default; configure `flags.latest_version_pointer_enabled_by_default` in `dbt_project.yml` or `latest_version_pointer.enabled` per model to control it. Set `latest_version_pointer.alias` or override `generate_latest_version_pointer_alias` to customize its name. Select every version by the model name, one version with `<model>.v<version>` or `<model>_v<version>`, and version groups with `version:latest`, `version:old`, `version:prerelease`, or `version:none` for unversioned models.

The ADBC adapter supports Athena, BigQuery, ClickHouse, Databricks, Exasol, Lake Compute, Redshift, Snowflake, Spark Connect, Trino, and Starburst targets. BigQuery, ClickHouse, Databricks, Lake Compute, Redshift, Snowflake, and Spark ADBC drivers download on first use, are verified with pinned SHA-256 checksums, and are cached in the operating system's user cache. Run `dbt-typescript system install-drivers` to pre-cache those drivers. Community ADBC drivers are available with `dbc install athena`, `dbc install exasol`, and `dbc install trino`; Trino also serves Starburst. Standard warehouse profile fields are mapped to driver options, and `adbc_uri`, `adbc_driver`, and `adbc_options` allow direct connection configuration. BigQuery incremental models default to `merge` and support partition-aware `merge`, `insert_overwrite`, and microbatch; table models support column-based and ingestion-time partitioning, clustering, partition filters and expiration, labels, and resource tags. BigQuery materialized views support partitioning, clustering, refresh controls, descriptions, labels, resource tags, expiration, and encryption keys. The project compiler, resource graph, SQL orchestration, and adapter implementations run in TypeScript; ADBC supplies the native warehouse transport. DuckDB Python models run locally with the configured Python environment. Python models also run as Snowflake Python stored procedures, on Databricks through `all_purpose_cluster` (Command API by default, with Jobs API notebook submission for notebook-scoped package installs or `create_notebook: true`), `job_cluster`, `serverless_cluster`, or reusable `workflow_job` submission, or on BigQuery through Dataproc Serverless, existing clusters, and BigQuery DataFrames. Databricks Python model submissions support package and library settings, notebook-scoped `%pip` installs, workflow task settings, and job or notebook permissions. Configure the Databricks workspace host and authenticate with a token or OAuth client credentials; cluster-based methods also use the configured cluster ID or `job_cluster_config`.

Snowflake Python models accept `packages`, `python_version`, staged `imports`, `external_access_integrations`, and `secrets`. Snowpark is included by default, with a configured Snowpark version taking precedence; integration names and secret object references preserve Snowflake identifier semantics.

Databricks Python models can opt into MLflow tracking with an `mlflow` config. Each invocation creates an MLflow run for the model, sets the Unity Catalog registry URI by default, and tags the run with its dbt relation, unique ID, package, invocation ID, and project-relative source path. Use `experiment_name` to choose the workspace experiment; Databricks workspace experiment names use absolute paths such as `/Shared/analytics/churn` and are limited to 500 characters. Use `run_name` (up to 5,000 characters) to name runs, `tags` to add project metadata, `registry_uri: databricks` to select the workspace registry, and `autolog: true` to enable MLflow autologging. Custom tag keys follow MLflow naming rules, support Unicode letters and digits, spaces, `/`, `.`, `_`, `-`, and `:`, and are limited to 250 UTF-8 bytes; custom tag values support up to 5,000 characters. The `dbt.*` namespace is generated automatically, and `run_name` sets MLflow's run-name tag. Add `mlflow>=3.0` to `packages` when the selected runtime needs an upgraded client. Model code can use the active run to log parameters, metrics, artifacts, and registered models:

```yaml
models:
  analytics:
    churn_model:
      +mlflow:
        experiment_name: /Shared/analytics/churn
        registry_uri: databricks-uc
        autolog: true
        tags:
          team: analytics
      +notebook_scoped_libraries: true
      +packages:
        - mlflow>=3.0
```

```python
import mlflow

def model(dbt, session):
    mlflow.log_param("algorithm", "random_forest")
    mlflow.log_metric("validation_accuracy", 0.94)
    return session.table("features")
```

The run name defaults to the fully qualified dbt relation. Set `mlflow: false` on an individual model to preserve a custom tracking workflow.

GenAI tracing is opt-in through `tracing.integrations`. Supported names are `ag2`, `agno`, `anthropic`, `autogen`, `bedrock`, `claude_agent_sdk`, `crewai`, `dspy`, `gemini`, `groq`, `haystack`, `langchain`, `langgraph`, `llama_index`, `litellm`, `mistral`, `openai`, `openai_agents`, `pydantic_ai`, `smolagents`, `strands`, and `typesafe`. LangGraph uses MLflow's LangChain tracing integration; OpenAI Agents uses its OpenAI integration; and the Claude Agent SDK uses its Anthropic integration. The selected autolog integrations are configured before model execution, so traces are created in the active experiment and associated with that model's MLflow run.

Add `tracing.unity_catalog` to store traces in Unity Catalog tables. Databricks' Unity Catalog trace-location API requires MLflow 3.14 or later, and Databricks binds the selected trace location to the experiment when it is created; that binding stays with the experiment. Create the catalog and schema before the first run. The identity that creates the trace location needs `USE CATALOG` on the catalog, `USE SCHEMA` and `CREATE TABLE` on the schema, and `CAN USE` on a Databricks SQL warehouse. After the four trace tables are created, grant the run identity `USE CATALOG`, `USE SCHEMA`, and `MODIFY` and `SELECT` on each table. Set `sql_warehouse_id` under `unity_catalog` to choose the warehouse for SDK trace queries; an existing `MLFLOW_TRACING_SQL_WAREHOUSE_ID` environment variable also supplies it, and the MLflow UI can select an accessible warehouse. Add the SDK packages used by the model to `packages`:

```yaml
models:
  analytics:
    churn_model:
      +mlflow:
        experiment_name: /Shared/analytics/churn
        tracing:
          integrations:
            - openai
          unity_catalog:
            catalog_name: main
            schema_name: mlflow_traces
            table_prefix: churn
            sql_warehouse_id: abc123def456
      +notebook_scoped_libraries: true
      +packages:
        - "mlflow[databricks]>=3.14.0"
        - openai
```

When using manual MLflow spans in a model, configure `unity_catalog` without `integrations` to choose the trace tables while keeping instrumentation in model code.

For Unity Catalog registration, infer a signature from the classifier inputs and predictions, and include a small example input. Given a fitted classifier and its pandas training features:

```python
from mlflow.models import infer_signature

sample_input = training_features.head(2)
signature = infer_signature(sample_input, classifier.predict(sample_input))

mlflow.sklearn.log_model(
    sk_model=classifier,
    name="churn_classifier",
    signature=signature,
    input_example=sample_input,
    registered_model_name="main.analytics_models.churn_classifier",
)
```

Grant the Databricks run identity `USE CATALOG`, `USE SCHEMA`, and `CREATE MODEL` on the destination schema. Grant `CREATE MODEL VERSION` on a registered model when the identity creates additional versions.

Athena table models support Hive `partitioned_by` columns and Iceberg partition transforms such as `bucket(user_id, 5)`. Partitioned Hive incremental models default to `insert_overwrite`; unpartitioned Hive models default to append. Set `incremental_strategy` to `append` or `merge` on Iceberg models. Athena insert batches respect the 100-partition query limit and place Hive partition columns last in the projection. Hive partition overwrite and managed S3 cleanup use AWS Glue and S3 access; set `native_drop: true` to use Athena's native drop behavior.

Athena seeds upload CSV data to S3 by default and create typed tables with CTAS. Set `seed_by_insert: true` to load seed rows with SQL insert statements; `seed_s3_upload_args` configures S3 upload options.

Athena CTAS supports Hive bucketing, text field delimiters, write compression, and Iceberg `table_properties`. Iceberg partition transforms use the `partitioned_by` config, and configured workgroups supply the Hive output location when they enforce one.

Seed CSV input uses the `delimiter` config. Athena `field_delimiter` configures the output files created with `format: TEXTFILE`.

BigQuery access tokens use a private per-user cache at `~/.dbt/cache/dbt-typescript/google-auth` with a cross-process refresh lock. Set `DBT_ENGINE_GOOGLE_AUTH_CACHE_DIR` to choose another cache directory.

Snowflake models also support `materialized: dynamic_table`. Set `snowflake_warehouse` (or use the profile warehouse), then configure `refresh_mode`, `initialize`, `cluster_by`, and `immutable_where` as needed. A `target_lag` enables Snowflake scheduling; without one, dbt refreshes the table during each run. `refresh_warehouse` and `snowflake_initialization_warehouse` can choose separate warehouses for scheduled refreshes and initialization. Dynamic Iceberg tables use the Horizon catalog and support `external_volume`, `base_location_root`, `base_location_subpath`, and `iceberg_version`.

Snowflake models also support `materialized: interactive_table`. Set `cluster_by` to one or more columns, then optionally add `target_lag` for automatic refresh. `snowflake_warehouse` selects the build warehouse; `refresh_warehouse` and `snowflake_initialization_warehouse` can direct regular and initial refreshes to separate warehouses. Supported warehouse and target-lag changes apply in place, while clustering changes and static-to-dynamic transitions rebuild the table. Interactive table relations are identified by the adapter and exposed through `is_interactive_table`.

Databricks SQL models support native Unity Catalog materialized views with `materialized: materialized_view`. Configure `partition_by`, liquid clustering, `tblproperties`, `databricks_tags`, and a `schedule` as needed. Set `on_configuration_change` to `apply`, `continue`, or `fail` to manage configuration drift. Runs refresh manually scheduled views, reconcile schedule and tag changes, and rebuild views when their query or inferred schema changes. Enforced contracts validate query columns and create the materialized view with the declared schema.

BigQuery SQL models support `materialized: materialized_view`. Configure `partition_by`, `cluster_by`, `enable_refresh`, `refresh_interval_minutes`, `max_staleness`, descriptions, labels, resource tags, `hours_to_expiration`, and `kms_key_name`. Set `on_configuration_change` to `apply`, `continue`, or `fail`; refresh settings and metadata options update in place, while partitioning and clustering changes rebuild the view. BigQuery manages automatic refreshes, and dbt runs the manual refresh procedure when automatic refresh is disabled. Use `--full-refresh` to deploy a changed materialized-view query.

BigQuery SQL jobs can use reservations configured on a profile target, in `dbt_project.yml`, or on an individual model with `config(reservation=...)`. The model setting takes precedence over the project setting, which takes precedence over the profile target. The active reservation is used for queries issued while building the model, including its hooks and schema inspection queries.

Databricks models support native Unity Catalog metric views with `materialized: metric_view`. Write the metric-view definition as YAML in the `.sql` model after the `config()` call; Jinja `ref()` values in `source:` resolve to quoted warehouse relations and add their dependencies to the project graph:

```sql
{{ config(materialized='metric_view', view_update_via_alter=true) }}

version: 1.1
source: {{ ref('orders') }}
dimensions:
  - name: order_date
    expr: order_date
measures:
  - name: order_count
    expr: count(1)
  - name: total_revenue
    expr: sum(revenue)
```

`view_update_via_alter: true` applies YAML definition changes with `ALTER VIEW` and reconciles configured `databricks_tags` and `tblproperties` in place. Metric views also support model `grants`; the default update path creates or replaces the Unity Catalog view with metrics.

Databricks streaming-table models use `materialized: streaming_table` and SQL queries such as `SELECT * FROM STREAM {{ ref('events') }}`. Configure `partition_by`, `liquid_clustered_by` or `auto_liquid_cluster`, `tblproperties`, and `databricks_tags` as needed. A `schedule` can use `cron`, `every`, or `on_update`; `on_configuration_change` accepts `apply`, `continue`, or `fail`. Runs refresh manually scheduled tables and reconcile query and configuration changes for existing streaming tables.

BigQuery Python models use Dataproc Serverless by default. Configure `gcs_bucket` and `dataproc_region` on the profile target or model; for `submission_method: cluster`, also set `dataproc_cluster_name` and prepare the cluster with the Spark BigQuery connector. Serverless submissions accept `dataproc_batch` settings, and both modes honor the Python model `timeout` config. Set `submission_method: bigframes` and configure `gcs_bucket` and `compute_region` to run models with BigQuery DataFrames on Colab Enterprise. BigFrames models can also set `notebook_template_id`, `packages`, and `timeout`; if no template is specified, the adapter reuses or creates a ONE_CLICK runtime template.

BigQuery projects can set `flags.bigquery_noop_alter_relation_comment: true` to keep relation descriptions in the creation statement and skip the separate relation-comment statement.

For BigQuery sources with wildcard table identifiers, set `flags.bigquery_reject_wildcard_metadata_source_freshness: true` to use query-based freshness with `loaded_at_field` or `loaded_at_query`.

SQL, Python, and JavaScript scalar UDFs are discovered under `functions-paths` (default: `functions`) and described in YAML with argument and return types. Reference a UDF in SQL with `{{ function('function_name') }}`; the function becomes a DAG dependency and `build` creates it before dependent models. SQL UDF execution is available for DuckDB, PostgreSQL, BigQuery, Snowflake, Redshift, and Databricks. Python UDF execution is available for BigQuery, Snowflake, and Databricks; JavaScript UDF execution is available for BigQuery and Snowflake. SQL aggregate UDFs run on BigQuery, and Python aggregate UDFs run on Snowflake. Function overloads are grouped into one DAG node and support SQL on PostgreSQL and Snowflake, plus Python and JavaScript on Snowflake; retries resume failed overload definitions.

Microbatch incremental models use `event_time`, `begin`, and `batch_size` (`hour`, `day`, `month`, or `year`) to schedule independent UTC windows. Direct upstream `ref()` and `source()` relations with an `event_time` config are filtered to the active window; call `.render()` to use a relation without that filter. Use `--event-time-start` and `--event-time-end` together for a backfill; `DBT_ENGINE_EVENT_TIME_START` and `DBT_ENGINE_EVENT_TIME_END` set the same command defaults. Each batch is recorded independently so `dbt-typescript retry` can resume failed windows. Custom `get_incremental_microbatch_sql` strategies run once per event-time batch. PostgreSQL microbatch models require `unique_key`; BigQuery and Spark microbatch models require `partition_by`, with BigQuery partition granularity matching `batch_size`. BigQuery and Snowflake microbatch models auto-detect parallel batches, with `concurrent_batches: true` or `false` as an override. Auto-detection keeps models that use `{{ this }}` sequential; parallel execution runs middle batches up to the configured `threads`, with the first and last batches in sequence.

Use `dbt-typescript run --sample "3 days"` or `dbt-typescript build --sample "{'start': '2025-01-01', 'end': '2025-01-08'}"` to build with a relative or fixed UTC event-time window. Relative windows accept hours, days, months, and years; fixed windows use `start` and `end`. `DBT_ENGINE_SAMPLE` sets a default window. `ref()` and `source()` inputs with `event_time` are filtered to the selected window, and `.render()` reads the full relation. Seeds load normally and are sampled when referenced downstream. Python models keep their normal execution behavior, and `retry` preserves the original absolute window.

Enforce model contracts with `config.contract.enforced: true` and a `data_type` for every declared column. Builds validate the compiled query's complete set of column names and data types before materialization. Table and view outputs follow the declared column order, and incremental writes map fields by name. DuckDB and PostgreSQL support contracts on table and view models, plus incremental models configured with `on_schema_change: append_new_columns` or `fail`. Declare `not_null`, `unique`, `primary_key`, `foreign_key`, `check`, or `custom` constraints on contracted table and incremental models; constraint enforcement follows each adapter's DDL support. View contracts validate column names and types. Incremental models that append newly constrained columns use `--full-refresh` to create them with the declared constraints. The `alias_types` contract setting defaults to `true` and can be set to `false` when a model uses warehouse-specific type names.

BigQuery, ClickHouse, Databricks, Redshift, Snowflake, and Spark Connect also support enforced column and type contracts on incremental models with `on_schema_change: append_new_columns` or `fail`.

Databricks streaming-table contracts validate declared column names and data types and create the table with the declared schema.

BigQuery contracts enforce `not_null` columns and retain `primary_key` and `foreign_key` declarations as warehouse metadata. Constraint warnings follow each type's support, and `warn_unsupported` and `warn_unenforced` control those messages.

Adapters implement the exported `DbtAdapter` interface. Applications can register one with `registerAdapter(type, factory)`. The CLI also loads `dbt-adapter-<type>` packages that export `createAdapter(profile)`; set `adapter-package` on a profile target or `DBT_ADAPTER_PACKAGE` to use a package with another name. Adapters can declare project-level flag schemas with `projectFlagTypes`, mapping flag names to `boolean`, `string`, `string-list`, `integer`, `mapping`, or `indirect-selection`. Adapters that capture SQL at their driver connection can set `tracksAdapterQueriesAtConnection` and record each statement with the supplied query-comment runtime's `trackAdapterQuery` method.

PostgreSQL profiles use `type: postgres` with the standard `host`, `user`, `password`, `dbname`, `schema`, and `threads` settings. Connection settings include `sslmode`, client certificates, `search_path`, and `role`.

Exposure metadata is discovered from model property YAML files, written to the manifest and documentation page, and connected to its `ref()` and `source()` dependencies. Use `dbt-typescript ls --select +exposure:<name>` to inspect an exposure and its upstream resources; `run`, `build`, `test`, `compile`, `seed`, and freshness selection use the same dependency graph.

Groups are discovered from model property YAML files, validated against grouped resources, and written with their owners and metadata to `manifest.json`. Use `--select group:<name>` to select grouped resources. Model access defaults to `protected`; `private` models are scoped to their group, and `public` models can be referenced across package boundaries. Installed packages can set `restrict-access: true` to make public models their cross-package reference interface.

Semantic Layer definitions support dbt v1.12's model-embedded YAML and the legacy standalone format. Semantic model names keep `__` available for qualified dimension references; names such as `orders` and `customer_lifecycle` work well. Discovery builds semantic model resources from entities, dimensions, measures, and derived semantics, resolves metric dependencies into the resource graph, and writes metrics and semantic models to `manifest.json`. Use `dbt-typescript ls --select semantic_model:*` to list semantic models, `dbt-typescript ls --select +metric:<name>` to inspect a metric's upstream resources, and `docs generate` to include semantic models and metrics in the documentation page.

Saved queries are discovered from `saved_queries` entries in property YAML, inherit `saved-queries` project configuration, resolve their metric dependencies, and appear in the manifest, the `dbt.saved_queries` Information Schema view, and generated documentation. Use `mf-typescript list saved-queries` to view saved query metrics and descriptions; add `--show-exports` or `--show-parameters` to include export names or full query parameters. Use `dbt-typescript ls --select saved_query:*` to list them or `dbt-typescript ls --select +saved_query:<name>` to inspect their upstream resources. MetricFlow `Dimension`, `TimeDimension`, `Entity`, and `Metric` expressions inside saved-query YAML are preserved for query planning.

MetricFlow commands run with the dbt v2 entry point `dbt-typescript sl <command>`, the standalone `mf-typescript <command>`, or the `dbt-typescript mf <command>` compatibility alias. Use `dbt-typescript sl validate` to validate semantic models, metrics, and saved queries; `dbt-typescript sl list metrics`, `dbt-typescript sl list dimensions --metrics <name>`, and `dbt-typescript sl list entities --metrics <name>` to explore semantic resources. `dbt-typescript sl query` plans SQL from semantic models and metrics, executes it through the configured warehouse adapter, and supports saved queries, grouped dimensions, time grains, filters, ordering, row limits, CSV output, SQL compilation, and dataflow summaries. Query and metric filters can compare a metric grouped by one or more entities with `{{ Metric('bookings', ['listing']) }}`; the grouped aggregate is joined to the source rows before the filter is applied. Derived metrics can combine simple inputs with cumulative metric results while retaining cumulative time-spine calculations. Cumulative metrics support `period_agg: sum` to sum values across each requested coarser time bucket, alongside `first`, `last`, and `average`. Percentile metrics accept the current `percentile` and `percentile_type` fields as percentages (for example, `95` for p95) or fractional values below `1`; legacy measure `agg_params.percentile` uses fractional values (for example, `.99`). SQL is rendered for each adapter's supported percentile mode.

Snowflake Account Usage analytics are available from TypeScript and the `dbt-typescript snowflake analytics` command. Run `dbt-typescript snowflake analytics warehouse-usage --start-time 2026-12-01 --end-time 2026-12-09` for daily credit usage by warehouse, including compute, cloud services, query-attributed compute, and estimated idle compute. Run `dbt-typescript snowflake analytics query-performance --start-time 2026-12-01 --end-time 2026-12-09 --warehouse ANALYTICS_WH` for query counts, success rates, p50 and p95 execution time, cache reads, queue time, bytes scanned, and spill by warehouse. Both reports accept `--grain hour|day`, `--limit`, `--output table|json|csv`, `--csv <file>`, and `--compile`; query performance also accepts `--user` and `--query-tag`. Time ranges include the start and exclude the end. The commands use the Snowflake profile in the current dbt project.

The TypeScript API exports `planSnowflakeWarehouseUsageQuery`, `planSnowflakeQueryPerformanceQuery`, `querySnowflakeWarehouseUsage`, and `querySnowflakeQueryPerformance` from `dbt-typescript`. Requests use an explicit ISO `startTime` and `endTime`, with an optional warehouse, time grain, and row limit. Query performance supports optional user and query-tag filters. The query functions set the connection session timezone to UTC and use Snowflake Account Usage views, which retain up to 365 days of history. Warehouse usage requires the `USAGE_VIEWER` database role; query performance requires `GOVERNANCE_VIEWER`. Account Usage data refreshes on Snowflake's schedule, typically 45 minutes to 3 hours; warehouse cloud-services credits can take up to 6 hours. Warehouse reports use credits, so multiply them by the account's credit rate to estimate currency cost. For invoice reconciliation after the cloud-services credit adjustment, use Snowflake's [`METERING_DAILY_HISTORY`](https://docs.snowflake.com/en/sql-reference/account-usage/metering_daily_history) view. For hybrid-table latency percentiles, Snowflake's [`AGGREGATE_QUERY_HISTORY`](https://docs.snowflake.com/en/sql-reference/account-usage/aggregate_query_history) view records every execution. Reports query [`WAREHOUSE_METERING_HISTORY`](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history) and [`QUERY_HISTORY`](https://docs.snowflake.com/en/sql-reference/account-usage/query_history).

For a TypeScript call, connect a Snowflake adapter created from the project's loaded profile, then call the report function:

```ts
import { createAdapterForProfile, querySnowflakeWarehouseUsage } from "dbt-typescript";

const adapter = await createAdapterForProfile(profile, { baseDirectory: project.root });
if (!adapter) throw new Error("Snowflake adapter is unavailable");
await adapter.connect(profile);
try {
  const usage = await querySnowflakeWarehouseUsage(adapter, {
    startTime: "2026-12-01",
    endTime: "2026-12-09",
    grain: "day"
  });
  console.log(usage.columns, usage.rows);
} finally {
  await adapter.close();
}
```

Resource `pre-hook` and `post-hook` SQL runs around model, seed, and snapshot builds. Project `on-run-start` and `on-run-end` hooks wrap compile, docs generation, run, build, seed, snapshot, and test commands. Hooks from installed packages run before root project hooks.

Custom materializations are defined with `{% materialization name, default %}` blocks in `macros/`, with adapter-specific blocks available for warehouse behavior. `run` and `build` dispatch materializations using package and adapter precedence, and provide `sql`, `target_relation`, `existing_relation`, `pre_hooks`, and `post_hooks`. The materialization context supports `config.get()`, `config.require()`, `config.meta_get()`, `config.meta_require()`, `statement`, `load_result`, transaction-aware `run_hooks`, relation APIs, and adapter transaction controls.

Statement and macro query results expose agate-style tables with `select()`, `limit()`, `distinct()`, `rename()`, `group_by()`, and `join()`. `rename(slug_columns=true, slug_rows=true)` creates Unicode-aware unique names and accepts a custom `separator`.

Model, seed, and snapshot `schema` configs use dbt's target-prefixed schema naming rule. A project `generate_schema_name` macro can customize the result, and an explicit snapshot `target_schema` selects its schema directly.

Unit tests are discovered from model property YAML files and run with `dbt-typescript test` or `dbt-typescript build`. They support inline dictionary, CSV, and SQL fixtures, fixture files under the configured test paths, `ref()` and `source()` inputs, and `test_type:unit` selection. Unit tests for versioned models run against each enabled version by default; use `versions.include` or `versions.exclude` to choose the versions to cover.

Generic data test arguments accept the top-level form used by existing projects and emit a deprecation warning. Nest arguments under `arguments:` in new definitions; set `flags.require_generic_test_arguments_property: true` to enforce the nested form.

Snowflake and BigQuery unit tests can use `compute: local` to run in an isolated in-memory DuckDB session. Enable local execution with `DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS=true`, then set `config.compute: local` on a unit test or `+compute: local` under `unit_tests` in `dbt_project.yml`. Local runs promote static analysis to strict and translate common date, null-handling, conditional, and identifier-quoting SQL forms in TypeScript.

`dbt-typescript build` runs all selected unit tests before the rest of the DAG, then schedules selected models, seeds, snapshots, and data tests in dependency order. Data tests run after their parent resources, and successful tests gate downstream builds.

Define project checks as SQL files under `checks/` and describe them with a `checks:` list in a properties YAML file in that path. Checks render with `info_schema('<view>')` against the project manifest in a local in-memory DuckDB. `dbt-typescript check` runs every enabled check; pass check names to run selected checks, and use `--select` to filter result rows for selected project resources. Check severity defaults to `error`; `warn` reports findings while allowing the build to continue. `dbt-typescript build` runs checks before connecting to the configured warehouse, and `--skip-checks` runs the build without that preflight.

`run`, `build`, and `dbt-typescript docs generate` write the project Information Schema as versioned Parquet files under `target/info_schema/v1/` by default. Add `--write-index` to `parse` or `compile` to export it at those stages; `--generate-info-schema` remains an alias. Add `--generate-info-schema` to `freshness` or `source freshness` to include the invocation's checks in `dbt_rt.freshness`. The `dbt.hooks` table lists configured `on-run-start` and `on-run-end` operations, and `dbt.project_env_vars` lists environment variable names referenced through `env_var()` in the project. The `dbt_rt.adapter_queries` table records SQL sent through built-in adapter connections and custom adapter execution calls, along with timing, errors, and available query metrics. Runtime tables retain rows across invocations, and `dbt_rt.run_results_latest` shows each resource's latest result. Use `--info-schema-dir <path>` to choose another base directory for writing and querying the schema. Set `DBT_ENGINE_GENERATE_INFO_SCHEMA` or `DBT_ENGINE_INFO_SCHEMA_DIR` for automated workflows.

Add `--write-catalog` to include warehouse column types and source columns in `dbt.node_columns`; runtime exports also include the discovered relations in `dbt_rt.relations`.

`dbt-typescript retry` reads `target/run_results.json` and resumes the previous `build`, `check`, `clone`, `compile`, `docs generate`, `run`, `seed`, `snapshot`, `test`, or `run-operation` command from its failed and skipped resources. Pass `--select`, `--exclude`, or `--selector` to focus a retry on matching failed resources.

Schema data tests for `unique`, `not_null`, `accepted_values`, `relationships`, `aggregated_not_null`, and `aggregated_unique` are represented as selectable test nodes and appear in the manifest alongside singular SQL tests. Aggregated tests take a model-level `arguments.column_names` list and honor the `aggregated_test_skip_column_names` project variable. Custom generic tests in `macros/` or `tests/generic/` compile through their `test` blocks, support standard `model` and `column_name` arguments, and can override built-in test logic. Data tests support keyed YAML definitions and the `test_name` form with explicit names, descriptions, and `arguments`. Test configuration supports severity levels for warning and error outcomes.

Data tests support `fail_calc`, `error_if`, `warn_if`, `where`, row limits, project-level `data_tests` configuration, and stored failure results. A model `sql_header` is rendered before SQL statements that evaluate the model query in built-in table, view, and incremental materializations, including contract checks and microbatch batches. Data test `sql_header` is rendered before each generic, singular, and unit test execution statement. Generic test macros can call `get_where_subquery(model)` to apply the configured `where` filter. Use `--store-failures`, `--no-store-failures`, or `DBT_ENGINE_STORE_FAILURES` to configure failure-row storage; `store_failures: true` on a resource enables its audit table in the `<target-schema>_dbt_test__audit` schema. Set `store_failures_as` to `table`, `view`, or `ephemeral` to choose the result storage mode; `ephemeral` is the default.

Run `dbt-typescript build --batch-tests` or `dbt-typescript test --batch-tests` to batch compatible built-in `unique` and `not_null` tests for the same model into one warehouse statement. Each test keeps its own result in `run_results.json`. Set `DBT_ENGINE_BATCH_TESTS=true` for automated runs or `flags.batch_tests: true` in `dbt_project.yml`; the command flag takes precedence over the environment value, which takes precedence over the project setting.

Use `--fail-fast` or `-x` with `run`, `build`, `snapshot`, `test`, `seed`, or `clone` to stop scheduling after the first execution error or failing test. Warehouse calls already in progress settle, and unstarted selected resources are recorded as skipped so `retry` can resume them. Set `flags.fail_fast: true` in `dbt_project.yml` or `DBT_ENGINE_FAIL_FAST=true` for a default; `--no-fail-fast` keeps independent resources running.

Markdown `{% docs %}` blocks are discovered from `docs-paths`, written to the manifest, and available through `doc()` references in resource descriptions and Jinja.

Project parsing writes a dbt manifest v12 artifact to `target/manifest.json`, a semantic manifest v0 artifact to `target/semantic_manifest.json`, an Apache Ossie 0.1.1 semantic document to `target/osi_document.json`, and parsing timings to `target/perf_info.json` when running `dbt-typescript parse`. Compiled SQL is written under `target/compiled/`, and executed model, snapshot, and singular-test SQL is written under `target/run/`.

`compile`, `docs generate`, `run`, `build`, `run-operation`, `show`, `snapshot`, `seed`, and `test` write `target/run_results.json` with per-resource statuses, execution timing, and invocation metadata.

SQL files in `analyses/` compile with `ref()` and `source()` support. They appear in `dbt-typescript ls` and compile to `target/compiled/<package>/analyses/` for use in analysis workflows.

Use `dbt-typescript show --select <model>` or `dbt-typescript show --inline "select ..."` to preview warehouse query results. Python models run into a temporary relation that is removed after the preview. Use `dbt-typescript show --info models` or an inline query with `{{ info_schema('models') }}` to query project metadata locally. Query runtime history with `dbt-typescript show --info dbt_rt.run_results`, `dbt-typescript show --info dbt_rt.invocations`, or `{{ info_schema('dbt_rt.run_results') }}` in an inline query. Both query forms return five rows by default; `--limit` and `--output json` customize the result.

Freshness checks run configured `on-run-start` and `on-run-end` project hooks and use warehouse relation metadata where the adapter supports it. Both freshness commands expose `flags.WHICH` as `freshness`; `source freshness` remains source-only and writes its legacy source results artifact. Table-like models can use adapter metadata, while view models use an explicit timestamp field or query. BigQuery resolves each dataset's region, Snowflake uses relation alteration metadata, and Redshift uses insert query history. Configure source or model `loaded_at_field` or `loaded_at_query` values with `warn_after` and `error_after` thresholds for explicit timestamp tracking. `dbt-typescript freshness` writes `target/freshness.json` and, when sources are included, `target/sources.json`.

## Packages

Declare dependencies in `packages.yml` or `dependencies.yml`, then run `dbt-typescript deps`. Package Hub, Git, private Git, local project, and tarball dependencies are installed under `dbt_packages/` by default. A tarball dependency can set `name` to choose its folder inside that directory. The command writes `package-lock.yml` with resolved versions and revisions so future installs use the same package set. Set `packages-install-path` in `dbt_project.yml` to choose another installation directory.

For native private Git packages, set `private:` and a `provider` of `github`, `gitlab`, or `ado`; cloning uses the system's SSH configuration. Azure DevOps package paths use `org/project/repo` with `provider: ado`.

Use `dbt-typescript deps --add-package dbt-labs/dbt_utils@1.0.0` to add or update a Hub package directly. Add `--source git` or `--source local` to select a Git URL or local project path.

Installed package models, sources, tests, seeds, and macros are included in project discovery and compilation. Use `dbt-typescript deps --upgrade` to resolve package versions again, or `dbt-typescript deps --lock` to update the lockfile without installing packages.

## Project layout

```text
src/
  adapter/       warehouse adapter contracts and implementations
  cli/           argument parsing and command execution
  compiler/      model rendering and artifact generation
  checks/        project checks
  project/       resource discovery, artifacts, and Information Schema generation
  config/        project and connection configuration
  graph/         dependency graph and resource selection
```

The engine is organized around dbt projects, resource nodes, manifest artifacts, graph selection, Jinja rendering, data tests, and adapters. This keeps SQL authoring independent from warehouse-specific connection and relation behavior.

Jinja models and macros can use the `{% do expression %}` tag to run adapter or macro calls without adding output, the `{% with name=value %}` block to scope values locally, and `{% autoescape true %}` or `{% autoescape false %}` blocks to scope escaping. They can also use the dbt JSON and YAML serializers, local MD5 checksums, unique-set and zip helpers, parsed graph metadata, native values from `return()`, and the `builtins` references for `ref`, `source`, and `config`. Project parsing keeps `execute` false; `dbt-typescript compile`, docs generation, and resource execution run Jinja with the active command context. Those execution passes support adapter-backed `run_query`, `statement`, `load_result`, and `store_result` calls with table rows and columns, and expose the full-refresh setting through `flags.FULL_REFRESH`. `DBT_ENGINE_FULL_REFRESH`, `--full-refresh`, and `--no-full-refresh` set the invocation setting, with the CLI option taking precedence over the environment. The current model exposes its manifest metadata, alongside target schema and engine version. PostgreSQL schedules independent selected resources up to the profile's `threads` setting.

Use Jinja's `namespace()` helper to keep mutable values available across loops. It accepts keyword values or an initial mapping, and its attributes can be updated with `{% set ns.value = ... %}`.

The Jinja `unique` filter preserves each value's first occurrence, compares strings without regard to case by default, and supports `case_sensitive` and `attribute` options.

Jinja filters include `items`, attribute-only `attr`, `min`, `max`, `sum`, `sort`, `dictsort`, `groupby`, `batch`, `slice`, `indent`, `truncate`, `tojson`, `filesizeformat`, printf-style `format`, `wordwrap`, `xmlattr`, and `select`/`reject` filters with the built-in tests used by `selectattr` and `rejectattr`. The `tojson` filter accepts `indent` and emits HTML-safe JSON in project configuration and model rendering.

Document project macros with YAML files under `macro-paths`. Macro properties support descriptions, typed arguments, and `config.meta`; the older top-level `meta` form is also accepted, with `config.meta` taking precedence. Project-level `macros:` metadata and docs settings are inherited into matching package and macro entries. dbt-typescript infers the SQL signature when no arguments are documented and reports annotation mismatches during parsing. Supported argument types include `string`, `boolean`, `integer`, `float`, `any`, `relation`, `column`, `list[...]`, `dict[..., ...]`, and `optional[...]`. Set `flags.validate_macro_args: false` to treat argument annotations as documentation.

Compile and execution contexts expose the resolved selection as `selected_resources`; parsing provides an empty list. Resource rendering exposes `thread_id` with the same worker identifier recorded in that resource's `run_results.json` entry. The `flags` namespace includes project flag values with their authored names preserved and case-insensitive lookup, plus dbt-style defaults and invocation values such as `STORE_FAILURES`, `FULL_REFRESH`, `FAIL_FAST`, `EMPTY`, `WHICH`, and `INDIRECT_SELECTION`. Exact spelling takes precedence, and invocation values take precedence when a standard runtime flag is read by its canonical name. Project `on-run-end` hooks receive `schemas`, `database_schemas`, and `results` from the invocation, including each result's manifest node. The schema lists cover built model, seed, snapshot, function, and stored test-failure relations.

The Jinja `modules` namespace provides TypeScript implementations of dbt's date/time, timezone, regular expression, and iterator helpers.

Macro dispatch supports project-level `dispatch` entries in `dbt_project.yml`. Calls with a macro namespace follow its configured `search_order`, checking adapter-specific macros before each package's default macro.

Jinja `ref()`, `source()`, and `this` values are typed Relation objects with `api.Relation.create()`, quoting, include policies, and relation type flags. DuckDB and PostgreSQL execution rendering support `adapter.get_relation()`, `load_relation()`, `adapter.get_columns_in_relation()`, `adapter.get_missing_columns()`, `adapter.expand_target_column_types()`, `adapter.create_schema()`, `adapter.drop_schema()`, `adapter.drop_relation()`, and `adapter.rename_relation()` through each warehouse's catalog and adapter methods.

During parse-time rendering, `adapter.get_relation()` returns a Relation with the requested database, schema, and identifier. Execution rendering resolves whether it exists and its catalog type.

The `compile` command exposes `flags.INTROSPECT` to Jinja and supports `--introspect` and `--no-introspect` to control warehouse metadata and query reads. Introspection is enabled by default; use `flags.introspect` in `~/.dbt/user_settings.yml` to set a personal default.

## Formatting and linting

The format command formats project SQL files using configured dialect and layout settings. The check option reports files that need formatting without changing them. The lint command reports SQL layout, keyword, function, and boolean/null literal casing, and enabled dbt-specific rules. CP02 adds unquoted identifier casing and CP05 adds data type casing when selected through the rules option or SQLFluff rules setting. The command supports automatic fixes, changed-file selection, JSON output, and GitHub annotations, and reads SQLFluff style and ignore files. Enable DBT01 through DBT05 through the rules option or the SQLFluff rules setting. Lint renders Jinja in `symbolic` mode by default; use `--jinja-render-mode rendered` for parse-time stub values or `--jinja-render-mode turbo` to inspect template SQL with expression placeholders. Set `[dbt] jinja_render_mode` in `.sqlfluff` to choose a project default, and `[sqlfluff] render_variant_limit` to cap symbolic and turbo branch variants (default: 5).

## License

Apache-2.0.
