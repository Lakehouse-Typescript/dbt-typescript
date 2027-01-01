# Resources and execution

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Exposures, groups, and semantic resources](#exposures-groups-and-semantic-resources) · [Snowflake analytics companion](#snowflake-analytics-companion) · [Hooks, macros, and checks](#hooks-macros-and-checks) · [Artifacts and inspection](#artifacts-and-inspection) · [Freshness](#freshness)

## Exposures, groups, and semantic resources

Exposure metadata is discovered from model property YAML files, written to the manifest and documentation page, and connected to its `ref()` and `source()` dependencies. Use `dbt ls --select +exposure:<name>` to inspect an exposure and its upstream resources; `run`, `build`, `test`, `compile`, `seed`, and freshness selection use the same dependency graph.

Groups are discovered from model property YAML files, validated against grouped resources, and written with their owners and metadata to `manifest.json`. Use `--select group:<name>` to select grouped resources. Model access defaults to `protected`; `private` models are scoped to their group, and `public` models can be referenced across package boundaries. Installed packages can set `restrict-access: true` to make public models their cross-package reference interface.

Semantic Layer definitions support dbt v1.12's model-embedded YAML and the legacy standalone format. Semantic model names keep `__` available for qualified dimension references; names such as `orders` and `customer_lifecycle` work well. Discovery builds semantic model resources from entities, dimensions, measures, and derived semantics, resolves metric dependencies into the resource graph, and writes metrics and semantic models to `manifest.json`. Use `dbt ls --select semantic_model:*` to list semantic models, `dbt ls --select +metric:<name>` to inspect a metric's upstream resources, and `docs generate` to include semantic models and metrics in the documentation page.

Saved queries are discovered from `saved_queries` entries in property YAML, inherit `saved-queries` project configuration, resolve their metric dependencies, and appear in the manifest, the `dbt.saved_queries` Information Schema view, and generated documentation. Use `mf list saved-queries` to view saved query metrics and descriptions; add `--show-exports` or `--show-parameters` to include export names or full query parameters. Use `dbt ls --select saved_query:*` to list them or `dbt ls --select +saved_query:<name>` to inspect their upstream resources. MetricFlow `Dimension`, `TimeDimension`, `Entity`, and `Metric` expressions inside saved-query YAML are preserved for query planning.

MetricFlow commands run with the dbt v2 entry point `dbt sl <command>`, the standalone `mf <command>`, or the `dbt mf <command>` compatibility alias. Use `dbt sl validate` to validate semantic models, metrics, and saved queries; `dbt sl list metrics`, `dbt sl list dimensions --metrics <name>`, and `dbt sl list entities --metrics <name>` to explore semantic resources. `dbt sl query` plans SQL from semantic models and metrics, executes it through the configured warehouse adapter, and supports saved queries, grouped dimensions, time grains, filters, ordering, row limits, CSV output, SQL compilation, and dataflow summaries. Query and metric filters can compare a metric grouped by one or more entities with `{{ Metric('bookings', ['listing']) }}`; the grouped aggregate is joined to the source rows before the filter is applied. Derived metrics can combine simple inputs with cumulative metric results while retaining cumulative time-spine calculations. Cumulative metrics support `period_agg: sum` to sum values across each requested coarser time bucket, alongside `first`, `last`, and `average`. Percentile metrics accept the current `percentile` and `percentile_type` fields as percentages (for example, `95` for p95) or fractional values below `1`; legacy measure `agg_params.percentile` uses fractional values (for example, `.99`). SQL is rendered for each adapter's supported percentile mode.

## Snowflake analytics companion

Snowflake Account Usage analytics are available from TypeScript and the `dbt snowflake analytics` command. Run `dbt snowflake analytics warehouse-usage --start-time 2026-12-01 --end-time 2026-12-09` for daily credit usage by warehouse, including compute, cloud services, query-attributed compute, and estimated idle compute. Run `dbt snowflake analytics query-performance --start-time 2026-12-01 --end-time 2026-12-09 --warehouse ANALYTICS_WH` for query counts, success rates, p50 and p95 execution time, cache reads, queue time, bytes scanned, and spill by warehouse. Both reports accept `--grain hour|day`, `--limit`, `--output table|json|csv`, `--csv <file>`, and `--compile`; query performance also accepts `--user` and `--query-tag`. Time ranges include the start and exclude the end. The commands use the Snowflake profile in the current dbt project.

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

## Hooks, macros, and checks

Resource `pre-hook` and `post-hook` SQL runs around model, seed, and snapshot builds. Project `on-run-start` and `on-run-end` hooks wrap compile, docs generation, run, build, seed, snapshot, and test commands. Hooks from installed packages run before root project hooks.

Custom materializations are defined with `{% materialization name, default %}` blocks in `macros/`, with adapter-specific blocks available for warehouse behavior. `run` and `build` dispatch materializations using package and adapter precedence, and provide `sql`, `target_relation`, `existing_relation`, `pre_hooks`, and `post_hooks`. The materialization context supports `config.get()`, `config.require()`, `config.meta_get()`, `config.meta_require()`, `statement`, `load_result`, transaction-aware `run_hooks`, relation APIs, and adapter transaction controls.

Statement and macro query results expose agate-style tables with `select()`, `limit()`, `distinct()`, `rename()`, `group_by()`, and `join()`. `rename(slug_columns=true, slug_rows=true)` creates Unicode-aware unique names and accepts a custom `separator`.

Model, seed, and snapshot `schema` configs use dbt's target-prefixed schema naming rule. A project `generate_schema_name` macro can customize the result, and an explicit snapshot `target_schema` selects its schema directly.

### Tests and build ordering

Unit tests are discovered from model property YAML files and run with `dbt test` or `dbt build`. They support inline dictionary, CSV, and SQL fixtures, fixture files under the configured test paths, `ref()` and `source()` inputs, and `test_type:unit` selection. Unit tests for versioned models run against each enabled version by default; use `versions.include` or `versions.exclude` to choose the versions to cover.

Generic data tests use `arguments:` for test inputs and `config:` for test behavior. For example:

```yaml
models:
  - name: orders
    columns:
      - name: status
        data_tests:
          - accepted_values:
              arguments:
                values: [new, paid]
              config:
                severity: warn
```

Existing projects can continue using top-level test inputs; parsing accepts that form and reports a deprecation warning. Set `flags.require_generic_test_arguments_property: true` to require `arguments:` for inputs and `config:` for test behavior.

Snowflake and BigQuery unit tests can use `compute: local` to run in an isolated in-memory DuckDB session. Enable local execution with `DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS=true`, then set `config.compute: local` on a unit test or `+compute: local` under `unit_tests` in `dbt_project.yml`. Local runs promote static analysis to strict and translate common date, null-handling, conditional, and identifier-quoting SQL forms in TypeScript.

`dbt build` runs all selected unit tests before the rest of the DAG, then schedules selected models, seeds, snapshots, and data tests in dependency order. Data tests run after their parent resources, and successful tests gate downstream builds.

Define project checks as SQL files under `checks/` and describe them with a `checks:` list in a properties YAML file in that path. Checks render with `info_schema('<view>')` against the project manifest in a local in-memory DuckDB. `dbt check` runs every enabled check; pass check names to run selected checks, and use `--select` to filter result rows for selected project resources. Check severity defaults to `error`; `warn` reports findings while allowing the build to continue. `dbt build` runs checks before connecting to the configured warehouse, and `--skip-checks` starts the build directly.

`run`, `build`, and `dbt docs generate` write the project Information Schema as versioned Parquet files under `target/info_schema/v1/` by default. Add `--write-index` to `parse` or `compile` to export it at those stages; `--generate-info-schema` remains an alias. Add `--generate-info-schema` to `freshness` or `source freshness` to include the invocation's checks in `dbt_rt.freshness`. The `dbt.hooks` table lists configured `on-run-start` and `on-run-end` operations, and `dbt.project_env_vars` lists environment variable names referenced through `env_var()` in the project. The `dbt_rt.adapter_queries` table records SQL sent through built-in adapter connections and custom adapter execution calls, along with timing, errors, and available query metrics. Runtime tables retain rows across invocations, and `dbt_rt.run_results_latest` shows each resource's latest result. Use `--info-schema-dir <path>` to choose another base directory for writing and querying the schema. Set `DBT_ENGINE_GENERATE_INFO_SCHEMA` or `DBT_ENGINE_INFO_SCHEMA_DIR` for automated workflows.

Add `--write-catalog` to include warehouse column types and source columns in `dbt.node_columns`; runtime exports also include the discovered relations in `dbt_rt.relations`.

`dbt retry` reads `target/run_results.json` and resumes the previous `build`, `check`, `clone`, `compile`, `docs generate`, `run`, `seed`, `snapshot`, `test`, or `run-operation` command from its failed and skipped resources. Pass `--select`, `--exclude`, or `--selector` to focus a retry on matching failed resources.

Schema data tests for `unique`, `not_null`, `accepted_values`, `relationships`, `aggregated_not_null`, and `aggregated_unique` are represented as selectable test nodes and appear in the manifest alongside singular SQL tests. Aggregated tests take a model-level `arguments.column_names` list and honor the `aggregated_test_skip_column_names` project variable. Custom generic tests in `macros/` or `tests/generic/` compile through their `test` blocks, support standard `model` and `column_name` arguments, and can override built-in test logic. Data tests support keyed YAML definitions and the `test_name` form with explicit names, descriptions, and `arguments`. Test configuration supports severity levels for warning and error outcomes.

Data tests support `fail_calc`, `error_if`, `warn_if`, `where`, row limits, project-level `data_tests` configuration, and stored failure results. A model `sql_header` is rendered before SQL statements that evaluate the model query in built-in table, view, and incremental materializations, including contract checks and microbatch batches. Data test `sql_header` is rendered before each generic, singular, and unit test execution statement. Generic test macros can call `get_where_subquery(model)` to apply the configured `where` filter. Use `--store-failures`, `--no-store-failures`, or `DBT_ENGINE_STORE_FAILURES` to configure failure-row storage; `store_failures: true` on a resource enables its audit table in the `<target-schema>_dbt_test__audit` schema. Set `store_failures_as` to `table`, `view`, or `ephemeral` to choose the result storage mode; `ephemeral` is the default.

Run `dbt build --batch-tests` or `dbt test --batch-tests` to batch compatible built-in `unique` and `not_null` tests for the same model into one warehouse statement. Each test keeps its own result in `run_results.json`. Set `DBT_ENGINE_BATCH_TESTS=true` for automated runs or `flags.batch_tests: true` in `dbt_project.yml`; the command flag takes precedence over the environment value, which takes precedence over the project setting.

Use `--fail-fast` or `-x` with `run`, `build`, `snapshot`, `test`, `seed`, or `clone` to stop scheduling after the first execution error or failing test. Warehouse calls already in progress settle, and unstarted selected resources are recorded as skipped so `retry` can resume them. Set `flags.fail_fast: true` in `dbt_project.yml` or `DBT_ENGINE_FAIL_FAST=true` for a default; `--no-fail-fast` keeps independent resources running.

Markdown `{% docs %}` blocks are discovered from `docs-paths`, written to the manifest, and available through `doc()` references in resource descriptions and Jinja.

## Artifacts and inspection

Project parsing writes a dbt manifest v12 artifact to `target/manifest.json`, a semantic manifest v0 artifact to `target/semantic_manifest.json`, an Apache Ossie 0.1.1 semantic document to `target/osi_document.json`, and parsing timings to `target/perf_info.json` when running `dbt parse`. Compiled SQL is written under `target/compiled/`, and executed model, snapshot, and singular-test SQL is written under `target/run/`.

For lineage tools, `relation_name` identifies each physical model, seed, snapshot, and source using the adapter's quoting policy. A model aliased to `Net.Orders` can appear as `"memory"."main"."Net.Orders"` in both the manifest and compiled `ref()` calls. Pair each compiled SQL model's `relation_name` with its `compiled_code`. Ephemeral models have a null `relation_name` and appear as CTEs in their callers.

`compile`, `docs generate`, `run`, `build`, `run-operation`, `show`, `snapshot`, `seed`, and `test` write `target/run_results.json` with per-resource statuses, execution timing, and invocation metadata.

SQL files in `analyses/` compile with `ref()` and `source()` support. They appear in `dbt ls` and compile to `target/compiled/<package>/analyses/` for use in analysis workflows.

Use `dbt show --select <model>` or `dbt show --inline "select ..."` to preview warehouse query results. Python models run into a temporary relation that is removed after the preview. Use `dbt show --info models` or an inline query with `{{ info_schema('models') }}` to query project metadata locally. Query runtime history with `dbt show --info dbt_rt.run_results`, `dbt show --info dbt_rt.invocations`, or `{{ info_schema('dbt_rt.run_results') }}` in an inline query. Both query forms return five rows by default; `--limit` and `--output json` customize the result.

## Freshness

Freshness checks run configured `on-run-start` and `on-run-end` project hooks and use warehouse relation metadata where the adapter supports it. Both freshness commands expose `flags.WHICH` as `freshness`; `source freshness` remains source-only and writes its legacy source results artifact. Table-like models can use adapter metadata, while view models use an explicit timestamp field or query. BigQuery resolves each dataset's region, Snowflake uses relation alteration metadata, and Redshift uses insert query history. Configure source or model `loaded_at_field` or `loaded_at_query` values with `warn_after` and `error_after` thresholds for explicit timestamp tracking. `dbt freshness` writes `target/freshness.json` and, when sources are included, `target/sources.json`.
