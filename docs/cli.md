# Command line

Use Node.js 22.15 or newer. Install `dbt-typescript` globally or use the
package in a project. `dbt-typescript` and `dbt-ts` are equivalent command
names. Use `mf-typescript` for semantic-layer commands.

## Create and run a project

```sh
dbt-typescript init analytics
cd analytics
dbt-typescript parse
dbt-typescript compile
dbt-typescript run
dbt-typescript test
```

`init` creates a starter project and uses DuckDB by default. Interactive setup
also offers PostgreSQL and the supported ADBC warehouse connections. Use
`--profile` to select a profile or `--skip-profile-setup` to configure one
later. See [warehouse support](warehouse-support.md) for adapter setup.

## Select a project and artifact directory

Run a command from a dbt project directory or pass `--project-dir`. The command
option takes precedence over `DBT_ENGINE_PROJECT_DIR`. Without either, the CLI
searches the current directory and its parents.

Artifacts default to `target/`. `--target-path` takes precedence over
`DBT_ENGINE_TARGET_PATH`, which takes precedence over `target-path` in
`dbt_project.yml`.

## Common commands

```sh
dbt-typescript build
dbt-typescript run --select tag:nightly
dbt-typescript run --empty
dbt-typescript retry
dbt-typescript freshness --resource-type source
dbt-typescript docs generate
dbt-typescript format --check
dbt-typescript lint --changed
```

Use `dbt-typescript --help` to list commands and options. For a machine-readable
runtime version, run `dbt-typescript --version --format json`.

Semantic-layer examples include listing metrics and running a saved query:

```sh
mf-typescript list metrics
mf-typescript query --metrics revenue --group-by metric_time__month \
  --start-time 2025-01-01 --end-time 2026-01-01
dbt-typescript mf query --saved-query monthly_revenue --output csv
```

## Use the command engine from TypeScript

`runDbtCommand` returns the command exit code. `DbtRunner.invoke` returns the
command result and generated catalog when available:

```ts
import { DbtRunner, runDbtCommand } from "dbt-typescript";

const exitCode = await runDbtCommand(["build", "--select", "tag:nightly"]);
const result = await new DbtRunner().invoke(["build", "--write-catalog"], {
  projectDirectory: "./analytics",
});
for (const resource of result.result ?? []) {
  console.log(`${resource.unique_id}: ${resource.status}`);
}
```

## Language server

Start the project-aware editor language server with `dbt-typescript lsp`. It
communicates over stdio and provides SQL diagnostics, Jinja and SQL
completions, documentation navigation, expression types, column lineage,
relation and CTE hover details, CTE preview code lenses, definitions,
references, and document symbols. Use `static_analysis: strict` or
`--static-analysis strict` to include schema diagnostics.

## Profiles

`init` writes a starter profile to `~/.dbt/profiles.yml`, or to the directory
passed with `--profiles-dir`. Profile templates can prompt for typed values and
provide hints, defaults, hidden fields, and target selection. Credentials can
use `env_var()` placeholders so secrets remain in the environment.

See [project configuration](project-configuration.md) for project flags and
[warehouse support](warehouse-support.md) for adapter connection fields,
model behavior, and driver installation.
