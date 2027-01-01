# SQL analysis and selection

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

## Static analysis

Rendered model SQL uses `baseline` analysis by default. Baseline checks SQL syntax and reports findings as warnings. Use `--static-analysis strict` to validate selected models and their upstream model schemas before materialization; strict analysis also derives column types and column lineage for Information Schema artifacts. Seed types are inferred from the full CSV, with configured `column_types` and YAML column types taking precedence. During `dbt test` and `dbt build`, strict analysis checks unit-test model SQL against each test's fixture schema and analyzes SQL fixtures before execution. Use `--static-analysis off` to skip analysis for a command. The CLI flag overrides model configuration, and `DBT_STATIC_ANALYSIS` sets the command-wide mode.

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

When strict mode has run, `dbt compile --static-analysis strict --generate-info-schema` writes inferred column types to `dbt.node_columns` and lineage to `dbt.column_lineage`. Static analysis uses the target adapter's SQL dialect; DuckDB, PostgreSQL, Athena, BigQuery, Snowflake, Redshift, Databricks, Spark, Trino, and Starburst dialects are supported. Snowflake model function calls (`model!method(...)`) are analyzed with a `VARIANT` return type while their arguments remain available for schema checks.

## State, deferral, and selection

Pass `--state <manifest-or-directory> --defer` to resolve unselected `ref()` calls against relations in a saved manifest. `--favor-state` prefers those saved relations when both the current project and state define a relation; `DBT_ENGINE_FAVOR_STATE`, `--favor-state`, and `--no-favor-state` set the invocation default. Selected resources and ephemeral models keep their current project relations, and `retry` carries the state options forward.

Use `--defer-state <manifest-or-directory>` with `--defer --state` when change comparison and deferred relation lookup should use different saved manifests. By default, deferral uses the `--state` manifest. The `DBT_ENGINE_STATE`, `DBT_ENGINE_DEFER`, and `DBT_ENGINE_DEFER_STATE` environment variables provide the same defaults for automated runs.

Use `dbt clone --state <manifest-or-directory>` to create pointer views for selected models from a saved manifest. Existing target relations are reused; `--full-refresh` replaces them with views over the saved relations.

Use `--state <manifest-or-directory>` with `--select state:new`, `state:old`, `state:modified`, or `state:unmodified` to compare current resources with a saved manifest. `state:modified` also supports the `body`, `configs`, `relation`, `contract`, `persisted_descriptions`, and `macros` subselectors.

Seed state comparison checks contents below 1 MiB and file paths for seeds at least 1 MiB.

Run freshness in the current and saved environments to write `sources.json` in both artifact directories, then use `dbt build --select source_status:fresher+ --state <saved-artifacts>` to build sources with newer loaded timestamps and their downstream resources.

Select models and functions by filename with `--select file:stg_orders.sql` or the shorthand `--select stg_orders.sql`. Use `--select unit_test:orders_with_zero_items` to select a unit test; graph operators compose with both methods.

To select several models, quote the space-separated names together, as in `dbt-typescript ls --select "state result config.sql"`. A bare name such as `state` selects a resource. The colon in `state:modified` invokes the state selector and requires `--state`.

Define reusable selections in a project-root `selectors.yml` file and reference them with `--select selector:<name>`. Definitions support CLI-style expressions, method/value mappings, unions, intersections, exclusions, and graph expansion. A selector marked `default: true` supplies selection criteria to unqualified commands, including `docs generate`.

Property YAML and `selectors.yml` can call custom project macros. Selector defaults can use `target` and the `as_bool` filter to choose criteria for the active profile target.

Indirectly selected data and unit tests use eager selection by default. Set `flags.indirect_selection` in `dbt_project.yml` or `~/.dbt/user_settings.yml` for a project-wide default, set `DBT_ENGINE_INDIRECT_SELECTION` for a command default, or pass `--indirect-selection eager|cautious|buildable|empty` for one invocation. A full YAML selector criterion can set its own mode for that criterion.

When the state directory also contains `run_results.json`, use `result:error`, `result:fail`, `result:warn`, or the other recorded result statuses to select resources from that invocation.

## Project documentation

`docs generate` compiles the project, writes `manifest.json`, `catalog.json`, and the dbt Information Schema, and creates a searchable documentation site in `target/`. Configure `asset-paths` in `dbt_project.yml` to copy project images and other static files into the site while preserving their project-relative paths. The site includes `assets/` and a Parquet index in `index/`; the browser queries project metadata with DuckDB-WASM and provides an interactive project lineage graph for models, seeds, snapshots, sources, analyses, tests, exposures, metrics, semantic models, and saved queries. Select a graph node to open its resource details. Use `docs generate --no-compile` to export the existing site and index. `--output-dir` writes a complete copy for static hosting, and `docs serve` previews the site locally on port 8580 and opens it in a browser. Configure the preview with `--host`, `--port`, `DBT_DOCS_HOST`, `DBT_DOCS_PORT`, or `DBT_DOCS_TARGET_PATH`; the docs-only `DBT_DOCS_TARGET_PATH` takes precedence for `docs serve`. `--target-path` and `DBT_ENGINE_TARGET_PATH` set the artifact directory for project commands. `--no-open` keeps the URL in the terminal for manual browser access.

`compile` continues through independent resources when a node fails during compilation, skips its downstream resources, writes successful compiled outputs, and returns a nonzero status with the affected resources recorded in `run_results.json`.

`clean` removes the configured output directory and project clean targets while preserving configured resource paths. Targets outside the project directory are reported and left in place.
