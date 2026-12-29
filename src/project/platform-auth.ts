import { dbtConsole } from "../core/logging.js";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { DbtError } from "../core/errors.js";

const PLATFORM_OAUTH_CLIENT_ID = "854ad54c885f03bbe6ca7eb1e75593fb";
const DEFAULT_REGISTER_URL = "https://us1.dbt.com/register";
const DEFAULT_OAUTH_SCOPES = "account:read identity:read offline_access";
const LOOPBACK_PORT = 29527;
const INTERACTIVE_TIMEOUT_MS = 600_000;
const REQUEST_TIMEOUT_MS = 15_000;

type PlatformCredentialSource = "environment variables" | "OAuth" | "dbt_cloud.yml";

interface PlatformCredential {
  token: string;
  accountHost: string;
  accountId: string;
  source: PlatformCredentialSource;
  kind: "service token" | "personal access token" | "OAuth";
  userId?: string;
  expiresAt?: number;
}

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
  expires_in?: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function nonEmptyEnvironment(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = environment[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function platformAuthError(message: string, code = "DBT_PLATFORM_AUTH_FAILED", cause?: unknown): DbtError {
  return new DbtError(message, { code, ...(cause === undefined ? {} : { cause }) });
}

function credentialKind(token: string): PlatformCredential["kind"] {
  return token.startsWith("dbtu_") ? "personal access token" : "service token";
}

function platformCredentialFromEnvironment(environment: NodeJS.ProcessEnv): PlatformCredential | undefined {
  const accountHost = nonEmptyEnvironment(environment, "DBT_CLOUD_ACCOUNT_HOST");
  const token = nonEmptyEnvironment(environment, "DBT_CLOUD_TOKEN");
  const accountId = nonEmptyEnvironment(environment, "DBT_CLOUD_ACCOUNT_ID");
  if (!accountHost || !token || !accountId) return undefined;
  if (!/^\d+$/.test(accountId)) {
    throw platformAuthError("DBT_CLOUD_ACCOUNT_ID " + JSON.stringify(accountId) + " is not a valid integer", "DBT_PLATFORM_AUTH_MALFORMED");
  }
  return { token, accountHost, accountId, source: "environment variables", kind: credentialKind(token) };
}

function jwtClaims(token: string): Record<string, unknown> {
  const segment = token.split(".")[1];
  if (!segment) throw platformAuthError("The dbt Platform access token is not a valid JWT");
  try {
    const parsed = record(JSON.parse(Buffer.from(segment, "base64url").toString("utf8")));
    if (!parsed) throw new Error("JWT claims must be an object");
    return parsed;
  } catch (error) {
    throw platformAuthError("Could not decode the dbt Platform access token", "DBT_PLATFORM_AUTH_FAILED", error);
  }
}

function jwtId(value: unknown, name: string): string {
  const id = stringValue(value);
  if (!id || !/^\d+$/.test(id)) throw platformAuthError("The dbt Platform access token is missing a valid " + name + " claim");
  return id;
}

function accountIdentity(accessToken: string): { userId: string; accountId: string; accountHost: string } {
  const claims = jwtClaims(accessToken);
  const userId = jwtId(claims.sub, "sub");
  const accountId = jwtId(claims["https://dbt.com/account_id"], "https://dbt.com/account_id");
  const issuer = stringValue(claims.iss);
  if (!issuer) throw platformAuthError("The dbt Platform access token is missing its issuer claim");
  try {
    const accountHost = new URL(issuer).hostname;
    if (!accountHost) throw new Error("issuer host is empty");
    return { userId, accountId, accountHost };
  } catch (error) {
    throw platformAuthError("Could not read the account host from the dbt Platform access token", "DBT_PLATFORM_AUTH_FAILED", error);
  }
}

function sessionCachePath(): string {
  return path.join(os.homedir(), ".dbt", "oauth_sessions.json");
}

async function readSessionCache(filePath: string): Promise<{ version: number; sessions: unknown[] } | undefined> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw platformAuthError("Could not read dbt Platform sessions at " + filePath, "DBT_PLATFORM_AUTH_INACCESSIBLE", error);
  }
  try {
    const parsed = record(JSON.parse(content));
    if (!Array.isArray(parsed?.sessions)) throw new Error("sessions must be an array");
    const version = typeof parsed.version === "number" ? parsed.version : 1;
    return { version, sessions: parsed.sessions };
  } catch (error) {
    throw platformAuthError("dbt Platform sessions at " + filePath + " are invalid", "DBT_PLATFORM_AUTH_MALFORMED", error);
  }
}

function oauthCredential(session: Record<string, unknown>): PlatformCredential | undefined {
  const token = stringValue(session.access_token);
  const accountHost = stringValue(session.account_host);
  const accountId = stringValue(session.account_id);
  const userId = stringValue(session.user_id);
  const expiresAtSeconds = Number(session.expires_at);
  if (!token || !accountHost || !accountId || !userId || !Number.isFinite(expiresAtSeconds)) return undefined;
  return {
    token,
    accountHost,
    accountId,
    source: "OAuth",
    kind: "OAuth",
    userId,
    expiresAt: expiresAtSeconds * 1000,
  };
}

function normalizedHost(value: string): string | undefined {
  try {
    return new URL(value.includes("://") ? value : "https://" + value).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

async function refreshOAuthSession(
  filePath: string,
  cache: { version: number; sessions: unknown[] },
  selected: Record<string, unknown>,
  clientId: string,
  refreshToken: string,
): Promise<PlatformCredential> {
  const accountHost = stringValue(selected.account_host);
  const accountId = stringValue(selected.account_id);
  if (!accountHost || !accountId) throw platformAuthError("The OAuth session is missing its account host or account ID", "DBT_PLATFORM_AUTH_MALFORMED");
  const tokenUrl = new URL("/oauth/token", "https://" + accountHost.replace(/^https?:\/\//i, "")).toString();
  let response: Response;
  try {
    response = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw platformAuthError("Could not refresh dbt Platform credentials", "DBT_PLATFORM_AUTH_FAILED", error);
  }
  const body = await response.text();
  if (response.status >= 400 && response.status < 500) {
    throw platformAuthError("dbt Platform credentials have expired; run dbt login to sign in again", "DBT_PLATFORM_AUTH_EXPIRED");
  }
  if (!response.ok) {
    throw platformAuthError("dbt Platform credential refresh returned HTTP " + response.status + ": " + body.slice(0, 300));
  }
  let refreshed: OAuthTokenResponse;
  try {
    refreshed = JSON.parse(body) as OAuthTokenResponse;
  } catch (error) {
    throw platformAuthError("dbt Platform credential refresh returned invalid JSON", "DBT_PLATFORM_AUTH_FAILED", error);
  }
  if (!refreshed.access_token) throw platformAuthError("dbt Platform credential refresh did not return an access token");
  const identity = accountIdentity(refreshed.access_token);
  if (identity.accountId !== accountId || normalizedHost(identity.accountHost) !== normalizedHost(accountHost)) {
    throw platformAuthError("Refreshed dbt Platform credentials belong to a different account");
  }
  const expiresIn = typeof refreshed.expires_in === "number" && refreshed.expires_in > 0 ? refreshed.expires_in : 3600;
  const updated = {
    ...selected,
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token ?? refreshToken,
    id_token: refreshed.id_token ?? selected.id_token,
    scopes: refreshed.scope?.split(/\s+/).filter(Boolean) ?? selected.scopes,
    expires_at: Math.floor(Date.now() / 1000 + expiresIn),
  };
  await writeSessionCache(filePath, {
    version: cache.version,
    sessions: cache.sessions.map((session) => (session === selected ? updated : session)),
  });
  return oauthCredential(updated)!;
}

async function writeSessionCache(filePath: string, cache: { version: number; sessions: unknown[] }): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(cache, null, 2), { mode: 0o600 });
  await chmod(filePath, 0o600);
}

async function platformCredentialFromSession(environment: NodeJS.ProcessEnv): Promise<PlatformCredential | undefined> {
  const filePath = sessionCachePath();
  const cache = await readSessionCache(filePath);
  if (!cache) return undefined;
  const clientId = nonEmptyEnvironment(environment, "DBT_OAUTH_CLIENT_ID") ?? PLATFORM_OAUTH_CLIENT_ID;
  const matching = cache.sessions.flatMap((value) => {
    const session = record(value);
    if (!session || session.client_id !== clientId) return [];
    if (!oauthCredential(session)) return [];
    return [session];
  });
  const current = matching.find((session) => Number(session.expires_at) * 1000 > Date.now());
  if (current) return oauthCredential(current);
  let firstError: unknown;
  for (const session of matching) {
    const refreshToken = stringValue(session.refresh_token);
    if (!refreshToken) continue;
    try {
      return await refreshOAuthSession(filePath, cache, session, clientId, refreshToken);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined) throw firstError;
  if (matching.length > 0) {
    throw platformAuthError("dbt Platform credentials have expired; run dbt login to sign in again", "DBT_PLATFORM_AUTH_EXPIRED");
  }
  return undefined;
}

async function platformCredentialFromCloudYaml(environment: NodeJS.ProcessEnv): Promise<PlatformCredential | undefined> {
  const candidates = [path.resolve(process.cwd(), "dbt_cloud.yml"), path.join(os.homedir(), ".dbt", "dbt_cloud.yml")];
  let content: string | undefined;
  let sourcePath: string | undefined;
  for (const filePath of candidates) {
    try {
      content = await readFile(filePath, "utf8");
      sourcePath = filePath;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw platformAuthError("Could not read dbt Cloud configuration at " + filePath, "DBT_PLATFORM_AUTH_INACCESSIBLE", error);
      }
    }
  }
  if (content === undefined) return undefined;
  let cloud: Record<string, unknown> | undefined;
  try {
    cloud = record(parseYaml(content));
    if (!cloud) throw new Error("configuration must be a mapping");
  } catch (error) {
    throw platformAuthError("Could not parse dbt Cloud configuration at " + sourcePath, "DBT_PLATFORM_AUTH_MALFORMED", error);
  }
  let projectCloud: Record<string, unknown> | undefined;
  try {
    const project = record(parseYaml(await readFile(path.resolve(process.cwd(), "dbt_project.yml"), "utf8")));
    projectCloud = record(project?.["dbt-cloud"]);
  } catch {
    projectCloud = undefined;
  }
  const context = record(cloud?.context) ?? {};
  const projectId =
    nonEmptyEnvironment(environment, "DBT_CLOUD_PROJECT_ID") ?? stringValue(projectCloud?.["project-id"]) ?? stringValue(context["active-project"]);
  const requestedHost = nonEmptyEnvironment(environment, "DBT_CLOUD_ACCOUNT_HOST") ?? stringValue(projectCloud?.["account-host"]);
  const activeHost = requestedHost ?? stringValue(context["active-host"]);
  const projects = Array.isArray(cloud?.projects)
    ? cloud.projects.flatMap((value) => {
        const entry = record(value);
        return entry ? [entry] : [];
      })
    : [];
  const matching = projects.filter((entry) => stringValue(entry["project-id"]) === projectId);
  const selected =
    matching.find((entry) => stringValue(entry["account-host"]) === activeHost) ??
    (requestedHost === undefined && matching.length === 1 ? matching[0] : undefined);
  if (!selected) return undefined;
  const token = stringValue(selected["token-value"]);
  const accountId = stringValue(selected["account-id"]);
  const accountHost = stringValue(selected["account-host"]);
  if (!token) throw platformAuthError("token-value is empty in dbt Cloud configuration; re-download it from dbt Platform", "DBT_PLATFORM_AUTH_MALFORMED");
  if (!accountId || !/^\d+$/.test(accountId)) {
    throw platformAuthError("account-id in dbt Cloud configuration is not a valid integer", "DBT_PLATFORM_AUTH_MALFORMED");
  }
  if (!accountHost) return undefined;
  return { token, accountHost, accountId, source: "dbt_cloud.yml", kind: credentialKind(token) };
}

async function resolvePlatformCredential(environment: NodeJS.ProcessEnv): Promise<PlatformCredential> {
  let firstError: unknown;
  for (const resolve of [
    () => platformCredentialFromEnvironment(environment),
    () => platformCredentialFromSession(environment),
    () => platformCredentialFromCloudYaml(environment),
  ]) {
    try {
      const credential = await resolve();
      if (credential) return credential;
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined) throw firstError;
  throw platformAuthError("Not authenticated", "DBT_PLATFORM_NOT_AUTHENTICATED");
}

function formatExpiry(expiresAt: number): string {
  const remaining = Math.floor((expiresAt - Date.now()) / 1000);
  if (remaining <= 0) return "expired; run dbt login to sign in again";
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  return hours > 0 ? "in " + hours + "h " + minutes + "m" : "in " + minutes + "m";
}

export async function showPlatformLoginStatus(environment: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const credential = await resolvePlatformCredential(environment);
    dbtConsole.log("Status: authenticated (via " + credential.source + ")");
    if (credential.kind === "OAuth") {
      dbtConsole.log("  account host:  " + credential.accountHost);
      dbtConsole.log("  account ID:    " + credential.accountId);
      dbtConsole.log("  user ID:       " + (credential.userId ?? "unknown"));
      dbtConsole.log("  expires:       " + formatExpiry(credential.expiresAt ?? 0));
    } else {
      dbtConsole.log("  type:          " + credential.kind);
      dbtConsole.log("  account host:  " + credential.accountHost);
      dbtConsole.log("  account ID:    " + credential.accountId);
    }
    return 0;
  } catch (error) {
    if (error instanceof DbtError && error.code === "DBT_PLATFORM_NOT_AUTHENTICATED") {
      dbtConsole.log("Status: unauthenticated");
      dbtConsole.log("  sources checked (in order):");
      dbtConsole.log("    1. env vars:       DBT_CLOUD_ACCOUNT_HOST, DBT_CLOUD_TOKEN, DBT_CLOUD_ACCOUNT_ID");
      dbtConsole.log("    2. OAuth session:  ~/.dbt/oauth_sessions.json (run dbt login to create one)");
      dbtConsole.log("    3. dbt_cloud.yml:  ./dbt_cloud.yml or ~/.dbt/dbt_cloud.yml");
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof DbtError && error.code === "DBT_PLATFORM_AUTH_EXPIRED") {
      dbtConsole.log("Status: unauthenticated (credentials expired)");
      dbtConsole.log("  run dbt login to re-authenticate");
    } else {
      dbtConsole.log("Status: unauthenticated (credential source is invalid: " + message + ")");
    }
    return 1;
  }
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.once("error", () => {
    dbtConsole.warn("Cannot open browser. Copy this URL into your browser to authorize the CLI:");
    dbtConsole.warn(url);
  });
  child.unref();
}

async function loginScopes(environment: NodeJS.ProcessEnv, clientId: string): Promise<string> {
  const values = [DEFAULT_OAUTH_SCOPES, nonEmptyEnvironment(environment, "DBT_OAUTH_SCOPES") ?? ""];
  try {
    const cache = await readSessionCache(sessionCachePath());
    const session = cache?.sessions.map(record).find((entry) => entry?.client_id === clientId);
    if (Array.isArray(session?.scopes)) {
      values.push(session.scopes.flatMap((scope) => (typeof scope === "string" ? [scope] : [])).join(" "));
    }
  } catch {
    // Keep the default scopes when cached session data is unavailable.
  }
  const scopes = new Set<string>();
  for (const value of values) {
    for (const scope of value.split(/\s+/).filter(Boolean)) scopes.add(scope);
  }
  return [...scopes].join(" ");
}

function loginBaseUrl(host: string): string {
  const trimmed = host.trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(trimmed) ? trimmed : "https://" + trimmed;
}

function buildAuthorizeUrl(options: {
  environment: NodeJS.ProcessEnv;
  redirectUri: string;
  clientId: string;
  scope: string;
  state: string;
  challenge: string;
}): { url: string; loginHost?: string; accountId?: string } {
  const loginHost = nonEmptyEnvironment(options.environment, "DBT_CLOUD_LOGIN_HOST");
  const accountId = nonEmptyEnvironment(options.environment, "DBT_CLOUD_LOGIN_ACCOUNT_ID");
  const sourceApplication = nonEmptyEnvironment(options.environment, "DBT_OAUTH_SOURCE_APP") ?? "core_v2";
  const registerUrl = nonEmptyEnvironment(options.environment, "DBT_CLOUD_REGISTER_URL") ?? DEFAULT_REGISTER_URL;
  let url: URL;
  try {
    url = new URL(loginHost ? loginBaseUrl(loginHost) + "/oauth/authorize" : registerUrl);
  } catch (error) {
    throw platformAuthError("Could not build the dbt Platform authorization URL", "DBT_PLATFORM_AUTH_FAILED", error);
  }
  url.searchParams.set(loginHost ? "redirect_uri" : "redirect_url", options.redirectUri);
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("code_challenge", options.challenge);
  url.searchParams.set("state", options.state);
  url.searchParams.set("scope", options.scope);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge_method", "S256");
  if (loginHost && accountId) url.searchParams.set("account_id", accountId);
  url.searchParams.set("_dbtsrc", sourceApplication);
  return {
    url: url.toString(),
    ...(loginHost ? { loginHost: loginBaseUrl(loginHost) } : {}),
    ...(loginHost && accountId ? { accountId } : {}),
  };
}

async function authorizationCode(options: {
  server: ReturnType<typeof createServer>;
  redirectUri: string;
  expectedState: string;
  requireAccountUrl: boolean;
  authorizationUrl: string;
}): Promise<{ code: string; accountUrl?: string; redirectUri: string }> {
  dbtConsole.log("Opening your browser to complete login...");
  dbtConsole.log(options.authorizationUrl);
  dbtConsole.log("If you need to reset your password, complete the reset, then re-run dbt login to finish authenticating.");
  dbtConsole.log("\nWaiting for authentication.");
  openBrowser(options.authorizationUrl);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(platformAuthError("Interactive authentication timed out after 600 seconds"));
    }, INTERACTIVE_TIMEOUT_MS);
    options.server.once("request", (request, response) => {
      const callback = new URL(request.url ?? "/", options.redirectUri);
      const oauthError = callback.searchParams.get("error");
      if (oauthError) {
        const description = callback.searchParams.get("error_description");
        const message = description ? oauthError + ": " + description : oauthError;
        response.writeHead(500, { "content-type": "text/html; charset=utf-8" });
        response.end("<h1>Authentication failed</h1><p>" + message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "</p>");
        clearTimeout(timer);
        reject(platformAuthError(message));
        return;
      }
      const state = callback.searchParams.get("state");
      const code = callback.searchParams.get("code");
      const accountUrl = callback.searchParams.get("account_url") ?? undefined;
      if (state !== options.expectedState || !code || (options.requireAccountUrl && !accountUrl)) {
        response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        response.end("<h1>Invalid dbt login response</h1>");
        clearTimeout(timer);
        reject(platformAuthError("OAuth callback did not contain a valid state, code, and account URL"));
        return;
      }
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<h1>You're all set</h1><p>Your account is ready. You can close this tab and return to the CLI.</p>");
      const exchangeRedirect = new URL(options.redirectUri);
      if (accountUrl) exchangeRedirect.searchParams.set("account_url", accountUrl);
      clearTimeout(timer);
      resolve({ code, ...(accountUrl ? { accountUrl } : {}), redirectUri: exchangeRedirect.toString() });
    });
  });
}

async function exchangeAuthorizationCode(options: {
  accountUrl: string;
  accountId?: string;
  clientId: string;
  code: string;
  redirectUri: string;
  verifier: string;
}): Promise<OAuthTokenResponse> {
  let tokenUrl: URL;
  try {
    const account = new URL(options.accountUrl);
    if (account.protocol !== "https:" && account.protocol !== "http:") throw new Error("account URL must use HTTP or HTTPS");
    tokenUrl = new URL("/oauth/token", account);
    if (options.accountId) tokenUrl.searchParams.set("account_id", options.accountId);
  } catch (error) {
    throw platformAuthError("The login response contained an invalid account URL", "DBT_PLATFORM_AUTH_FAILED", error);
  }
  let response: Response;
  try {
    response = await fetch(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: options.code,
        client_id: options.clientId,
        code_verifier: options.verifier,
        redirect_uri: options.redirectUri,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw platformAuthError("dbt Platform token exchange request failed", "DBT_PLATFORM_AUTH_FAILED", error);
  }
  const body = await response.text();
  if (!response.ok) throw platformAuthError("dbt Platform token exchange returned HTTP " + response.status + ": " + body.slice(0, 300));
  try {
    return JSON.parse(body) as OAuthTokenResponse;
  } catch (error) {
    throw platformAuthError("dbt Platform token exchange returned invalid JSON", "DBT_PLATFORM_AUTH_FAILED", error);
  }
}

async function saveOAuthSession(session: Record<string, unknown>): Promise<void> {
  const filePath = sessionCachePath();
  const cache = (await readSessionCache(filePath)) ?? { version: 1, sessions: [] };
  const clientId = stringValue(session.client_id);
  const accountId = stringValue(session.account_id);
  if (!clientId || !accountId) throw platformAuthError("The OAuth session is missing its client or account ID");
  const index = cache.sessions.findIndex((value) => {
    const existing = record(value);
    return existing?.client_id === clientId && String(existing.account_id) === accountId;
  });
  const sessions = [...cache.sessions];
  if (index < 0) sessions.push(session);
  else sessions[index] = session;
  await writeSessionCache(filePath, { version: cache.version, sessions });
}

async function runInteractiveLogin(environment: NodeJS.ProcessEnv): Promise<number> {
  if (!process.stdout.isTTY) {
    throw new DbtError("dbt login requires an interactive terminal", { code: "CLI_USAGE" });
  }
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(LOOPBACK_PORT, "127.0.0.1", resolve);
  }).catch((error) => {
    throw platformAuthError("Could not start the dbt login callback on port " + LOOPBACK_PORT, "DBT_PLATFORM_AUTH_FAILED", error);
  });
  const redirectUri = "http://localhost:" + LOOPBACK_PORT + "/";
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const expectedState = randomBytes(16).toString("base64url");
  const clientId = nonEmptyEnvironment(environment, "DBT_OAUTH_CLIENT_ID") ?? PLATFORM_OAUTH_CLIENT_ID;
  try {
    const authorization = buildAuthorizeUrl({
      environment,
      redirectUri,
      clientId,
      scope: await loginScopes(environment, clientId),
      state: expectedState,
      challenge,
    });
    const redirect = await authorizationCode({
      server,
      redirectUri,
      expectedState,
      requireAccountUrl: authorization.loginHost === undefined,
      authorizationUrl: authorization.url,
    });
    const accountUrl = authorization.loginHost ?? redirect.accountUrl;
    if (!accountUrl) throw platformAuthError("Login response did not include an account URL");
    const token = await exchangeAuthorizationCode({
      accountUrl,
      ...(authorization.accountId ? { accountId: authorization.accountId } : {}),
      clientId,
      code: redirect.code,
      redirectUri: redirect.redirectUri,
      verifier,
    });
    if (!token.access_token) throw platformAuthError("dbt Platform did not return an access token");
    const identity = accountIdentity(token.access_token);
    const expiresIn = typeof token.expires_in === "number" && token.expires_in > 0 ? token.expires_in : 3600;
    const session = {
      access_token: token.access_token,
      ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}),
      scopes: (token.scope ?? "").split(/\s+/).filter(Boolean),
      ...(token.id_token ? { id_token: token.id_token } : {}),
      expires_at: Math.floor(Date.now() / 1000 + expiresIn),
      account_host: identity.accountHost,
      account_id: Number.isSafeInteger(Number(identity.accountId)) ? Number(identity.accountId) : identity.accountId,
      user_id: Number.isSafeInteger(Number(identity.userId)) ? Number(identity.userId) : identity.userId,
      client_id: clientId,
    };
    await saveOAuthSession(session);
    dbtConsole.log("Congratulations! You are now signed in.");
    return 0;
  } finally {
    server.close();
  }
}

export async function runDbtLoginCommand(positional: readonly string[], environment: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (positional.length === 0) return runInteractiveLogin(environment);
  if (positional.length === 1 && positional[0] === "status") return showPlatformLoginStatus(environment);
  if (positional[0] !== "status") {
    throw new DbtError("Unknown login command " + JSON.stringify(positional[0] ?? ""), { code: "CLI_USAGE" });
  }
  throw new DbtError("login status does not accept positional arguments", { code: "CLI_USAGE" });
}
