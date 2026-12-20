# Project configuration

## dbt_project.yml

```yaml
flags:
  use_catalogs_v2: true
```

```yaml
## catalogs.yml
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
