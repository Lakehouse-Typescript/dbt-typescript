import assert from "node:assert/strict";
import test from "node:test";
import { baseAdbcConnectOptions } from "../dist/adapter/adbc/adbc-profile-options.js";

function profile(adapterType, target, overrides = {}) {
  return {
    profileName: "analytics",
    targetName: "dev",
    adapterType,
    schema: "default_schema",
    database: "default_database",
    threads: 4,
    credentials: {},
    target,
    ...overrides,
  };
}

const cases = [
  {
    name: "Athena region, catalog, output and profile authentication",
    warehouse: "athena",
    target: {
      region_name: "eu-west-1",
      catalog: "warehouse",
      schema: "analytics",
      work_group: "primary",
      s3_staging_dir: "s3://results/",
      aws_profile_name: "analytics",
    },
    expected: {
      driver: "athena",
      databaseOptions: {
        "athena.aws.region": "eu-west-1",
        "athena.catalog": "warehouse",
        "athena.schema": "analytics",
        "athena.work_group": "primary",
        "athena.statement.output_location": "s3://results/",
        "athena.auth.type": "profile",
        "athena.auth.profile.profile_name": "analytics",
      },
    },
  },
  {
    name: "BigQuery project, dataset, credentials and location",
    warehouse: "bigquery",
    target: { project_id: "warehouse-project", dataset: "analytics", keyfile_path: "/keys/service-account.json", location: "EU" },
    expected: {
      driver: "bigquery",
      databaseOptions: {
        "adbc.bigquery.sql.project_id": "warehouse-project",
        "adbc.bigquery.sql.dataset_id": "analytics",
        "adbc.bigquery.sql.auth_type": "adbc.bigquery.sql.auth_type.json_credential_file",
        "adbc.bigquery.sql.auth_credentials": "/keys/service-account.json",
        "adbc.bigquery.sql.location": "EU",
      },
    },
  },
  {
    name: "ClickHouse secure HTTP URI and credentials",
    warehouse: "clickhouse",
    target: { host: "clickhouse.test", protocol: "https", port: 8443, database: "analytics", user: "reporter", password: "p@ss" },
    expected: { driver: "clickhouse", databaseOptions: { uri: "https://reporter:p%40ss@clickhouse.test:8443/analytics" } },
  },
  {
    name: "Databricks token and SQL warehouse path",
    warehouse: "databricks",
    target: { host: "https://workspace.cloud/", http_path: "/sql/warehouse", token: "secret+/value" },
    expected: { driver: "databricks", databaseOptions: { uri: "databricks://token:secret%2B%2Fvalue@workspace.cloud:443/sql/warehouse" } },
  },
  {
    name: "Exasol DSN, TLS and timeout settings",
    warehouse: "exasol",
    target: { dsn: "db.example", user: "reporter", password: "p@ss", schema: "analytics", encryption: false, query_timeout: 5 },
    expected: { driver: "exasol", databaseOptions: { uri: "exasol://reporter:p%40ss@db.example/analytics?tls=false&query_timeout=5" } },
  },
  {
    name: "Lake Compute authentication and entrypoint",
    warehouse: "lakecompute",
    target: { base_url: "https://compute.test", organization: "acme", warehouse: "prod", token: "token-value" },
    expected: {
      driver: "dbt",
      entrypoint: "AdbcDriverDbtInit",
      databaseOptions: {
        "adbc.dbt.base_url": "https://compute.test",
        "adbc.dbt.organization": "acme",
        "adbc.dbt.warehouse": "prod",
        "adbc.dbt.auth.token": "token-value",
        "adbc.dbt.auth.method": "token",
      },
    },
  },
  {
    name: "Redshift database URI and AWS region",
    warehouse: "redshift",
    target: { database: "analytics", host: "warehouse.us-east-1.test", user: "etl", password: "p@ss", aws_region: "us-east-1" },
    expected: {
      driver: "redshift",
      databaseOptions: { uri: "redshift://etl:p%40ss@warehouse.us-east-1.test:5439/analytics", "redshift.aws_region": "us-east-1" },
    },
  },
  {
    name: "Snowflake account, role and OAuth authenticator",
    warehouse: "snowflake",
    target: { account: "acme", username: "ELLA", database: "ANALYTICS", schema: "PUBLIC", warehouse: "COMPUTE", role: "TRANSFORMER", authenticator: "oauth" },
    expected: {
      driver: "snowflake",
      databaseOptions: {
        "adbc.snowflake.sql.account": "acme",
        username: "ELLA",
        "adbc.snowflake.sql.db": "ANALYTICS",
        "adbc.snowflake.sql.schema": "PUBLIC",
        "adbc.snowflake.sql.warehouse": "COMPUTE",
        "adbc.snowflake.sql.role": "TRANSFORMER",
        "adbc.snowflake.sql.auth_type": "auth_oauth",
      },
    },
  },
  {
    name: "Spark Connect endpoint, token and TLS",
    warehouse: "spark",
    target: { host: "spark.test", token: "spark-token", tls_enabled: true, user_id: "client" },
    expected: {
      driver: "spark",
      databaseOptions: {
        uri: "sc://spark.test:15002",
        "adbc.spark.token": "spark-token",
        "adbc.spark.tls.enabled": "true",
        "adbc.spark.user_id": "client",
      },
    },
  },
  {
    name: "Trino password URI, catalog and schema",
    warehouse: "trino",
    target: { host: "https://trino.test", database: "hive", schema: "analytics", user: "user03", password: "secret", method: "password" },
    expected: { driver: "trino", databaseOptions: { uri: "trino://user03:secret@trino.test:8443/hive/analytics" } },
  },
  {
    name: "Starburst uses the Trino driver with HTTP",
    warehouse: "starburst",
    target: { host: "http://starburst.test", catalog: "warehouse", secure: false },
    expected: { driver: "trino", databaseOptions: { uri: "trino://starburst.test:8080/warehouse/default_schema?SSL=false" } },
  },
];

for (const { name, warehouse, target, expected } of cases) {
  test(`maps ${name}`, () => {
    assert.deepEqual(baseAdbcConnectOptions(profile(warehouse, target), warehouse), expected);
  });
}

test("preserves direct ADBC driver, URI and option overrides", () => {
  assert.deepEqual(
    baseAdbcConnectOptions(
      profile("trino", { adbc_driver: "custom-driver", adbc_uri: "custom://warehouse", adbc_options: { retries: 3, enabled: true } }),
      "trino",
    ),
    { driver: "custom-driver", databaseOptions: { retries: "3", enabled: "true", uri: "custom://warehouse" } },
  );
});

const invalidProfiles = [
  ["BigQuery requires project and dataset", "bigquery", {}, "INVALID_PROFILE"],
  ["Athena access key authentication requires both credentials", "athena", { aws_access_key_id: "key", method: "access_key" }, "INVALID_PROFILE"],
  ["Databricks requires a supported authentication method", "databricks", { host: "workspace.test", http_path: "/sql/warehouse" }, "INVALID_PROFILE"],
  ["Exasol rejects an HTTP DSN", "exasol", { dsn: "https://db.example" }, "INVALID_PROFILE"],
  ["Lake Compute requires the selected auth credential", "lakecompute", { method: "token" }, "INVALID_PROFILE"],
  ["Trino rejects JWT authentication", "trino", { host: "trino.test", method: "jwt" }, "UNSUPPORTED_AUTH_METHOD"],
];

for (const [name, warehouse, target, code] of invalidProfiles) {
  test(`rejects invalid profile: ${name}`, () => {
    assert.throws(
      () => baseAdbcConnectOptions(profile(warehouse, target), warehouse),
      (error) => error.code === code,
    );
  });
}
