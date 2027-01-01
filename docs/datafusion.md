# Build dbt models in DataFusion

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Use Node.js 22.19 or later. Install both packages in the application that runs dbt.

```sh
npm install dbt-typescript datafusion-typescript
```

## Query the same session from TypeScript

Start a dbt project named `shop` and set `profile: shop` in `dbt_project.yml`. Place this `profiles.yml` in the project directory.

```yaml
shop:
  target: local
  outputs:
    local:
      type: datafusion
      database: datafusion
      schema: public
      path: ':memory:'
```

Save this query as `models/revenue.sql`.

```sql
{{ config(materialized='table') }}
select shop, sum(cents) as revenue
from checkout_orders
where paid
group by shop
```

Run the following module from the project directory. The caller owns the session and can keep querying the result after dbt finishes.

```js
import { SessionContext } from 'datafusion-typescript'
import { DbtRunner } from 'dbt-typescript'
import { withDataFusion } from 'dbt-typescript/adapter/datafusion'

const ctx = new SessionContext()
try {
  ctx.register('checkout_orders', ctx.fromRows([
    { shop: 'Oslo', cents: 1200, paid: true },
    { shop: 'Oslo', cents: 1800, paid: true },
    { shop: 'Lima', cents: 9000, paid: false },
  ]))
  const run = await withDataFusion(ctx, () =>
    new DbtRunner().invoke(['build', '--profiles-dir', '.'])
  )
  if (!run.success) throw run.exception ?? new Error('Check target/run_results.json')
  console.log(await ctx.table('revenue').toRows()) // [{ shop: 'Oslo', revenue: 3000 }]
} finally {
  await ctx.close()
}
```

For a Parquet source, use `await ctx.registerParquet('checkout_orders', file)`. Declare the source in the project and use `source()` in SQL to include it in the manifest. Each `withDataFusion` call scopes the session to the work inside its callback. Use a separate session per concurrent build.

## Keep results across CLI invocations

Set `path: ./warehouse/shop.sqlite` for a standalone catalog. The path resolves from the project root. Keep the same database and schema when reopening the catalog so unqualified references keep their meaning. These settings default to `datafusion` and `public`.

For the example above, place a CSV with columns `shop,cents,paid` in `seeds/checkout_orders.csv` and use `from {{ ref('checkout_orders') }}` in the model. Run these commands from the project root.

```sh
npx dbt build --profiles-dir .
npx dbt show --profiles-dir . --inline 'select * from revenue'
npx dbt show --profiles-dir . --info models
```

Each model publishes in its own SQLite transaction. Tables are stored as compressed Arrow batches. Views keep their SQL and rebind to updated dbt tables, including on selected runs. Readers keep their opening snapshot. Use one writer per catalog. A competing publisher receives `DATAFUSION_WRITE_CONFLICT` and can retry from a fresh invocation.

## Plan a model

| Resource | Behavior |
| --- | --- |
| CSV seed | DataFusion infers the schema. Set `column_types` for explicit types, including `varchar` for codes with leading zeros. |
| Ephemeral model | dbt inlines its SQL into dependent queries. |
| Table or view | Use distinct output names. Tables evaluate at build time. Views evaluate when queried. |
| Incremental append | The default strategy keeps existing rows and appends the query result. |
| Incremental merge | Supply one source row per matching `unique_key`. Use matching key types and a single key or a list of columns. |
| Incremental delete+insert | Replace matching target keys with the incoming rows. |
| Data test | A query returning zero failing rows passes. |

Choose `ignore`, `fail`, `append_new_columns` or `sync_all_columns` with `on_schema_change`. Incremental runs publish a complete replacement table and cache the incoming keyed rows for reuse. Size memory and temporary space for that work. Use dbt materializations for persistent writes and read queries for hooks. Select DuckDB or PostgreSQL for dbt snapshots and enforced contracts.

The adapter returns 64-bit integers as JavaScript `bigint`, decimals as exact text and timestamps as ISO text. Static analysis applies PostgreSQL folding and quoting rules. DataFusion plans and executes the model SQL. The adapter also writes the project and runtime information schema to Parquet.

[Warehouse support](warehouse-support.md) · [CLI](cli.md)
