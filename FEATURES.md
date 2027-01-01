# dbt TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Compile a project

- Read dbt project files and validate model configuration during parsing.
- Render Jinja models and macros and build a graph of SQL dependencies.

## Run selected resources

- Select resources from the graph and run them with DuckDB, DataFusion, PostgreSQL or an Arrow ADBC adapter.
- [Run dbt in DataFusion](docs/datafusion.md) with an application session or a persistent Arrow catalog.
- Use ADBC driver batches or `arrow-typescript` tables for query results.
- Use the command line or consume structured runner results from TypeScript.

## Inspect SQL and artifacts

- Analyze model SQL and apply SQL quality checks.
- Use dbt project artifacts to inspect execution results and dependencies.

[Run from TypeScript](README.md#run-from-typescript) · [Project configuration](docs/project-configuration.md) · [Warehouse support](docs/warehouse-support.md)
