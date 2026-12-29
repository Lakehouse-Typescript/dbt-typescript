import { dbtConsole } from "../core/logging.js";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { DbtError } from "../core/errors.js";
import type { StateServiceConfig } from "./state-service-config.js";

const PLATFORM_OAUTH_CLIENT_ID = "854ad54c885f03bbe6ca7eb1e75593fb";
const STATE_SCOPE = "runcache:scope:orgs";
const LOOPBACK_PORT = 29525;
const TOKEN_TIMEOUT_MS = 15_000;
const INTERACTIVE_TIMEOUT_MS = 300_000;
const TOKEN_REFRESH_WINDOW_MS = 300_000;

interface TokenResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  scope?: string;
}

interface StateToken {
  idToken: string;
  scope: string;
  expiresAt?: number;
  refreshToken?: string;
  platformAccountId?: string;
}

interface StoredStateToken {
  scope: string;
  token_type?: string;
  id_token: string;
  expires_at?: number;
  access_token?: string;
  refresh_token?: string;
  platform_account_id?: string;
}

interface PlatformCredential {
  token: string;
  accountHost: string;
  accountId: string;
}

interface ParsedScope {
  orgIds: string[];
  appOrgIds: string[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function authError(message: string, cause?: unknown): DbtError {
  return new DbtError(message, { code: "STATE_SERVICE_AUTH_FAILED", ...(cause === undefined ? {} : { cause }) });
}

function jwtClaims(token: string): Record<string, unknown> {
  const segment = token.split(".")[1];
  if (!segment) throw authError("dbt State received an invalid OAuth JWT");
  try {
    const claims: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    const parsed = record(claims);
    if (!parsed) throw new Error("JWT claims must be an object");
    return parsed;
  } catch (error) {
    throw authError("dbt State received an invalid OAuth JWT", error);
  }
}

function parseScope(value: string): ParsedScope {
  const orgIds: string[] = [];
  const appOrgIds: string[] = [];
  for (const part of value.split(/\s+/).filter(Boolean)) {
    const kind = part.startsWith("runcache:scope:org:") ? "org" : part.startsWith("runcache:scope:app:") ? "app" : undefined;
    if (!kind) continue;
    const components = part.split(":");
    const orgId = components[3];
    if (components.length < 5 || !orgId) throw authError(`Invalid OAuth scope ${JSON.stringify(part)}`);
    const ids = kind === "org" ? orgIds : appOrgIds;
    if (!ids.includes(orgId)) ids.push(orgId);
  }
  return { orgIds, appOrgIds };
}

function resolveOrganizationId(scopeValue: string, configured?: string): string {
  const scope = parseScope(scopeValue);
  if (configured) {
    if (scope.orgIds.includes(configured) || scope.orgIds.includes("*")) return configured;
    if (scope.appOrgIds.includes(configured)) {
      throw new DbtError(`Access to organization '${configured}' has been disabled`, { code: "STATE_ORGANIZATION_DISABLED" });
    }
    throw authError(`OAuth token does not grant access to configured organization '${configured}'`);
  }
  if (scope.orgIds.length === 1 && scope.orgIds[0] !== "*") return scope.orgIds[0]!;
  if (scope.orgIds.length === 0 && scope.appOrgIds.length === 1) {
    throw new DbtError(`Access to organization '${scope.appOrgIds[0]}' has been disabled`, { code: "STATE_ORGANIZATION_DISABLED" });
  }
  if (scope.orgIds.length === 0) {
    throw authError("Cannot determine the account ID. Please make sure dbt State is enabled in your account.");
  }
  throw authError("The OAuth token grants access to multiple or wildcard organization scopes; set `dbt-cloud.state-org-id` to choose an organization");
}

function tokenExpiresAt(response: TokenResponse): number | undefined {
  if (typeof response.expires_at === "number" && Number.isFinite(response.expires_at)) return response.expires_at * 1000;
  if (typeof response.expires_in === "number" && Number.isFinite(response.expires_in) && response.expires_in > 0) {
    return Date.now() + response.expires_in * 1000;
  }
  return undefined;
}

function isFresh(token: StateToken): boolean {
  return token.expiresAt === undefined || token.expiresAt > Date.now() + TOKEN_REFRESH_WINDOW_MS;
}

function tokenFromResponse(response: TokenResponse, platformAccountId?: string): StateToken {
  if (typeof response.id_token !== "string" || !response.id_token.trim()) {
    throw authError("OAuth token response does not contain an ID token");
  }
  const scope = jwtClaims(response.id_token).scope;
  if (typeof scope !== "string") throw authError("OAuth token is missing scope");
  parseScope(scope);
  const expiresAt = tokenExpiresAt(response);
  return {
    idToken: response.id_token,
    scope,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(typeof response.refresh_token === "string" ? { refreshToken: response.refresh_token } : {}),
    ...(platformAccountId === undefined ? {} : { platformAccountId }),
  };
}

function stateStorePath(stateHome?: string): string {
  return stateHome ? path.join(stateHome, "state_auth.json") : path.join(os.homedir(), ".dbt", "state_auth.json");
}

async function readStateToken(filePath: string): Promise<StateToken | undefined> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw authError(`Could not read dbt State credentials at ${filePath}`, error);
  }
  try {
    const stored = record(JSON.parse(content)) as StoredStateToken | undefined;
    if (!stored || typeof stored.id_token !== "string" || typeof stored.scope !== "string") throw new Error("invalid token cache");
    const expiresAt = typeof stored.expires_at === "number" ? stored.expires_at * 1000 : undefined;
    return {
      idToken: stored.id_token,
      scope: stored.scope,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(typeof stored.refresh_token === "string" ? { refreshToken: stored.refresh_token } : {}),
      ...(typeof stored.platform_account_id === "string" ? { platformAccountId: stored.platform_account_id } : {}),
    };
  } catch {
    await unlink(filePath).catch(() => undefined);
    return undefined;
  }
}

async function writeStateToken(filePath: string, token: StateToken): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const stored: StoredStateToken = {
    scope: token.scope,
    token_type: "Bearer",
    id_token: token.idToken,
    ...(token.expiresAt === undefined ? {} : { expires_at: token.expiresAt / 1000 }),
    ...(token.refreshToken === undefined ? {} : { refresh_token: token.refreshToken }),
    ...(token.platformAccountId === undefined ? {} : { platform_account_id: token.platformAccountId }),
  };
  await writeFile(filePath, JSON.stringify(stored), { mode: 0o600 });
  await chmod(filePath, 0o600);
}

async function postForm(url: string, fields: Record<string, string>, basicAuth?: { clientId: string; clientSecret: string }): Promise<Record<string, unknown>> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response: Response;
    try {
      const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
      if (basicAuth) headers.authorization = `Basic ${Buffer.from(`${basicAuth.clientId}:${basicAuth.clientSecret}`).toString("base64")}`;
      response = await fetch(url, {
        method: "POST",
        headers,
        body: new URLSearchParams(fields),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      });
    } catch (error) {
      lastError = error;
      if (attempt < 2) continue;
      throw authError(`OAuth request to ${url} failed`, error);
    }
    const body = await response.text();
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    if (!response.ok) {
      if (retryable && attempt < 2) continue;
      throw authError(`OAuth request to ${url} returned HTTP ${response.status}: ${body.slice(0, 300)}`);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(body);
    } catch (error) {
      throw authError(`OAuth request to ${url} returned invalid JSON`, error);
    }
    const result = record(decoded);
    if (!result) throw authError(`OAuth request to ${url} returned an invalid response`);
    return result;
  }
  throw authError(`OAuth request to ${url} failed`, lastError);
}

function nonEmptyEnvironment(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = environment[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function platformCredentialFromEnvironment(environment: NodeJS.ProcessEnv): PlatformCredential | undefined {
  const accountHost = nonEmptyEnvironment(environment, "DBT_CLOUD_ACCOUNT_HOST");
  const token = nonEmptyEnvironment(environment, "DBT_CLOUD_TOKEN");
  const accountId = nonEmptyEnvironment(environment, "DBT_CLOUD_ACCOUNT_ID");
  if (!accountHost || !token || !accountId) return undefined;
  if (!/^\d+$/.test(accountId)) throw authError(`DBT_CLOUD_ACCOUNT_ID ${JSON.stringify(accountId)} is not a valid integer`);
  return { token, accountHost, accountId };
}

function decodePlatformAccessToken(token: string): Record<string, unknown> {
  return jwtClaims(token);
}

async function platformCredentialFromSession(config: StateServiceConfig, environment: NodeJS.ProcessEnv): Promise<PlatformCredential | undefined> {
  const filePath = path.join(os.homedir(), ".dbt", "oauth_sessions.json");
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw authError(`Could not read dbt Platform sessions at ${filePath}`, error);
  }
  let sessions: unknown[];
  try {
    const parsed = record(JSON.parse(content));
    if (!Array.isArray(parsed?.sessions)) return undefined;
    sessions = parsed.sessions;
  } catch {
    return undefined;
  }
  const clientId = nonEmptyEnvironment(environment, "DBT_OAUTH_CLIENT_ID") ?? PLATFORM_OAUTH_CLIENT_ID;
  const matching = sessions.flatMap((value) => {
    const session = record(value);
    if (!session || session.client_id !== clientId) return [];
    const accountId = stringValue(session.account_id);
    const accountHost = stringValue(session.account_host);
    const token = stringValue(session.access_token);
    if (!accountId || !accountHost || !token) return [];
    if (config.platformAccountId && accountId !== config.platformAccountId) return [];
    return [{ session, accountId, accountHost, token }];
  });
  const current = matching.find((item) => {
    const expiresAt = Number(item.session.expires_at);
    return Number.isFinite(expiresAt) && expiresAt * 1000 > Date.now();
  });
  if (current) return { token: current.token, accountHost: current.accountHost, accountId: current.accountId };

  for (const item of matching) {
    const refreshToken = stringValue(item.session.refresh_token);
    if (!refreshToken) continue;
    const tokenUrl = `https://${item.accountHost.replace(/^https?:\/\//i, "")}/oauth/token`;
    try {
      const refreshed = await postForm(tokenUrl, {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      });
      const accessToken = stringValue(refreshed.access_token);
      if (!accessToken) continue;
      const claims = decodePlatformAccessToken(accessToken);
      const refreshedAccountId = stringValue(claims.account_id ?? claims.accountId) ?? item.accountId;
      if (refreshedAccountId !== item.accountId) continue;
      const expiresIn = typeof refreshed.expires_in === "number" ? refreshed.expires_in : 3600;
      const updatedSession = {
        ...item.session,
        access_token: accessToken,
        refresh_token: stringValue(refreshed.refresh_token) ?? refreshToken,
        id_token: stringValue(refreshed.id_token) ?? item.session.id_token,
        scopes: stringValue(refreshed.scope)?.split(/\s+/).filter(Boolean) ?? item.session.scopes,
        expires_at: Math.floor(Date.now() / 1000 + expiresIn),
      };
      const refreshedSessions = sessions.map((session) => (session === item.session ? updatedSession : session));
      await writeFile(filePath, JSON.stringify({ version: 1, sessions: refreshedSessions }), { mode: 0o600 });
      await chmod(filePath, 0o600);
      return { token: accessToken, accountHost: item.accountHost, accountId: item.accountId };
    } catch {}
  }
  return undefined;
}

async function platformCredentialFromCloudYaml(config: StateServiceConfig, environment: NodeJS.ProcessEnv): Promise<PlatformCredential | undefined> {
  const filePath = path.join(os.homedir(), ".dbt", "dbt_cloud.yml");
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw authError(`Could not read dbt Cloud configuration at ${filePath}`, error);
  }
  let cloud: Record<string, unknown> | undefined;
  try {
    cloud = record(parseYaml(content));
  } catch (error) {
    throw authError(`Could not parse dbt Cloud configuration at ${filePath}`, error);
  }
  const context = record(cloud?.context) ?? {};
  const projectId = nonEmptyEnvironment(environment, "DBT_CLOUD_PROJECT_ID") ?? config.platformProjectId ?? stringValue(context["active-project"]);
  const requestedHost = nonEmptyEnvironment(environment, "DBT_CLOUD_ACCOUNT_HOST") ?? config.platformAccountHost ?? stringValue(context["active-host"]);
  const projects = Array.isArray(cloud?.projects)
    ? cloud.projects.flatMap((value) => {
        const entry = record(value);
        return entry ? [entry] : [];
      })
    : [];
  const candidates = projects.filter((entry) => stringValue(entry["project-id"]) === projectId);
  const selected =
    candidates.find((entry) => stringValue(entry["account-host"]) === requestedHost) ??
    (requestedHost === undefined && candidates.length === 1 ? candidates[0] : undefined);
  if (!selected) return undefined;
  const token = stringValue(selected["token-value"]);
  const accountId = stringValue(selected["account-id"]);
  const accountHost = stringValue(selected["account-host"]);
  if (!token || !accountId || !accountHost) return undefined;
  return { token, accountHost, accountId };
}

async function resolvePlatformCredential(config: StateServiceConfig, environment: NodeJS.ProcessEnv): Promise<PlatformCredential | undefined> {
  return (
    platformCredentialFromEnvironment(environment) ??
    (await platformCredentialFromSession(config, environment)) ??
    (await platformCredentialFromCloudYaml(config, environment))
  );
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.once("error", () => {
    dbtConsole.warn("Open this URL in your browser to finish dbt State authentication:");
    dbtConsole.warn(url);
  });
  child.unref();
}

async function browserLogin(config: StateServiceConfig): Promise<TokenResponse> {
  if (!process.stdout.isTTY) {
    throw new DbtError("dbt State authentication requires an interactive terminal, but none is available", { code: "STATE_AUTH_INTERACTIVE_REQUIRED" });
  }
  const redirectUri = `http://127.0.0.1:${LOOPBACK_PORT}/handler`;
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(LOOPBACK_PORT, "127.0.0.1", resolve);
  }).catch((error) => {
    throw authError(`Could not start dbt State login callback on port ${LOOPBACK_PORT}`, error);
  });

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const expectedState = randomBytes(16).toString("base64url");
  const authUrl = new URL(config.authUrl);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", config.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", STATE_SCOPE);
  authUrl.searchParams.set("state", expectedState);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new DbtError("dbt State authentication timed out after 300 seconds", { code: "STATE_AUTH_TIMEOUT" })),
        INTERACTIVE_TIMEOUT_MS,
      );
      server.once("request", (request, response) => {
        const target = new URL(request.url ?? "/", redirectUri);
        const oauthError = target.searchParams.get("error");
        if (oauthError) {
          const description = target.searchParams.get("error_description");
          const message = description ? `${oauthError}: ${description}` : oauthError;
          response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          response.end(`<h1>Error</h1><p>${escapeHtml(message)}</p>`);
          clearTimeout(timer);
          reject(authError(message));
          return;
        }
        const state = target.searchParams.get("state");
        const authorizationCode = target.searchParams.get("code");
        if (target.pathname !== "/handler" || state !== expectedState || !authorizationCode) {
          response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          response.end("<h1>Invalid dbt State login response</h1>");
          clearTimeout(timer);
          reject(authError("dbt State login callback did not contain a valid state and code"));
          return;
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end("<h1>Success</h1><p>You can close this window.</p>");
        clearTimeout(timer);
        resolve(authorizationCode);
      });
      openBrowser(authUrl.toString());
    });
    return (await postForm(config.tokenUrl, {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: config.clientId,
      code_verifier: verifier,
    })) as TokenResponse;
  } finally {
    server.close();
  }
}

export class StateTokenProvider {
  private cached?: StateToken;
  private inFlight: Promise<StateToken> | undefined;
  private diskLoaded = false;
  private readonly filePath: string;

  constructor(
    private readonly config: StateServiceConfig,
    private readonly environment: NodeJS.ProcessEnv = process.env,
  ) {
    this.filePath = stateStorePath(config.stateHome);
  }

  async authorization(): Promise<{ idToken: string; organizationId: string }> {
    const token = await this.token();
    return { idToken: token.idToken, organizationId: resolveOrganizationId(token.scope, this.config.orgId) };
  }

  private async token(): Promise<StateToken> {
    if (this.cached && isFresh(this.cached)) return this.cached;
    if (!this.inFlight) {
      this.inFlight = this.resolveToken();
    }
    try {
      this.cached = await this.inFlight;
      return this.cached;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async resolveToken(): Promise<StateToken> {
    if (!this.diskLoaded) {
      this.diskLoaded = true;
      const stored = await readStateToken(this.filePath);
      if (stored) {
        const accountChanged =
          this.config.platformAccountId !== undefined && stored.platformAccountId !== undefined && this.config.platformAccountId !== stored.platformAccountId;
        if (accountChanged) {
          await unlink(this.filePath).catch(() => undefined);
        } else {
          const scopeMatches =
            this.config.orgId === undefined ||
            (() => {
              try {
                const parsed = parseScope(stored.scope);
                return parsed.orgIds.includes(this.config.orgId!) || parsed.orgIds.includes("*");
              } catch {
                return false;
              }
            })();
          if (isFresh(stored) && scopeMatches) return stored;
          if (stored.refreshToken) {
            try {
              const refreshed = await this.refreshStateToken(stored.refreshToken, stored.platformAccountId);
              await writeStateToken(this.filePath, refreshed).catch((error) =>
                dbtConsole.warn(`Could not save dbt State credentials: ${error instanceof Error ? error.message : String(error)}`),
              );
              return refreshed;
            } catch {
              if (isFresh(stored)) return stored;
              await unlink(this.filePath).catch(() => undefined);
            }
          } else if (isFresh(stored)) {
            return stored;
          }
        }
      }
    }

    const interactive = Boolean(process.stdout.isTTY);
    let token: StateToken;
    let persist = false;
    if (this.config.clientSecret) {
      token = tokenFromResponse(
        (await postForm(
          this.config.tokenUrl,
          {
            grant_type: "client_credentials",
            scope: STATE_SCOPE,
          },
          { clientId: this.config.clientId, clientSecret: this.config.clientSecret },
        )) as TokenResponse,
      );
      persist = interactive;
    } else {
      const credential = await resolvePlatformCredential(this.config, this.environment);
      if (credential) {
        if (this.config.platformAccountId && credential.accountId !== this.config.platformAccountId) {
          throw new DbtError(`No dbt Platform credentials are available for configured account ${this.config.platformAccountId}`, {
            code: "STATE_PLATFORM_ACCOUNT_UNAVAILABLE",
          });
        }
        const response = await postForm(this.config.tokenUrl, {
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token_type: "dbt",
          subject_token: credential.token,
          dbt_hostname: credential.accountHost,
          client_id: this.config.clientId,
        });
        token = tokenFromResponse(response as TokenResponse, credential.accountId);
        persist = interactive;
      } else {
        if (this.config.platformAccountId) {
          throw new DbtError(`No dbt Platform credentials are available for configured account ${this.config.platformAccountId}`, {
            code: "STATE_PLATFORM_ACCOUNT_UNAVAILABLE",
          });
        }
        token = tokenFromResponse((await browserLogin(this.config)) as TokenResponse);
        persist = true;
      }
    }
    if (persist) {
      await writeStateToken(this.filePath, token).catch((error) =>
        dbtConsole.warn(`Could not save dbt State credentials: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
    return token;
  }

  private async refreshStateToken(refreshToken: string, platformAccountId?: string): Promise<StateToken> {
    const fields: Record<string, string> = {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.config.clientId,
    };
    if (this.config.clientSecret) fields.client_secret = this.config.clientSecret;
    return tokenFromResponse((await postForm(this.config.tokenUrl, fields)) as TokenResponse, platformAccountId);
  }
}
