# Packages and project layout

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

## Packages

Declare dependencies in `packages.yml` or `dependencies.yml`, then run `dbt deps`. Package Hub, Git, private Git, local project, and tarball dependencies are installed under `dbt_packages/` by default. A tarball dependency can set `name` to choose its folder inside that directory. The command writes `package-lock.yml` with resolved versions and revisions so future installs use the same package set. Set `packages-install-path` in `dbt_project.yml` to choose another installation directory.

For native private Git packages, set `private:` and a `provider` of `github`, `gitlab`, or `ado`; cloning uses the system's SSH configuration. Azure DevOps package paths use `org/project/repo` with `provider: ado`.

Use `dbt deps --add-package dbt-labs/dbt_utils@1.0.0` to add or update a Hub package directly. Add `--source git` or `--source local` to select a Git URL or local project path.

Installed package models, sources, tests, seeds, and macros are included in project discovery and compilation. Use `dbt deps --upgrade` to resolve package versions again, or `dbt deps --lock` to update just the lockfile.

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

Jinja models and macros can use the `{% do expression %}` tag to run adapter or macro calls for their side effects, the `{% with name=value %}` block to scope values locally, and `{% autoescape true %}` or `{% autoescape false %}` blocks to scope escaping. They can also use the dbt JSON and YAML serializers, local MD5 checksums, unique-set and zip helpers, parsed graph metadata, native values from `return()`, and the `builtins` references for `ref`, `source`, and `config`. Project parsing keeps `execute` false; `dbt compile`, docs generation, and resource execution run Jinja with the active command context. Those execution passes support adapter-backed `run_query`, `statement`, `load_result`, and `store_result` calls with table rows and columns, and expose the full-refresh setting through `flags.FULL_REFRESH`. `DBT_ENGINE_FULL_REFRESH`, `--full-refresh`, and `--no-full-refresh` set the invocation setting, with the CLI option taking precedence over the environment. The current model exposes its manifest metadata, alongside target schema and engine version. PostgreSQL schedules independent selected resources up to the profile's `threads` setting.

Use Jinja's `namespace()` helper to keep mutable values available across loops. It accepts keyword values or an initial mapping, and its attributes can be updated with `{% set ns.value = ... %}`.

The Jinja `unique` filter preserves each value's first occurrence, uses case-insensitive string comparisons by default, and supports `case_sensitive` and `attribute` options.

Jinja filters include `items`, attribute-only `attr`, `min`, `max`, `sum`, `sort`, `dictsort`, `groupby`, `batch`, `slice`, `indent`, `truncate`, `tojson`, `filesizeformat`, printf-style `format`, `wordwrap`, `xmlattr`, and `select`/`reject` filters with the built-in tests used by `selectattr` and `rejectattr`. The `tojson` filter accepts `indent` and emits HTML-safe JSON in project configuration and model rendering.

Document project macros with YAML files under `macro-paths`. Macro properties support descriptions, typed arguments, and `config.meta`; the older top-level `meta` form is also accepted, with `config.meta` taking precedence. Project-level `macros:` metadata and docs settings are inherited into matching package and macro entries. dbt-typescript infers the SQL signature when the argument list is omitted and reports annotation mismatches during parsing. Supported argument types include `string`, `boolean`, `integer`, `float`, `any`, `relation`, `column`, `list[...]`, `dict[..., ...]`, and `optional[...]`. Set `flags.validate_macro_args: false` to treat argument annotations as documentation.

Compile and execution contexts expose the resolved selection as `selected_resources`; parsing provides an empty list. Resource rendering exposes `thread_id` with the same worker identifier recorded in that resource's `run_results.json` entry. The `flags` namespace includes project flag values with their authored names preserved and case-insensitive lookup, plus dbt-style defaults and invocation values such as `STORE_FAILURES`, `FULL_REFRESH`, `FAIL_FAST`, `EMPTY`, `WHICH`, and `INDIRECT_SELECTION`. Exact spelling takes precedence, and invocation values take precedence when a standard runtime flag is read by its canonical name. Project `on-run-end` hooks receive `schemas`, `database_schemas`, and `results` from the invocation, including each result's manifest node. The schema lists cover built model, seed, snapshot, function, and stored test-failure relations.

The Jinja `modules` namespace provides TypeScript implementations of dbt's date/time, timezone, regular expression, and iterator helpers.

Macro dispatch supports project-level `dispatch` entries in `dbt_project.yml`. Calls with a macro namespace follow its configured `search_order`, checking adapter-specific macros before each package's default macro.

Jinja `ref()`, `source()`, and `this` values are typed Relation objects with `api.Relation.create()`, quoting, include policies, and relation type flags. DuckDB and PostgreSQL execution rendering support `adapter.get_relation()`, `load_relation()`, `adapter.get_columns_in_relation()`, `adapter.get_missing_columns()`, `adapter.expand_target_column_types()`, `adapter.create_schema()`, `adapter.drop_schema()`, `adapter.drop_relation()`, and `adapter.rename_relation()` through each warehouse's catalog and adapter methods.

During parse-time rendering, `adapter.get_relation()` returns a Relation with the requested database, schema, and identifier. Execution rendering resolves whether it exists and its catalog type.

The `compile` command exposes `flags.INTROSPECT` to Jinja and supports `--introspect` and `--no-introspect` to control warehouse metadata and query reads. Introspection is enabled by default; use `flags.introspect` in `~/.dbt/user_settings.yml` to set a personal default.
