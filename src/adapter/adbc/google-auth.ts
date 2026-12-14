import { createHash, createSign, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DbtError } from "../../core/errors.js";
import type { DbtProfile } from "../../core/types.js";

type Mapping = Record<string, unknown>;
interface AccessToken {
  accessToken: string;
  expiresIn: number;
}
interface CachedAccessToken {
  accessToken: string;
  expiresAt: number;
}

const TOKEN_EXPIRY_SKEW_MS = 30_000;
const TOKEN_CACHE_LOCK_STALE_MS = 120_000;

function mapping(value: unknown): Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Mapping) : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function base64Url(value: string): string {
  return Buffer.from(value).toString("base64url");
}

async function parseCredentialFile(filePath: string): Promise<Mapping> {
  try {
    return mapping(JSON.parse(await readFile(filePath, "utf8")));
  } catch (error) {
    throw new DbtError(`Could not read Google credentials from ${filePath}`, { code: "GOOGLE_AUTH_FAILED", cause: error });
  }
}

async function serviceAccountToken(credentials: Mapping): Promise<AccessToken | undefined> {
  const clientEmail = stringValue(credentials.client_email);
  const privateKey = stringValue(credentials.private_key);
  if (!clientEmail || !privateKey) return undefined;
  const tokenUri = stringValue(credentials.token_uri) ?? "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(
    JSON.stringify({
      iss: clientEmail,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(privateKey).toString("base64url");
  const response = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });
  const body = await response.text();
  let result: Mapping = {};
  try {
    result = mapping(JSON.parse(body));
  } catch {
    result = {};
  }
  const accessToken = stringValue(result.access_token);
  if (!response.ok || !accessToken)
    throw new DbtError(`Google service-account token request failed with HTTP ${response.status}: ${body.slice(0, 1000)}`, { code: "GOOGLE_AUTH_FAILED" });
  return { accessToken, expiresIn: typeof result.expires_in === "number" ? result.expires_in : 3600 };
}

async function authorizedUserToken(credentials: Mapping): Promise<AccessToken | undefined> {
  const refreshToken = stringValue(credentials.refresh_token);
  const clientId = stringValue(credentials.client_id);
  const clientSecret = stringValue(credentials.client_secret);
  if (!refreshToken || !clientId || !clientSecret) return undefined;
  const tokenUri = stringValue(credentials.token_uri) ?? "https://oauth2.googleapis.com/token";
  const response = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret }),
  });
  const body = await response.text();
  let result: Mapping = {};
  try {
    result = mapping(JSON.parse(body));
  } catch {
    result = {};
  }
  const accessToken = stringValue(result.access_token);
  if (!response.ok || !accessToken)
    throw new DbtError(`Google OAuth token refresh failed with HTTP ${response.status}: ${body.slice(0, 1000)}`, { code: "GOOGLE_AUTH_FAILED" });
  return { accessToken, expiresIn: typeof result.expires_in === "number" ? result.expires_in : 3600 };
}

async function profileCredentials(profile: DbtProfile): Promise<Mapping[]> {
  const target = profile.target;
  const credentials: Mapping[] = [];
  if (stringValue(target.refresh_token) && stringValue(target.client_id) && stringValue(target.client_secret)) credentials.push(target);
  const inline = target.keyfile_json ?? target.credentials_json;
  if (typeof inline === "string") {
    try {
      credentials.push(mapping(JSON.parse(inline)));
    } catch {
      if (target.keyfile_json !== undefined || target.credentials_json !== undefined) {
        credentials.push(await parseCredentialFile(inline));
      }
    }
  } else if (inline !== undefined) credentials.push(mapping(inline));

  const configuredKeyfile = stringValue(target.keyfile ?? target.keyfile_path);
  const applicationCredentials = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (configuredKeyfile) {
    const expandedKeyfile = configuredKeyfile.startsWith("~/") ? path.join(os.homedir(), configuredKeyfile.slice(2)) : configuredKeyfile;
    credentials.push(await parseCredentialFile(path.resolve(expandedKeyfile)));
  } else if (applicationCredentials) credentials.push(await parseCredentialFile(applicationCredentials));

  const cloudSdkConfig = process.env.CLOUDSDK_CONFIG;
  const adcFile = path.join(cloudSdkConfig ?? path.join(os.homedir(), ".config", "gcloud"), "application_default_credentials.json");
  if (!configuredKeyfile && !applicationCredentials) {
    try {
      credentials.push(mapping(JSON.parse(await readFile(adcFile, "utf8"))));
    } catch {
      // Use the metadata service when no local application-default credentials exist.
    }
  }
  return credentials;
}

const accessTokenCache = new Map<string, CachedAccessToken>();
const pendingAccessTokens = new Map<string, Promise<AccessToken | undefined>>();
const profileAccessTokenCache = new WeakMap<DbtProfile, { accessToken: string; expiresAt: number }>();

function credentialCacheKey(credentials: Mapping): string | undefined {
  const tokenUri = stringValue(credentials.token_uri) ?? "https://oauth2.googleapis.com/token";
  const clientEmail = stringValue(credentials.client_email);
  const privateKey = stringValue(credentials.private_key);
  const refreshToken = stringValue(credentials.refresh_token);
  const clientId = stringValue(credentials.client_id);
  const clientSecret = stringValue(credentials.client_secret);
  const identity =
    clientEmail && privateKey
      ? { type: "service-account", clientEmail, privateKey, tokenUri }
      : refreshToken && clientId && clientSecret
        ? { type: "authorized-user", refreshToken, clientId, clientSecret, tokenUri }
        : undefined;
  return identity ? createHash("sha256").update(JSON.stringify(identity)).digest("hex") : undefined;
}

function tokenCachePaths(cacheKey: string): { directory: string; token: string; lock: string } {
  const configuredDirectory = process.env.DBT_ENGINE_GOOGLE_AUTH_CACHE_DIR?.trim();
  const directory = path.resolve(configuredDirectory || path.join(os.homedir(), ".dbt", "cache", "dbt-typescript", "google-auth"));
  const token = path.join(directory, `${cacheKey}.json`);
  return { directory, token, lock: `${token}.lock` };
}

async function ensurePrivateCacheDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const details = await lstat(directory);
  if (!details.isDirectory() || details.isSymbolicLink()) throw new Error("Google token cache path must be a directory");
  if (process.platform !== "win32" && (details.mode & 0o077) !== 0) await chmod(directory, 0o700);
}

async function readCachedAccessToken(filePath: string): Promise<CachedAccessToken | undefined> {
  try {
    const details = await lstat(filePath);
    if (!details.isFile()) return undefined;
    if (process.platform !== "win32" && (details.mode & 0o077) !== 0) await chmod(filePath, 0o600);
    const record = mapping(JSON.parse(await readFile(filePath, "utf8")));
    const accessToken = stringValue(record.accessToken);
    const expiresAt = typeof record.expiresAt === "number" ? record.expiresAt : undefined;
    if (!accessToken || expiresAt === undefined || expiresAt <= Date.now() + TOKEN_EXPIRY_SKEW_MS) return undefined;
    return { accessToken, expiresAt };
  } catch {
    return undefined;
  }
}

async function writeCachedAccessToken(filePath: string, token: CachedAccessToken): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  let handleOpen = true;
  try {
    await handle.writeFile(JSON.stringify(token), "utf8");
    await handle.sync();
    await handle.close();
    handleOpen = false;
    if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, filePath);
  } finally {
    if (handleOpen) await handle.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
  }
}

async function staleTokenCacheLock(lockPath: string): Promise<boolean> {
  let modifiedAt: number;
  try {
    modifiedAt = (await lstat(lockPath)).mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (Date.now() - modifiedAt <= TOKEN_CACHE_LOCK_STALE_MS) return false;

  let owner: Mapping;
  try {
    owner = mapping(JSON.parse(await readFile(lockPath, "utf8")));
  } catch {
    return true;
  }
  const pid = typeof owner.pid === "number" ? owner.pid : undefined;
  if (owner.hostname === os.hostname() && pid !== undefined && Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  return true;
}

async function acquireTokenCacheLock(lockPath: string): Promise<() => Promise<void>> {
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, hostname: os.hostname(), createdAt: Date.now() }), "utf8");
        await handle.sync();
      } catch (error) {
        await handle.close();
        await unlink(lockPath).catch(() => undefined);
        throw error;
      }
      return async () => {
        await handle.close();
        await unlink(lockPath).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await staleTokenCacheLock(lockPath)) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }
}

function rememberAccessToken(cacheKey: string, token: AccessToken | undefined): AccessToken | undefined {
  if (!token) return undefined;
  accessTokenCache.set(cacheKey, { accessToken: token.accessToken, expiresAt: Date.now() + token.expiresIn * 1000 });
  return token;
}

function accessTokenFromCache(token: CachedAccessToken): AccessToken {
  return { accessToken: token.accessToken, expiresIn: Math.max(0, Math.floor((token.expiresAt - Date.now()) / 1000)) };
}

async function diskCachedAccessToken(cacheKey: string, loadToken: () => Promise<AccessToken | undefined>): Promise<AccessToken | undefined> {
  const paths = tokenCachePaths(cacheKey);
  try {
    await ensurePrivateCacheDirectory(paths.directory);
  } catch {
    return rememberAccessToken(cacheKey, await loadToken());
  }

  const cachedBeforeLock = await readCachedAccessToken(paths.token);
  if (cachedBeforeLock) {
    accessTokenCache.set(cacheKey, cachedBeforeLock);
    return accessTokenFromCache(cachedBeforeLock);
  }

  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireTokenCacheLock(paths.lock);
  } catch {
    return rememberAccessToken(cacheKey, await loadToken());
  }
  try {
    const cachedAfterLock = await readCachedAccessToken(paths.token);
    if (cachedAfterLock) {
      accessTokenCache.set(cacheKey, cachedAfterLock);
      return accessTokenFromCache(cachedAfterLock);
    }
    const token = await loadToken();
    if (!token) return undefined;
    const cached = { accessToken: token.accessToken, expiresAt: Date.now() + token.expiresIn * 1000 };
    accessTokenCache.set(cacheKey, cached);
    await writeCachedAccessToken(paths.token, cached).catch(() => undefined);
    return token;
  } finally {
    await release();
  }
}

async function cachedAccessToken(cacheKey: string, loadToken: () => Promise<AccessToken | undefined>, persist = true): Promise<AccessToken | undefined> {
  const cached = accessTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + TOKEN_EXPIRY_SKEW_MS) return accessTokenFromCache(cached);
  const pending = pendingAccessTokens.get(cacheKey);
  if (pending) return pending;

  const request = persist ? diskCachedAccessToken(cacheKey, loadToken) : loadToken().then((token) => rememberAccessToken(cacheKey, token));
  pendingAccessTokens.set(cacheKey, request);
  try {
    return await request;
  } finally {
    if (pendingAccessTokens.get(cacheKey) === request) pendingAccessTokens.delete(cacheKey);
  }
}

function cacheProfileToken(profile: DbtProfile, accessToken: string, expiresIn: number): string {
  profileAccessTokenCache.set(profile, { accessToken, expiresAt: Date.now() + expiresIn * 1000 });
  return accessToken;
}

export async function googleCloudAccessToken(profile: DbtProfile): Promise<string> {
  const target = profile.target;
  const directToken = stringValue(target.access_token ?? target.token) ?? process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
  if (directToken) return directToken;
  const profileCached = profileAccessTokenCache.get(profile);
  if (profileCached && profileCached.expiresAt > Date.now() + TOKEN_EXPIRY_SKEW_MS) return profileCached.accessToken;

  const credentials = await profileCredentials(profile);
  for (const candidate of credentials) {
    const cacheKey = credentialCacheKey(candidate);
    const loadToken = async (): Promise<AccessToken | undefined> => (await serviceAccountToken(candidate)) ?? (await authorizedUserToken(candidate));
    const token = cacheKey ? await cachedAccessToken(cacheKey, loadToken) : await loadToken();
    if (token) {
      return cacheProfileToken(profile, token.accessToken, token.expiresIn);
    }
  }

  const metadataToken = await cachedAccessToken(
    `google-metadata:${os.hostname()}`,
    async () => {
      try {
        const response = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", {
          headers: { "Metadata-Flavor": "Google" },
          signal: AbortSignal.timeout(1500),
        });
        const body = await response.text();
        let result: Mapping = {};
        try {
          result = mapping(JSON.parse(body));
        } catch {
          result = {};
        }
        const token = stringValue(result.access_token);
        return response.ok && token ? { accessToken: token, expiresIn: typeof result.expires_in === "number" ? result.expires_in : 300 } : undefined;
      } catch {
        return undefined;
      }
    },
    false,
  );
  if (metadataToken) return cacheProfileToken(profile, metadataToken.accessToken, metadataToken.expiresIn);
  throw new DbtError(
    "BigQuery operations require a Google access token, service-account credentials, OAuth refresh credentials, or Google Cloud metadata credentials",
    { code: "GOOGLE_AUTH_FAILED" },
  );
}

export async function googleCloudNotebookIdentity(profile: DbtProfile): Promise<{ serviceAccount?: string; executionUser?: string }> {
  const target = profile.target;
  const configuredIdentity = stringValue(target.impersonate_service_account ?? target.service_account_email ?? target.serviceAccountEmail);
  if (configuredIdentity) return { serviceAccount: configuredIdentity };

  const directToken = stringValue(target.access_token ?? target.token) ?? process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
  const credentials = directToken ? [] : await profileCredentials(profile);
  for (const candidate of credentials) {
    const impersonationUrl = stringValue(candidate.service_account_impersonation_url);
    const impersonatedEmail = impersonationUrl?.match(/serviceAccounts\/([^/:]+):generateAccessToken/)?.[1];
    if (impersonatedEmail) return { serviceAccount: decodeURIComponent(impersonatedEmail) };

    const clientEmail = stringValue(candidate.client_email);
    if (clientEmail && (candidate.type === "service_account" || stringValue(candidate.private_key))) {
      return { serviceAccount: clientEmail };
    }
    if (stringValue(candidate.refresh_token) && stringValue(candidate.client_id) && stringValue(candidate.client_secret)) break;
  }

  if (!directToken && credentials.length === 0) {
    try {
      const response = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email", {
        headers: { "Metadata-Flavor": "Google" },
        signal: AbortSignal.timeout(1500),
      });
      const email = response.ok ? (await response.text()).trim() : "";
      if (email.includes("@")) return { serviceAccount: email };
    } catch {
      // The metadata service is only available to workloads running on Google Cloud.
    }
  }

  const token = await googleCloudAccessToken(profile);
  const response = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { authorization: `Bearer ${token}` },
  });
  const responseText = await response.text();
  let result: Mapping = {};
  try {
    result = mapping(JSON.parse(responseText));
  } catch {
    result = {};
  }
  const email = stringValue(result.email);
  if (!response.ok || !email) {
    throw new DbtError(`Could not determine the Google identity for a BigQuery DataFrames notebook: HTTP ${response.status}: ${responseText.slice(0, 1000)}`, {
      code: "GOOGLE_AUTH_FAILED",
    });
  }
  return { executionUser: email };
}
