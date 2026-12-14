import { DbtError } from "../../core/errors.js";
import type { DbtProfile } from "../../core/types.js";

export type AdbcWarehouse =
  "athena" | "bigquery" | "clickhouse" | "databricks" | "exasol" | "lakecompute" | "redshift" | "snowflake" | "spark" | "trino" | "starburst";

export function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

export function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

export function enabled(value: unknown): boolean {
  return value === true || value === 1 || (typeof value === "string" && /^(?:true|1|yes)$/i.test(value.trim()));
}

export function optionMap(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(mapping(value)).flatMap(([key, entry]) => {
      const converted = stringValue(entry);
      return converted === undefined ? [] : [[key, converted]];
    }),
  );
}

function quoteUri(value: string): string {
  return encodeURIComponent(value);
}

export function isTrinoCompatible(warehouse: string): boolean {
  return warehouse === "trino" || warehouse === "starburst";
}

function requiredTargetValue(profile: DbtProfile, keys: string[], options: Record<string, string> = {}): string {
  const target = profile.target;
  for (const key of keys) {
    const value = stringValue(target[key]) ?? options[key];
    if (value !== undefined) return value;
  }
  throw new DbtError(`The ${profile.adapterType} profile requires ${keys.join(" or ")}`, { code: "INVALID_PROFILE" });
}

function copyTargetOptions(
  target: Record<string, unknown>,
  options: Record<string, string>,
  mappings: ReadonlyArray<readonly [source: string, destination: string]>,
): void {
  for (const [source, destination] of mappings) {
    const value = stringValue(target[source]);
    if (value !== undefined) options[destination] ??= value;
  }
}

function profileBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (/^(?:true|1|yes|on)$/i.test(value)) return true;
    if (/^(?:false|0|no|off)$/i.test(value)) return false;
  }
  throw new DbtError(`Exasol profile ${field} must be a boolean`, { code: "INVALID_PROFILE" });
}

function snowflakeAuthType(value: string): string {
  const normalized = value.toLowerCase().replaceAll("-", "_");
  const mapped: Record<string, string> = {
    externalbrowser: "auth_ext_browser",
    external_browser: "auth_ext_browser",
    oauth: "auth_oauth",
    oauth_authorization_code: "auth_oauth_authorization_code",
    snowflake: "auth_snowflake",
    jwt: "auth_jwt",
    okta: "auth_okta",
    mfa: "auth_mfa",
    pat: "auth_pat",
  };
  return mapped[normalized] ?? (normalized.startsWith("auth_") ? normalized : value);
}

export function baseAdbcConnectOptions(
  profile: DbtProfile,
  warehouse: AdbcWarehouse,
): { driver: string; databaseOptions: Record<string, string>; entrypoint?: string } {
  const target = profile.target;
  const driver = stringValue(target.adbc_driver) ?? (warehouse === "starburst" ? "trino" : warehouse === "lakecompute" ? "dbt" : warehouse);
  const options = optionMap(target.adbc_options ?? target.adbcOptions);
  const connectionOptions = (databaseOptions: Record<string, string>) => ({
    driver,
    databaseOptions,
    ...(warehouse === "lakecompute" ? { entrypoint: "AdbcDriverDbtInit" } : {}),
  });
  const configuredUri = stringValue(target.adbc_uri) ?? stringValue(target.uri) ?? options.uri;
  if (configuredUri) return connectionOptions({ ...options, uri: configuredUri });

  if (warehouse === "exasol") {
    const dsn = requiredTargetValue(profile, ["dsn", "host"], options).trim();
    let uri: URL;
    try {
      uri = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(dsn) ? dsn : `exasol://${dsn}`);
    } catch (error) {
      throw new DbtError("Exasol profile host or dsn must be a valid hostname or exasol:// URI", { code: "INVALID_PROFILE", cause: error });
    }
    if (uri.protocol !== "exasol:") {
      throw new DbtError("Exasol profile host or dsn URI must use the exasol:// scheme", { code: "INVALID_PROFILE" });
    }
    if (uri.hostname.length === 0) throw new DbtError("Exasol profile host or dsn must include a hostname", { code: "INVALID_PROFILE" });
    const profilePort = stringValue(target.port);
    if (profilePort !== undefined) uri.port = profilePort;
    const user = stringValue(target.user ?? target.username);
    const password = stringValue(target.password);
    if (user !== undefined) uri.username = user;
    if (password !== undefined) uri.password = password;
    const schema = stringValue(target.schema) ?? profile.schema;
    if (schema) uri.pathname = `/${schema}`;

    for (const [key, value] of Object.entries(options)) {
      if (key !== "uri") uri.searchParams.set(key, value);
    }
    const encryption = target.encryption ?? target.tls;
    if (encryption !== undefined) uri.searchParams.set("tls", String(profileBoolean(encryption, "encryption", true)));
    const certificateValidation = target.certificate_validation ?? target.validate_certificate ?? target.validate_server_certificate;
    if (certificateValidation !== undefined) {
      uri.searchParams.set("validate_certificate", String(profileBoolean(certificateValidation, "certificate_validation", true)));
    }
    const fingerprint = stringValue(target.certificate_fingerprint ?? target.fingerprint);
    if (fingerprint) uri.searchParams.set("certificate_fingerprint", fingerprint);
    const transport = stringValue(target.transport);
    if (transport) uri.searchParams.set("transport", transport);
    for (const field of ["connection_timeout", "query_timeout"] as const) {
      const value = target[field];
      if (value === undefined) continue;
      const timeout = Number(value);
      if (!Number.isInteger(timeout) || timeout < 0 || (field === "connection_timeout" && timeout > 300)) {
        throw new DbtError(`Exasol profile ${field} must be a non-negative integer${field === "connection_timeout" ? " no greater than 300" : ""}`, {
          code: "INVALID_PROFILE",
        });
      }
      uri.searchParams.set(field, String(timeout));
    }
    return connectionOptions({ uri: uri.toString() });
  }

  if (warehouse === "lakecompute") {
    options["adbc.dbt.base_url"] ??= stringValue(target.base_url) ?? process.env.DBT_COMPUTE_BASE_URL ?? "https://api.lake-compute.fivetran.com/";
    copyTargetOptions(target, options, [
      ["organization", "adbc.dbt.organization"],
      ["warehouse", "adbc.dbt.warehouse"],
      ["affinity", "adbc.dbt.affinity"],
      ["timeout_seconds", "adbc.dbt.timeout_seconds"],
      ["dialect", "adbc.dbt.dialect"],
      ["catalog_bundle", "adbc.dbt.catalog_bundle"],
      ["api_key", "adbc.dbt.auth.api_key"],
      ["token", "adbc.dbt.auth.token"],
      ["okta_auth_url", "adbc.dbt.auth.okta.auth_url"],
      ["okta_token_url", "adbc.dbt.auth.okta.token_url"],
      ["okta_client_id", "adbc.dbt.auth.okta.client_id"],
      ["fivetran_credential", "adbc.dbt.auth.fivetran.credential"],
      ["fivetran_auth_url", "adbc.dbt.auth.fivetran.api_url"],
    ]);
    const method = (options["adbc.dbt.auth.method"] ?? stringValue(target.method) ?? "token").trim().toLowerCase();
    options["adbc.dbt.auth.method"] = method;
    if (method === "token" && !options["adbc.dbt.auth.token"]) {
      throw new DbtError("Lake Compute token authentication requires token", { code: "INVALID_PROFILE" });
    }
    if (method === "api_key" && !options["adbc.dbt.auth.api_key"]) {
      throw new DbtError("Lake Compute api_key authentication requires api_key", { code: "INVALID_PROFILE" });
    }
    if (method === "fivetran" && !options["adbc.dbt.auth.fivetran.credential"]) {
      throw new DbtError("Lake Compute fivetran authentication requires fivetran_credential", { code: "INVALID_PROFILE" });
    }
    if (!["token", "api_key", "okta_browser", "fivetran"].includes(method)) {
      throw new DbtError("Lake Compute method must be token, api_key, okta_browser, or fivetran", { code: "INVALID_PROFILE" });
    }
    return connectionOptions(options);
  }

  if (warehouse === "athena") {
    const region = stringValue(target.region_name ?? target.region ?? target.aws_region);
    const catalog = stringValue(target.catalog ?? target.database) ?? profile.database;
    const schema = stringValue(target.schema) ?? profile.schema;
    const workGroup = stringValue(target.work_group ?? target.workgroup);
    const outputLocation = stringValue(target.s3_staging_dir ?? target.s3StagingDir ?? target.output_location);
    if (region) options["athena.aws.region"] ??= region;
    if (catalog) options["athena.catalog"] ??= catalog;
    if (schema) options["athena.schema"] ??= schema;
    if (workGroup) options["athena.work_group"] ??= workGroup;
    if (outputLocation) options["athena.statement.output_location"] ??= outputLocation;

    const profileName = stringValue(target.aws_profile_name) ?? options["athena.auth.profile.profile_name"];
    const accessKeyId = stringValue(target.aws_access_key_id) ?? options["athena.auth.access_key.access_key_id"];
    const secretAccessKey = stringValue(target.aws_secret_access_key) ?? options["athena.auth.access_key.secret_access_key"];
    const sessionToken = stringValue(target.aws_session_token) ?? options["athena.auth.access_key.session_token"];
    if (!options["athena.auth.type"]) {
      if (profileName) options["athena.auth.type"] = "profile";
      else if (accessKeyId !== undefined || secretAccessKey !== undefined || sessionToken !== undefined) options["athena.auth.type"] = "access_key";
    }
    const authType = options["athena.auth.type"]?.toLowerCase();
    if (authType === "profile" && profileName) options["athena.auth.profile.profile_name"] ??= profileName;
    if (authType === "access_key") {
      if (!accessKeyId || !secretAccessKey) {
        throw new DbtError("Athena access_key authentication requires aws_access_key_id and aws_secret_access_key", { code: "INVALID_PROFILE" });
      }
      options["athena.auth.access_key.access_key_id"] ??= accessKeyId;
      options["athena.auth.access_key.secret_access_key"] ??= secretAccessKey;
      if (sessionToken) options["athena.auth.access_key.session_token"] ??= sessionToken;
    }
    return connectionOptions(options);
  }

  if (warehouse === "bigquery") {
    const project = requiredTargetValue(profile, ["project", "project_id", "database"], options);
    const dataset = requiredTargetValue(profile, ["dataset", "schema"], options);
    options["adbc.bigquery.sql.project_id"] ??= project;
    options["adbc.bigquery.sql.dataset_id"] ??= dataset;
    const keyfile = stringValue(target.keyfile ?? target.keyfile_path);
    const keyfileJsonValue = target.keyfile_json ?? target.credentials_json;
    const keyfileJson = stringValue(keyfileJsonValue) ?? (Object.keys(mapping(keyfileJsonValue)).length > 0 ? JSON.stringify(keyfileJsonValue) : undefined);
    if (keyfile) {
      options["adbc.bigquery.sql.auth_type"] ??= "adbc.bigquery.sql.auth_type.json_credential_file";
      options["adbc.bigquery.sql.auth_credentials"] ??= keyfile;
    } else if (keyfileJson) {
      options["adbc.bigquery.sql.auth_type"] ??= "adbc.bigquery.sql.auth_type.json_credential_string";
      options["adbc.bigquery.sql.auth_credentials"] ??= keyfileJson;
    }
    const location = stringValue(target.location);
    if (location) options["adbc.bigquery.sql.location"] ??= location;
    return connectionOptions(options);
  }

  if (warehouse === "snowflake") {
    const account = requiredTargetValue(profile, ["account"], options);
    options["adbc.snowflake.sql.account"] ??= account;
    copyTargetOptions(target, options, [
      ["user", "username"],
      ["username", "username"],
      ["password", "password"],
      ["database", "adbc.snowflake.sql.db"],
      ["schema", "adbc.snowflake.sql.schema"],
      ["warehouse", "adbc.snowflake.sql.warehouse"],
      ["role", "adbc.snowflake.sql.role"],
      ["token", "adbc.snowflake.sql.client_option.auth_token"],
      ["private_key_path", "adbc.snowflake.sql.client_option.jwt_private_key"],
    ]);
    const authenticator = stringValue(target.authenticator);
    if (authenticator) options["adbc.snowflake.sql.auth_type"] ??= snowflakeAuthType(authenticator);
    return connectionOptions(options);
  }

  if (warehouse === "databricks") {
    const host = requiredTargetValue(profile, ["host", "server_hostname", "databricks.host"], options)
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "");
    const httpPath = requiredTargetValue(profile, ["http_path", "databricks.http_path"], options);
    const port = stringValue(target.port) ?? "443";
    const path = httpPath.split("/").map(encodeURIComponent).join("/");
    const token = stringValue(target.token ?? target.access_token ?? options["databricks.access_token"]);
    const clientId = stringValue(target.client_id ?? options["databricks.client_id"]);
    const clientSecret = stringValue(target.client_secret ?? options["databricks.client_secret"]);
    let uri: string;
    if (token) {
      uri = `databricks://token:${quoteUri(token)}@${host}:${port}/${path.replace(/^\//, "")}`;
    } else if (clientId && clientSecret) {
      const query = new URLSearchParams({ authType: "OAuthM2M", clientID: clientId, clientSecret });
      uri = `databricks://${host}:${port}/${path.replace(/^\//, "")}?${query.toString()}`;
    } else if ((stringValue(target.auth_type) ?? "").toLowerCase().includes("oauth")) {
      uri = `databricks://${host}:${port}/${path.replace(/^\//, "")}?authType=OauthU2M`;
    } else {
      throw new DbtError("Databricks profiles require a token, OAuth client credentials, or OAuth user authentication", { code: "INVALID_PROFILE" });
    }
    return connectionOptions({ ...options, uri });
  }

  if (warehouse === "redshift") {
    const database = requiredTargetValue(profile, ["dbname", "database"], options);
    const host = stringValue(target.host) ?? options.host;
    const user = stringValue(target.user ?? target.username ?? options.username);
    const password = stringValue(target.password ?? options.password);
    const port = stringValue(target.port) ?? "5439";
    const credentials = user ? `${quoteUri(user)}${password === undefined ? "" : `:${quoteUri(password)}`}@` : "";
    const uri = host ? `redshift://${credentials}${host}:${port}/${quoteUri(database)}` : `redshift:///${quoteUri(database)}`;
    for (const [source, destination] of [
      ["cluster_type", "redshift.cluster_type"],
      ["cluster_identifier", "redshift.cluster_identifier"],
      ["workgroup_name", "redshift.workgroup_name"],
      ["aws_region", "redshift.aws_region"],
    ] as const) {
      const value = stringValue(target[source]);
      if (value !== undefined) options[destination] ??= value;
    }
    return connectionOptions({ ...options, uri });
  }

  if (warehouse === "spark") {
    const host = requiredTargetValue(profile, ["host", "server_hostname"], options);
    const port = stringValue(target.port) ?? "15002";
    const uri = host.startsWith("sc://") ? host : `sc://${host.replace(/^https?:\/\//, "")}:${port}`;
    const token = stringValue(target.token ?? target.access_token);
    const tls = stringValue(target.use_ssl ?? target.tls_enabled);
    const userId = stringValue(target.user_id ?? target.user);
    if (token) options["adbc.spark.token"] ??= token;
    if (tls !== undefined) options["adbc.spark.tls.enabled"] ??= /^(true|1|yes)$/i.test(tls) ? "true" : "false";
    if (userId) options["adbc.spark.user_id"] ??= userId;
    return connectionOptions({ ...options, uri });
  }

  if (isTrinoCompatible(warehouse)) {
    const platformName = warehouse === "starburst" ? "Starburst" : "Trino";
    const hostValue = requiredTargetValue(profile, ["host", "server_hostname"], options).trim();
    let parsedHost: URL;
    try {
      parsedHost = new URL(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(hostValue) ? hostValue : `https://${hostValue}`);
    } catch (error) {
      throw new DbtError(`${platformName} host must be a hostname or HTTP(S) URL`, { code: "INVALID_PROFILE", cause: error });
    }
    if (parsedHost.protocol !== "https:" && parsedHost.protocol !== "http:") {
      throw new DbtError(`${platformName} host URL must use HTTP or HTTPS`, { code: "INVALID_PROFILE" });
    }
    const configuredProtocol = stringValue(target.http_scheme ?? target.protocol ?? target.scheme)?.toLowerCase();
    const configuredSecure = stringValue(target.secure ?? target.use_ssl ?? target.ssl ?? target.tls_enabled);
    const secure = configuredProtocol
      ? configuredProtocol !== "http"
      : configuredSecure !== undefined
        ? !/^(?:false|0|no|off)$/i.test(configuredSecure)
        : parsedHost.protocol !== "http:";
    const port = stringValue(target.port) ?? (parsedHost.port || (secure ? "8443" : "8080"));
    const catalog = stringValue(target.catalog ?? target.database) ?? profile.database ?? undefined;
    const schema = stringValue(target.schema) ?? profile.schema;
    const user = stringValue(target.user ?? target.username);
    const password = stringValue(target.password);
    const method = (stringValue(target.method) ?? (password ? "password" : "none")).toLowerCase();
    const supportedMethods = new Set(["none", "password", "ldap", "oauth", "oauth_console", "certificate"]);
    if (method === "jwt" || method === "kerberos") {
      throw new DbtError(
        `${platformName} ${method} authentication is not available through the ADBC driver; provide a driver-supported adbc_uri or configure adbc_options`,
        { code: "UNSUPPORTED_AUTH_METHOD" },
      );
    }
    if (!supportedMethods.has(method)) {
      throw new DbtError(`${platformName} authentication method ${JSON.stringify(method)} is not supported through the ADBC driver`, {
        code: "UNSUPPORTED_AUTH_METHOD",
      });
    }
    if ((method === "password" || method === "ldap") && (!user || !password)) {
      throw new DbtError(`${platformName} ${method} authentication requires user and password`, { code: "INVALID_PROFILE" });
    }
    if (["password", "ldap", "oauth", "oauth_console", "certificate"].includes(method) && !secure) {
      throw new DbtError(`${platformName} ${method} authentication requires HTTPS`, { code: "INVALID_PROFILE" });
    }
    const query = new URLSearchParams();
    if (!secure) query.set("SSL", "false");
    const verify = stringValue(target.verify ?? target.ssl_verify ?? target.certificate_validation);
    if (verify !== undefined && /^(?:false|0|no|off)$/i.test(verify)) query.set("SSLVerification", "NONE");
    if (method === "certificate") {
      const clientCertificate = stringValue(target.client_certificate ?? target.client_certificate_path);
      const clientPrivateKey = stringValue(target.client_private_key ?? target.client_private_key_path);
      if (!clientCertificate || !clientPrivateKey) {
        throw new DbtError(`${platformName} certificate authentication requires client_certificate and client_private_key`, { code: "INVALID_PROFILE" });
      }
      query.set("SSLClientCertPath", clientCertificate);
      query.set("SSLClientKeyPath", clientPrivateKey);
      const certificateAuthority = stringValue(target.cert ?? target.ca_cert_path);
      if (certificateAuthority) query.set("SSLCertPath", certificateAuthority);
    }
    if (method === "oauth" || method === "oauth_console") options["trino.external_authentication"] ??= "true";
    copyTargetOptions(target, options, [
      ["impersonation_user", "trino.impersonation_user"],
      ["session_user", "trino.session_user"],
    ]);
    for (const [header, value] of Object.entries(optionMap(target.http_headers))) {
      if (/[\r\n]/.test(header) || /[\r\n]/.test(value))
        throw new DbtError(`${platformName} HTTP header names and values cannot contain newlines`, { code: "INVALID_PROFILE" });
      options[`trino.http_header.${header}`] ??= value;
    }
    const clientTags = stringList(target.client_tags ?? target.clientTags);
    if (clientTags.length > 0) query.set("clientTags", clientTags.join(","));
    const credentials = user
      ? `${encodeURIComponent(user)}${password && (method === "password" || method === "ldap") ? `:${encodeURIComponent(password)}` : ""}@`
      : "";
    const path = [catalog, schema]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .map(encodeURIComponent)
      .join("/");
    const uri = `trino://${credentials}${parsedHost.hostname}:${port}${path ? `/${path}` : ""}${query.size > 0 ? `?${query.toString()}` : ""}`;
    return connectionOptions({ ...options, uri });
  }

  const host = requiredTargetValue(profile, ["host"], options);
  const secure = target.secure === true || target.protocol === "https" || target.scheme === "https";
  const protocol = secure ? "https" : "http";
  const port = stringValue(target.port) ?? (secure ? "8443" : "8123");
  const user = stringValue(target.user ?? target.username);
  const password = stringValue(target.password);
  const database = stringValue(target.database) ?? profile.database ?? profile.schema;
  const auth = user ? `${quoteUri(user)}${password === undefined ? "" : `:${quoteUri(password)}`}@` : "";
  return connectionOptions({ ...options, uri: `${protocol}://${auth}${host}:${port}/${quoteUri(database)}` });
}
