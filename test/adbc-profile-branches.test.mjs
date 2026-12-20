import assert from "node:assert/strict";
import test from "node:test";
import { baseAdbcConnectOptions, enabled, isTrinoCompatible, mapping, optionMap, stringList, stringValue } from "../dist/adapter/adbc/adbc-profile-options.js";

const profile = (target = {}, overrides = {}) => ({
  profileName: "analytics",
  targetName: "dev",
  adapterType: "adbc",
  schema: "default_schema",
  database: "default_database",
  target,
  ...overrides,
});
const errorCode = (code) => (error) => error?.code === code;

test("converts primitive profile values and recognizes truthy option strings", () => {
  assert.deepEqual(mapping({ value: 1 }), { value: 1 });
  assert.deepEqual(mapping(null), {});
  assert.deepEqual(mapping([1]), {});
  assert.deepEqual(stringList("one"), ["one"]);
  assert.deepEqual(stringList(["one", 1, "two"]), ["one", "two"]);
  assert.deepEqual(stringList(1), []);
  assert.equal(stringValue(""), undefined);
  assert.equal(stringValue("x"), "x");
  assert.equal(stringValue(4), "4");
  assert.equal(stringValue(false), "false");
  assert.equal(stringValue(null), undefined);
  for (const value of [true, 1, " true ", "1", "YES"]) assert.equal(enabled(value), true, String(value));
  for (const value of [false, 0, "false", "no", null, undefined]) assert.equal(enabled(value), false, String(value));
  assert.deepEqual(optionMap({ text: "x", number: 2, boolean: true, empty: "", nil: null, nested: {} }), {
    text: "x",
    number: "2",
    boolean: "true",
  });
  assert.equal(isTrinoCompatible("trino"), true);
  assert.equal(isTrinoCompatible("starburst"), true);
  assert.equal(isTrinoCompatible("presto"), false);
});

test("builds Exasol URIs and validates TLS, certificate, and timeout settings", () => {
  const result = baseAdbcConnectOptions(
    profile({
      host: "db.example",
      port: "8563",
      username: "user name",
      password: "p@ss",
      schema: "analytics",
      tls: "on",
      validate_server_certificate: "off",
      certificate_fingerprint: "sha256:abc",
      transport: "http",
      connection_timeout: 300,
      query_timeout: "0",
      adbc_options: { compression: "true" },
    }),
    "exasol",
  );
  const uri = new URL(result.databaseOptions.uri);
  assert.equal(uri.protocol, "exasol:");
  assert.equal(uri.hostname, "db.example");
  assert.equal(uri.port, "8563");
  assert.equal(uri.username, "user%20name");
  assert.equal(uri.password, "p%40ss");
  assert.equal(uri.pathname, "/analytics");
  assert.equal(uri.searchParams.get("compression"), "true");
  assert.equal(uri.searchParams.get("tls"), "true");
  assert.equal(uri.searchParams.get("validate_certificate"), "false");
  assert.equal(uri.searchParams.get("certificate_fingerprint"), "sha256:abc");
  assert.equal(uri.searchParams.get("transport"), "http");
  assert.equal(uri.searchParams.get("connection_timeout"), "300");
  assert.equal(uri.searchParams.get("query_timeout"), "0");
  const booleanSettings = new URL(
    baseAdbcConnectOptions(profile({ dsn: "db.example", encryption: true, certificate_validation: false }), "exasol").databaseOptions.uri,
  );
  assert.equal(booleanSettings.searchParams.get("tls"), "true");
  assert.equal(booleanSettings.searchParams.get("validate_certificate"), "false");
  assert.throws(() => baseAdbcConnectOptions(profile({}), "exasol"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ dsn: "exasol://[::1" }), "exasol"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ dsn: "http://db.example" }), "exasol"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ dsn: "exasol:///database" }), "exasol"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ dsn: "db.example", encryption: "sometimes" }), "exasol"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ dsn: "db.example", validate_certificate: "sometimes" }), "exasol"), errorCode("INVALID_PROFILE"));
  for (const [field, value] of [
    ["connection_timeout", -1],
    ["connection_timeout", 301],
    ["connection_timeout", 1.5],
    ["query_timeout", -1],
    ["query_timeout", "1.5"],
  ]) {
    assert.throws(() => baseAdbcConnectOptions(profile({ dsn: "db.example", [field]: value }), "exasol"), errorCode("INVALID_PROFILE"));
  }
});

test("maps Athena authentication and BigQuery service credentials", () => {
  assert.deepEqual(
    baseAdbcConnectOptions(
      profile({
        aws_region: "us-east-1",
        database: "catalog",
        s3StagingDir: "s3://bucket",
        aws_access_key_id: "key",
        aws_secret_access_key: "secret",
        aws_session_token: "session",
      }),
      "athena",
    ),
    {
      driver: "athena",
      databaseOptions: {
        "athena.aws.region": "us-east-1",
        "athena.catalog": "catalog",
        "athena.schema": "default_schema",
        "athena.statement.output_location": "s3://bucket",
        "athena.auth.type": "access_key",
        "athena.auth.access_key.access_key_id": "key",
        "athena.auth.access_key.secret_access_key": "secret",
        "athena.auth.access_key.session_token": "session",
      },
    },
  );
  assert.deepEqual(
    baseAdbcConnectOptions(
      profile({ adbc_options: { "athena.auth.type": "profile", "athena.auth.profile.profile_name": "from-options", region: "us-west-2" } }),
      "athena",
    ),
    {
      driver: "athena",
      databaseOptions: {
        "athena.auth.type": "profile",
        "athena.auth.profile.profile_name": "from-options",
        region: "us-west-2",
        "athena.catalog": "default_database",
        "athena.schema": "default_schema",
      },
    },
  );
  assert.deepEqual(
    baseAdbcConnectOptions(
      profile({ project: "p", schema: "d", credentials_json: { type: "service_account", private_key: "secret" }, location: "EU" }),
      "bigquery",
    ),
    {
      driver: "bigquery",
      databaseOptions: {
        "adbc.bigquery.sql.project_id": "p",
        "adbc.bigquery.sql.dataset_id": "d",
        "adbc.bigquery.sql.auth_type": "adbc.bigquery.sql.auth_type.json_credential_string",
        "adbc.bigquery.sql.auth_credentials": '{"type":"service_account","private_key":"secret"}',
        "adbc.bigquery.sql.location": "EU",
      },
    },
  );
  assert.deepEqual(
    baseAdbcConnectOptions(
      profile({ adbc_options: { project: "option-project", dataset: "option-dataset" }, keyfile_json: "{}", keyfile: "/key.json" }),
      "bigquery",
    ),
    {
      driver: "bigquery",
      databaseOptions: {
        project: "option-project",
        dataset: "option-dataset",
        "adbc.bigquery.sql.project_id": "option-project",
        "adbc.bigquery.sql.dataset_id": "option-dataset",
        "adbc.bigquery.sql.auth_type": "adbc.bigquery.sql.auth_type.json_credential_file",
        "adbc.bigquery.sql.auth_credentials": "/key.json",
      },
    },
  );
  assert.throws(() => baseAdbcConnectOptions(profile({}), "bigquery"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ project: "p" }), "bigquery"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ aws_session_token: "partial" }), "athena"), errorCode("INVALID_PROFILE"));
});

test("supports Lake Compute authentication, environment defaults, and target overrides", () => {
  const prior = process.env.DBT_COMPUTE_BASE_URL;
  try {
    delete process.env.DBT_COMPUTE_BASE_URL;
    assert.equal(
      baseAdbcConnectOptions(profile({ token: "secret" }), "lakecompute").databaseOptions["adbc.dbt.base_url"],
      "https://api.lake-compute.fivetran.com/",
    );
    process.env.DBT_COMPUTE_BASE_URL = "https://env.compute/";
    assert.equal(baseAdbcConnectOptions(profile({ token: "secret" }), "lakecompute").databaseOptions["adbc.dbt.base_url"], "https://env.compute/");
  } finally {
    if (prior === undefined) delete process.env.DBT_COMPUTE_BASE_URL;
    else process.env.DBT_COMPUTE_BASE_URL = prior;
  }
  const apiKey = baseAdbcConnectOptions(
    profile({ method: " API_KEY ", api_key: "key", okta_auth_url: "https://auth", okta_token_url: "https://token", okta_client_id: "client" }),
    "lakecompute",
  );
  assert.equal(apiKey.databaseOptions["adbc.dbt.auth.method"], "api_key");
  assert.equal(apiKey.databaseOptions["adbc.dbt.auth.api_key"], "key");
  assert.equal(apiKey.databaseOptions["adbc.dbt.auth.okta.auth_url"], "https://auth");
  assert.equal(apiKey.databaseOptions["adbc.dbt.auth.okta.token_url"], "https://token");
  assert.equal(apiKey.databaseOptions["adbc.dbt.auth.okta.client_id"], "client");
  const fivetran = baseAdbcConnectOptions(
    profile({ method: "fivetran", fivetran_credential: "credential", fivetran_auth_url: "https://fivetran" }),
    "lakecompute",
  );
  assert.equal(fivetran.databaseOptions["adbc.dbt.auth.fivetran.credential"], "credential");
  assert.equal(fivetran.databaseOptions["adbc.dbt.auth.fivetran.api_url"], "https://fivetran");
  assert.doesNotThrow(() => baseAdbcConnectOptions(profile({ method: "okta_browser" }), "lakecompute"));
  assert.throws(() => baseAdbcConnectOptions(profile({ method: "api_key" }), "lakecompute"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ method: "fivetran" }), "lakecompute"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ method: "basic" }), "lakecompute"), errorCode("INVALID_PROFILE"));
});

test("builds Databricks OAuth and Redshift connection URIs", () => {
  const oauth = baseAdbcConnectOptions(
    profile({ host: "workspace.test", http_path: "/sql/path with space", client_id: "id+1", client_secret: "secret/1" }),
    "databricks",
  );
  const oauthUrl = new URL(oauth.databaseOptions.uri);
  assert.equal(oauthUrl.hostname, "workspace.test");
  assert.equal(oauthUrl.pathname, "/sql/path%20with%20space");
  assert.equal(oauthUrl.searchParams.get("authType"), "OAuthM2M");
  assert.equal(oauthUrl.searchParams.get("clientID"), "id+1");
  assert.equal(oauthUrl.searchParams.get("clientSecret"), "secret/1");
  const userOAuth = baseAdbcConnectOptions(profile({ host: "workspace.test", http_path: "sql/warehouse", auth_type: "OAuthU2M" }), "databricks");
  assert.match(userOAuth.databaseOptions.uri, /authType=OauthU2M/);
  assert.deepEqual(baseAdbcConnectOptions(profile({ database: "db name" }), "redshift"), {
    driver: "redshift",
    databaseOptions: { uri: "redshift:///db%20name" },
  });
  assert.deepEqual(
    baseAdbcConnectOptions(
      profile({
        database: "analytics",
        host: "rs.test",
        username: "etl user",
        cluster_type: "multi-node",
        cluster_identifier: "cluster",
        workgroup_name: "wg",
        aws_region: "eu",
      }),
      "redshift",
    ),
    {
      driver: "redshift",
      databaseOptions: {
        uri: "redshift://etl%20user@rs.test:5439/analytics",
        "redshift.cluster_type": "multi-node",
        "redshift.cluster_identifier": "cluster",
        "redshift.workgroup_name": "wg",
        "redshift.aws_region": "eu",
      },
    },
  );
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "workspace.test" }), "databricks"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ http_path: "/sql/warehouse" }), "databricks"), errorCode("INVALID_PROFILE"));
});

test("handles Spark Connect endpoint and auth options", () => {
  assert.deepEqual(baseAdbcConnectOptions(profile({ host: "sc://already-configured", use_ssl: false, user: "client" }), "spark"), {
    driver: "spark",
    databaseOptions: { uri: "sc://already-configured", "adbc.spark.tls.enabled": "false", "adbc.spark.user_id": "client" },
  });
  assert.deepEqual(
    baseAdbcConnectOptions(
      profile({ server_hostname: "https://spark.test/", port: 15003, access_token: "secret", tls_enabled: "YES", user_id: "user" }),
      "spark",
    ),
    {
      driver: "spark",
      databaseOptions: { uri: "sc://spark.test/:15003", "adbc.spark.token": "secret", "adbc.spark.tls.enabled": "true", "adbc.spark.user_id": "user" },
    },
  );
  assert.throws(() => baseAdbcConnectOptions(profile({}), "spark"), errorCode("INVALID_PROFILE"));
});

test("handles Trino protocol, headers, authentication, certificates, and validation failures", () => {
  const none = baseAdbcConnectOptions(
    profile({
      host: "http://trino.test",
      catalog: "",
      schema: "",
      secure: false,
      verify: "no",
      client_tags: ["dbt", 3, "nightly"],
      http_headers: { "X-Run": "nightly" },
      impersonation_user: "user03",
      session_user: "user06",
    }),
    "trino",
  );
  assert.match(
    none.databaseOptions.uri,
    /^trino:\/\/trino\.test:8080\/default_database\/default_schema\?SSL=false&SSLVerification=NONE&clientTags=dbt%2Cnightly$/,
  );
  assert.equal(none.databaseOptions["trino.http_header.X-Run"], "nightly");
  assert.equal(none.databaseOptions["trino.impersonation_user"], "user03");
  assert.equal(none.databaseOptions["trino.session_user"], "user06");
  assert.match(
    baseAdbcConnectOptions(profile({ host: "trino.test", http_scheme: "http" }), "trino").databaseOptions.uri,
    /:8080\/default_database\/default_schema\?SSL=false$/,
  );
  assert.match(
    baseAdbcConnectOptions(profile({ host: "http://trino.test", protocol: "https", port: 9443 }), "trino").databaseOptions.uri,
    /:9443\/default_database\/default_schema$/,
  );
  assert.match(
    baseAdbcConnectOptions(profile({ host: "trino.test", method: "ldap", user: "a b", password: "p@ss" }), "trino").databaseOptions.uri,
    /^trino:\/\/a%20b:p%40ss@/,
  );
  assert.match(baseAdbcConnectOptions(profile({ host: "trino.test", method: "none", user: "user03" }), "trino").databaseOptions.uri, /^trino:\/\/user03@/);
  assert.equal(baseAdbcConnectOptions(profile({ host: "trino.test", method: "oauth" }), "trino").databaseOptions["trino.external_authentication"], "true");
  assert.equal(
    baseAdbcConnectOptions(profile({ host: "trino.test", method: "oauth_console" }), "trino").databaseOptions["trino.external_authentication"],
    "true",
  );
  const certificate = baseAdbcConnectOptions(
    profile({ host: "trino.test", method: "certificate", client_certificate_path: "/cert", client_private_key_path: "/key", ca_cert_path: "/ca" }),
    "trino",
  );
  assert.match(certificate.databaseOptions.uri, /SSLClientCertPath=%2Fcert/);
  assert.match(certificate.databaseOptions.uri, /SSLClientKeyPath=%2Fkey/);
  assert.match(certificate.databaseOptions.uri, /SSLCertPath=%2Fca/);
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "bad host!" }), "trino"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "ftp://trino.test" }), "trino"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "trino.test", method: "kerberos" }), "trino"), errorCode("UNSUPPORTED_AUTH_METHOD"));
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "trino.test", method: "custom" }), "trino"), errorCode("UNSUPPORTED_AUTH_METHOD"));
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "trino.test", method: "password" }), "trino"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "http://trino.test", method: "oauth" }), "trino"), errorCode("INVALID_PROFILE"));
  assert.throws(
    () => baseAdbcConnectOptions(profile({ host: "trino.test", method: "certificate", client_certificate: "/cert" }), "trino"),
    errorCode("INVALID_PROFILE"),
  );
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "trino.test", http_headers: { "X-Bad\nHeader": "x" } }), "trino"), errorCode("INVALID_PROFILE"));
  assert.throws(() => baseAdbcConnectOptions(profile({ host: "trino.test", http_headers: { "X-Bad": "x\nvalue" } }), "trino"), errorCode("INVALID_PROFILE"));
});

test("maps Snowflake authenticator aliases and ClickHouse defaults", () => {
  const authCases = [
    ["externalbrowser", "auth_ext_browser"],
    ["external-browser", "auth_ext_browser"],
    ["oauth", "auth_oauth"],
    ["oauth-authorization-code", "auth_oauth_authorization_code"],
    ["snowflake", "auth_snowflake"],
    ["jwt", "auth_jwt"],
    ["okta", "auth_okta"],
    ["mfa", "auth_mfa"],
    ["pat", "auth_pat"],
    ["auth_custom", "auth_custom"],
    ["custom", "custom"],
  ];
  for (const [authenticator, expected] of authCases) {
    const result = baseAdbcConnectOptions(profile({ account: "account", user: "user03", authenticator }), "snowflake");
    assert.equal(result.databaseOptions["adbc.snowflake.sql.auth_type"], expected);
    assert.equal(result.databaseOptions.username, "user03");
  }
  assert.equal(
    baseAdbcConnectOptions(profile({ account: "account", adbc_options: { "adbc.snowflake.sql.auth_type": "custom" }, authenticator: "oauth" }), "snowflake")
      .databaseOptions["adbc.snowflake.sql.auth_type"],
    "custom",
  );
  assert.throws(() => baseAdbcConnectOptions(profile({}), "snowflake"), errorCode("INVALID_PROFILE"));
  assert.deepEqual(baseAdbcConnectOptions(profile({ host: "clickhouse.test", database: "analytics" }), "clickhouse"), {
    driver: "clickhouse",
    databaseOptions: { uri: "http://clickhouse.test:8123/analytics" },
  });
  assert.match(
    baseAdbcConnectOptions(profile({ host: "clickhouse.test", user: "user03", password: "secret" }), "clickhouse").databaseOptions.uri,
    /^http:\/\/user03:secret@/,
  );
  assert.deepEqual(baseAdbcConnectOptions(profile({ host: "clickhouse.test", secure: true, user: "user name" }, { database: "schema name" }), "clickhouse"), {
    driver: "clickhouse",
    databaseOptions: { uri: "https://user%20name@clickhouse.test:8443/schema%20name" },
  });
  assert.throws(() => baseAdbcConnectOptions(profile({}), "clickhouse"), errorCode("INVALID_PROFILE"));
});
