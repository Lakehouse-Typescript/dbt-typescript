# Warehouse support

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Materializations and relations](#materializations-and-relations) · [Snapshot history](#snapshot-history) · [Python models and distributed execution](#python-models-and-distributed-execution) · [ADBC warehouse connections](#adbc-warehouse-connections) · [Salesforce Data 360](#salesforce-data-360)

## Materializations and relations

[DataFusion](datafusion.md) builds seeds, views, tables and incremental models in a shared session or a local Arrow catalog.

DuckDB and PostgreSQL execution adapters support view, table, and ephemeral models, CSV seeds, timestamp and check snapshots, and incremental append, merge, delete+insert, and microbatch strategies with column schema-change modes. DuckDB also supports external models backed by CSV, JSON, and Parquet files. Snapshots support `hard_deletes: ignore`, `invalidate`, and `new_record`, plus custom metadata column names and `dbt_valid_to_current`. PostgreSQL and ClickHouse support materialized view models; PostgreSQL refreshes existing materialized views on regular runs and rebuilds them with `--full-refresh`. Configure PostgreSQL materialized-view indexes with `columns`, `unique`, and `type`; `on_configuration_change: apply|continue|fail` controls how index changes are reconciled. ClickHouse supports managed or external target tables, named view blocks, catchup control, refresh schedules, and enforced column contracts. ClickHouse table targets of project-managed materialized views preserve their data during regular runs; `mv_on_schema_change` supports `fail`, `ignore`, `append_new_columns`, and `sync_all_columns`, defaulting to `fail`. Set `repopulate_from_mvs_on_full_refresh: true` to replay managed view queries into a staged table during `--full-refresh`. ClickHouse views support `sql_security: definer` with an explicit `definer`, or `sql_security: invoker`. ClickHouse table models support data-skipping indexes and query or index projections; index projections use syntax suited to the connected server version. Enforced ClickHouse contracts support per-column codecs and TTL, including when incremental schemas evolve. ClickHouse dictionary models support typed fields, primary keys, ClickHouse or HTTP sources, layout and refresh configuration, optional range clauses, credential overrides, and cluster-aware DDL. ClickHouse `distributed_table` and `distributed_incremental` models create shard-local tables and distributed proxies, support configurable local suffixes, database prefixes, and sharding keys, and require a cluster plus synchronous distributed inserts. Distributed incremental models support append, legacy, delete+insert, and insert_overwrite strategies. Resource selection supports names, tags, test names, resource types, nested config values, paths, `+` and `@` graph expansion, depth limits, and `--exclude`. Use `--resource-type <type>` to include a resource kind and `--exclude-resource-type <type>` to omit one; repeat either flag or pass a quoted whitespace-separated list. `DBT_RESOURCE_TYPES` and `DBT_EXCLUDE_RESOURCE_TYPES` set selection defaults, with `DBT_ENGINE_RESOURCE_TYPES` and `DBT_ENGINE_EXCLUDE_RESOURCE_TYPES` accepted as aliases. Command-line flags take precedence.

DuckDB `table_function` models create late-bound table macros for reusable parameterized queries. Set `parameters` to a comma-separated string or a list of parameter names, then invoke the model with `{{ ref('model_name') }}(value)`; zero-parameter table functions use `{{ ref('model_name') }}()`.

DuckDB table and incremental models accept `indexes` entries with a `columns` list and optional `unique: true`, for example `indexes: [{ columns: ["customer_id"], unique: true }]`.

With automatic transactions enabled on a transactional DuckDB catalog, a replacement table, view or table function becomes visible when the run commits. If the query or index creation fails, the previous version stays available. When you start a transaction through the adapter, you control the final commit or rollback.

DuckDB and PostgreSQL match incremental columns by name, so you can reorder a model’s select list. Give each output a distinct name. For example, `select amount, id from new_orders` writes each value to its own column in an existing `orders(id, amount)` table. On transactional catalogs each run commits schema changes, row replacements and indexes together. A failed write leaves the previous data available for a retry.

| `on_schema_change` | DuckDB and PostgreSQL behavior for built-in incremental strategies |
| --- | --- |
| `ignore` (default when the model contract is omitted) | Keep the target schema, require each target column and skip extra source columns. |
| `fail` | Require matching names and types. |
| `append_new_columns` | Add new columns and keep existing ones. |
| `sync_all_columns` | Match the model’s names and types, including column removals. |

PostgreSQL table and incremental models also accept `indexes` entries with `columns`, `unique`, and `type`; configured indexes are reconciled on each run.

## Snapshot history

For DuckDB and PostgreSQL, return one source row per `unique_key` combination. The adapters validate these keys before changing the snapshot table. Use populated keys by default. For a nullable composite key, set `flags.enable_truthy_nulls_equals_macro: true` in your project to match null components across runs.

Snapshot IDs distinguish keys such as `['us|east', '7']` and `['us', 'east|7']` even when both versions start at the same instant. For keys containing a pipe, an empty string or a null, new versions include each component’s length or a null marker in the ID calculation. Other keys keep the previous calculation. Existing versions keep their stored IDs. Before upgrading a table with these key shapes, group by `dbt_scd_id` and check for counts above one. Rebuild any affected history from the original source versions in a separate table and compare it before switching readers.

Timestamp snapshots compare both source values in the writer’s session time zone. An unchanged local timestamp keeps the same version across reruns. An explicit offset identifies an absolute instant. If a writer’s zone changes the open end, use the original zone or supply the equivalent `TIMESTAMPTZ` expression with an explicit offset and rerun.

For DuckDB event streams, use a `TIMESTAMP_NS` column for `updated_at` in the source and snapshot table. The timestamp strategy compares all nine fractional digits, so two updates one nanosecond apart each create a version. Replaying either update keeps the latest version current. The original column preserves the precise event time. The `TIMESTAMPTZ` metadata uses microseconds and advances the validity boundary to the observation time or at least one microsecond past the prior start when two events share a microsecond.

For an existing snapshot with a coarser timestamp column, DuckDB checks that each incoming `TIMESTAMP_NS` value fits before updating the table. To keep finer event times, widen the snapshot’s source column to `TIMESTAMP_NS`. To keep the existing precision, cast the source column to the stored type in your snapshot query.

Use `hard_deletes: new_record` to follow a key through deletion and restoration. When a restored row carries an older `updated_at`, its new validity interval starts when the snapshot observes it. The source timestamp stays in `dbt_updated_at`, so a later source change still creates a version. The new `dbt_scd_id` uses the start of that interval.

With the timestamp strategy, a row first seen with a null `updated_at` keeps its version across reruns. The first supplied timestamp starts a new version. Use the check strategy to track changes to other columns independently of time.

DuckDB and PostgreSQL create both validity columns as `TIMESTAMPTZ`. For a fixed open end across session time zones, set `dbt_valid_to_current` to an expression such as `TIMESTAMPTZ '9999-12-31 00:00:00+00'`. Existing tables keep their column types. When upgrading a date-only end column, widen it to `TIMESTAMPTZ` in the original writer's time zone to preserve sub-day boundaries on future runs.

Keep the same `dbt_valid_to_current` across runs. To switch to `NULL`, pause snapshot writes, verify which rows use the old marker as their open end, and set those ends to `NULL` before removing the setting. DuckDB and PostgreSQL check for unmatched future ends before changing history. For past markers, use your migration records to distinguish current rows from earlier deletions.

On DuckDB catalogs with autocommit, a snapshot can close a version before the next insert succeeds. To complete a future-dated update, correct the input and rerun with the same key and the same `updated_at` instant.

## Python models and distributed execution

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

Use `dbt run --empty` or `dbt build --empty` to execute model SQL while limiting `ref()` and `source()` inputs to zero rows. `DBT_ENGINE_EMPTY`, `--empty`, and `--no-empty` set the invocation default, and the flag also creates seeds with their configured schema and zero data rows. Enable alias-preserving relation names for zero-row `ref()`, `source()`, and `this` relations on DuckDB, BigQuery, Databricks, Redshift, Snowflake, and Spark with this project flag:

```yaml
flags:
  use_v2_empty_sql_rewrite: true
```

For seeds, `dbt seed --empty` creates tables with the configured or inferred column schema and zero data rows; `build --empty` applies this to selected seeds as well. The flag is preserved by `retry`.

ADBC Athena, BigQuery, Exasol, Snowflake, Redshift, Databricks, and Spark snapshots support timestamp and check strategies with `hard_deletes: ignore`, `invalidate`, and `new_record`. Athena snapshots support `table_type: hive` and `iceberg`; Spark snapshots use `file_format: delta`, `iceberg`, or `hudi`; Databricks defaults to `delta` and also supports `hudi`.

Databricks models with `table_format: iceberg` use Iceberg-compatible Delta tables by default. Set `flags.use_managed_iceberg: true` in `dbt_project.yml` or `user_settings.yml` to create managed Iceberg tables in Unity Catalog.

Model, seed, and snapshot `grants` configs reconcile configured privileges with existing grants on BigQuery, ClickHouse, Databricks, Exasol, PostgreSQL, Redshift, Snowflake, Spark Connect, Trino, and Starburst.

Versioned models define shared properties plus per-version configuration and columns in schema YAML. Version files follow the `<model>_v<version>.sql` convention or set `defined_in`; unpinned `ref()` calls resolve to `latest_version`, while `version=` and `v=` pin a reference. The latest version also creates a pointer view by default; configure `flags.latest_version_pointer_enabled_by_default` in `dbt_project.yml` or `latest_version_pointer.enabled` per model to control it. Set `latest_version_pointer.alias` or override `generate_latest_version_pointer_alias` to customize its name. Select every version by the model name, one version with `<model>.v<version>` or `<model>_v<version>`, and version groups with `version:latest`, `version:old`, `version:prerelease`, or `version:none` for unversioned models.

## ADBC warehouse connections

The ADBC adapter supports Athena, BigQuery, ClickHouse, Databricks, Exasol, Lake Compute, Redshift, Snowflake, Spark Connect, Trino, and Starburst targets. Standard profile fields map to each driver's connection options:

| Target | Profile fields |
| --- | --- |
| Athena | `region_name`, `catalog` or `database`, `schema`, `work_group`, `s3_staging_dir`, and AWS profile or access-key credentials |
| BigQuery | `project` or `project_id`, `dataset` or `schema`, `keyfile` or `keyfile_json`, and `location` |
| ClickHouse | `host`, `port`, `database`, `user`, and `password` |
| Databricks | `host`, `http_path`, and a token or OAuth client credentials |
| Exasol | `host` or `dsn`, `schema`, `user`, `password`, encryption, certificate, transport, and timeout settings |
| Lake Compute | `base_url`, `organization`, `warehouse`, `method`, and method-specific authentication credentials |
| Redshift | `host`, `port`, `database` or `dbname`, `user`, `password`, `aws_region`, and cluster or workgroup settings |
| Snowflake | `account`, `user`, `password`, `database`, `schema`, `warehouse`, `role`, and `authenticator` |
| Spark Connect | `host`, `port`, `token`, `user_id`, and TLS settings |
| Trino and Starburst | `host`, `catalog` or `database`, `schema`, `port`, authentication settings, headers, and client tags |

Use `adbc_uri`, `adbc_driver`, and `adbc_options` to configure a driver directly. BigQuery, ClickHouse, Databricks, Lake Compute, Redshift, Snowflake, and Spark ADBC drivers download on first use, are verified with pinned SHA-256 checksums, and are cached in the operating system's user cache. Run `dbt system install-drivers` to pre-cache those drivers. Community ADBC drivers are available with `dbc install athena`, `dbc install exasol`, and `dbc install trino`; Trino also serves Starburst. BigQuery incremental models default to `merge` and support partition-aware `merge`, `insert_overwrite`, and microbatch; table models support column-based and ingestion-time partitioning, clustering, partition filters and expiration, labels, and resource tags. BigQuery materialized views support partitioning, clustering, refresh controls, descriptions, labels, resource tags, expiration, and encryption keys. The project compiler, resource graph, SQL orchestration, and adapter implementations run in TypeScript; ADBC supplies the native warehouse transport. DuckDB Python models run locally with the configured Python environment. Python models also run as Snowflake Python stored procedures, on Databricks through `all_purpose_cluster` (Command API by default, with Jobs API notebook submission for notebook-scoped package installs or `create_notebook: true`), `job_cluster`, `serverless_cluster`, or reusable `workflow_job` submission, or on BigQuery through Dataproc Serverless, existing clusters, and BigQuery DataFrames. Databricks Python model submissions support package and library settings, notebook-scoped `%pip` installs, workflow task settings, and job or notebook permissions. Configure the Databricks workspace host and authenticate with a token or OAuth client credentials; cluster-based methods also use the configured cluster ID or `job_cluster_config`.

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

When using manual MLflow spans in a model, configure `unity_catalog` and omit `integrations` to choose the trace tables while keeping instrumentation in model code.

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

Snowflake models also support `materialized: dynamic_table`. Set `snowflake_warehouse` (or use the profile warehouse), then configure `refresh_mode`, `initialize`, `cluster_by`, and `immutable_where` as needed. By default, dbt refreshes the table during each run. Set `target_lag` to enable Snowflake scheduling. `refresh_warehouse` and `snowflake_initialization_warehouse` can choose separate warehouses for scheduled refreshes and initialization. Dynamic Iceberg tables use the Horizon catalog and support `external_volume`, `base_location_root`, `base_location_subpath`, and `iceberg_version`.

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

BigQuery Python models use Dataproc Serverless by default. Configure `gcs_bucket` and `dataproc_region` on the profile target or model; for `submission_method: cluster`, also set `dataproc_cluster_name` and prepare the cluster with the Spark BigQuery connector. Serverless submissions accept `dataproc_batch` settings, and both modes honor the Python model `timeout` config. Set `submission_method: bigframes` and configure `gcs_bucket` and `compute_region` to run models with BigQuery DataFrames on Colab Enterprise. BigFrames models can also set `notebook_template_id`, `packages`, and `timeout`. By default, the adapter reuses or creates a ONE_CLICK runtime template.

BigQuery projects can set `flags.bigquery_noop_alter_relation_comment: true` to keep relation descriptions in the creation statement and skip the separate relation-comment statement.

For BigQuery sources with wildcard table identifiers, set `flags.bigquery_reject_wildcard_metadata_source_freshness: true` to use query-based freshness with `loaded_at_field` or `loaded_at_query`.

SQL, Python, and JavaScript scalar UDFs are discovered under `functions-paths` (default: `functions`) and described in YAML with argument and return types. Reference a UDF in SQL with `{{ function('function_name') }}`; the function becomes a DAG dependency and `build` creates it before dependent models. SQL UDF execution is available for DuckDB, PostgreSQL, BigQuery, Snowflake, Redshift, and Databricks. Python UDF execution is available for BigQuery, Snowflake, and Databricks; JavaScript UDF execution is available for BigQuery and Snowflake. SQL aggregate UDFs run on BigQuery, and Python aggregate UDFs run on Snowflake. Function overloads are grouped into one DAG node and support SQL on PostgreSQL and Snowflake, plus Python and JavaScript on Snowflake; retries resume failed overload definitions.

Microbatch incremental models use `event_time`, `begin`, and `batch_size` (`hour`, `day`, `month`, or `year`) to schedule independent UTC windows. Direct upstream `ref()` and `source()` relations with an `event_time` config are filtered to the active window. Call `.render()` to use the full relation. Use `--event-time-start` and `--event-time-end` together for a backfill. `DBT_ENGINE_EVENT_TIME_START` and `DBT_ENGINE_EVENT_TIME_END` set the same command defaults. Each batch is recorded independently so `dbt retry` can resume failed windows.

DuckDB's built-in microbatch strategy also filters the model output. Each batch includes its start and leaves the end for the next batch. For example, replaying January 1 replaces that day's rows and keeps January 2 intact, even when the query reads both days. The same window applies during initial creation and full refresh. Use a custom `get_incremental_microbatch_sql` macro to control how staged rows are written.

Custom `get_incremental_microbatch_sql` strategies run once per event-time batch. PostgreSQL microbatch models require `unique_key`. BigQuery and Spark microbatch models require `partition_by`, with BigQuery partition granularity matching `batch_size`. BigQuery and Snowflake microbatch models auto-detect parallel batches, with `concurrent_batches: true` or `false` as an override. Auto-detection keeps models that use `{{ this }}` sequential. Parallel execution runs middle batches up to the configured `threads`, with the first and last batches in sequence.

Choose an end time after the start time. The scheduler compares the two instants in UTC, then expands the range to complete batches. For example, a daily backfill from January 1 at noon to January 2 at midnight runs January 1 only.

PostgreSQL's built-in microbatch strategy filters the model output during initial creation, full refresh and replay. Each batch includes its start and leaves the end for the next batch. When a query reads two days and you replay January 1, PostgreSQL merges January 1 rows by `unique_key`. A custom `get_incremental_microbatch_sql` macro controls which staged rows to write.

Use `dbt run --sample "3 days"` or `dbt build --sample "{'start': '2025-01-01', 'end': '2025-01-08'}"` to build with a relative or fixed UTC event-time window. Relative windows accept hours, days, months, and years; fixed windows use `start` and `end`. `DBT_ENGINE_SAMPLE` sets a default window. `ref()` and `source()` inputs with `event_time` are filtered to the selected window, and `.render()` reads the full relation. Seeds load normally and are sampled when referenced downstream. Python models keep their normal execution behavior, and `retry` preserves the original absolute window.

Enforce model contracts with `config.contract.enforced: true` and a `data_type` for every declared column. Builds validate the compiled query's complete set of column names and data types before materialization. Table and view outputs follow the declared column order, and incremental writes map fields by name. DuckDB and PostgreSQL support contracts on table and view models, plus incremental models configured with `on_schema_change: append_new_columns` or `fail`. Declare `not_null`, `unique`, `primary_key`, `foreign_key`, `check`, or `custom` constraints on contracted table and incremental models; constraint enforcement follows each adapter's DDL support. View contracts validate column names and types. Incremental models that append newly constrained columns use `--full-refresh` to create them with the declared constraints. The `alias_types` contract setting defaults to `true` and can be set to `false` when a model uses warehouse-specific type names.

BigQuery, ClickHouse, Databricks, Redshift, Snowflake, and Spark Connect also support enforced column and type contracts on incremental models with `on_schema_change: append_new_columns` or `fail`.

## Salesforce Data 360

Salesforce profiles use `type: salesforce` with JWT bearer authentication. Set
the client ID, private-key path, login URL, and username. The active data space
defaults to `default`:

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

Table models can create Profile Data Lake Objects from declared sources. Set a
`primary_key`, use `category: Profile`, name the model with the `__dll` suffix,
and return columns ending in `__c`:

```sql
{{ config(materialized='table', primary_key='customer_id__c', category='Profile') }}

select
    id__c as customer_id__c,
    first_name__c,
    last_name__c
from {{ source('default', 'raw_customers__dll') }}
```

Databricks streaming-table contracts validate declared column names and data types and create the table with the declared schema.

BigQuery contracts enforce `not_null` columns and retain `primary_key` and `foreign_key` declarations as warehouse metadata. Constraint warnings follow each type's support, and `warn_unsupported` and `warn_unenforced` control those messages.

Adapters implement the exported `DbtAdapter` interface. Applications can register one with `registerAdapter(type, factory)`. The CLI also loads `dbt-adapter-<type>` packages that export `createAdapter(profile)`; set `adapter-package` on a profile target or `DBT_ADAPTER_PACKAGE` to use a package with another name. Adapters can declare project-level flag schemas with `projectFlagTypes`, mapping flag names to `boolean`, `string`, `string-list`, `integer`, `mapping`, or `indirect-selection`. Adapters that capture SQL at their driver connection can set `tracksAdapterQueriesAtConnection` and record each statement with the supplied query-comment runtime's `trackAdapterQuery` method.

PostgreSQL profiles use `type: postgres` with the standard `host`, `user`, `password`, `dbname`, `schema`, and `threads` settings. Connection settings include `sslmode`, client certificates, `search_path`, and `role`.
