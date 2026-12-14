import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { DbtError } from "../../core/errors.js";
import { DBT_CDN_ADBC_ADAPTER_DRIVERS, DBT_CDN_ADBC_CHECKSUMS, DBT_CDN_ADBC_DRIVERS, type DbtCdnAdbcDriverName } from "./driver-catalog.js";

const DBT_CDN = "https://public.cdn.getdbt.com";
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_COMPRESSED_DRIVER_BYTES = 512 * 1024 * 1024;
const MAX_DRIVER_BYTES = 2 * 1024 * 1024 * 1024;

interface DriverPlatform {
  name: string;
  arch: string;
  suffix: ".so" | ".dylib" | ".dll";
}

interface DriverArtifact {
  driverName: DbtCdnAdbcDriverName;
  platform: string;
  arch: string;
  suffix: DriverPlatform["suffix"];
  libraryPrefix: string;
  version: string;
  entrypoint?: string;
  compressedSha256: string;
  decompressedSha256: string;
}

export const DBT_CDN_ADBC_DRIVER_NAMES = Object.keys(DBT_CDN_ADBC_DRIVERS) as DbtCdnAdbcDriverName[];

export function isDbtCdnAdbcDriverName(name: string): name is DbtCdnAdbcDriverName {
  return Object.prototype.hasOwnProperty.call(DBT_CDN_ADBC_DRIVERS, name);
}

function driverPlatforms(): DriverPlatform[] {
  const arch = os.arch() === "x64" ? "x86_64" : os.arch() === "arm64" ? "aarch64" : undefined;
  if (!arch) return [];

  if (process.platform === "darwin") return [{ name: "apple-darwin", arch, suffix: ".dylib" }];
  if (process.platform === "win32") return [{ name: "pc-windows-msvc", arch, suffix: ".dll" }];
  if (process.platform === "linux") {
    return [
      { name: "manylinux_2_17-linux-gnu", arch, suffix: ".so" },
      { name: "manylinux_2_28-linux-gnu", arch, suffix: ".so" }
    ];
  }
  return [];
}

function driverArtifact(driverName: DbtCdnAdbcDriverName): DriverArtifact | undefined {
  const driver = DBT_CDN_ADBC_DRIVERS[driverName];
  for (const platform of driverPlatforms()) {
    const checksums = DBT_CDN_ADBC_CHECKSUMS.get(`${driver.backend}|${platform.name}|${platform.arch}`);
    if (!checksums) continue;
    const entrypoint = "entrypoint" in driver ? driver.entrypoint : undefined;
    return {
      driverName,
      platform: platform.name,
      arch: platform.arch,
      suffix: platform.suffix,
      libraryPrefix: platform.name === "pc-windows-msvc" ? "" : "lib",
      version: driver.version,
      ...(entrypoint ? { entrypoint } : {}),
      compressedSha256: checksums.compressed,
      decompressedSha256: checksums.decompressed
    };
  }
  return undefined;
}

function cacheRoot(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    return localAppData && path.isAbsolute(localAppData) ? localAppData : path.join(os.homedir(), "AppData", "Local");
  }
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches");
  const xdgCacheHome = process.env.XDG_CACHE_HOME;
  return xdgCacheHome && path.isAbsolute(xdgCacheHome) ? xdgCacheHome : path.join(os.homedir(), ".cache");
}

function artifactPath(artifact: DriverArtifact): string {
  const target = `${artifact.arch}-${artifact.platform}`;
  const filename = `${artifact.libraryPrefix}adbc_driver_${DBT_CDN_ADBC_DRIVERS[artifact.driverName].backend}-${artifact.version}${artifact.suffix}`;
  return path.join(cacheRoot(), "com.getdbt", "adbc", target, filename);
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function hashTransform(hash: ReturnType<typeof createHash>, maximumBytes: number, label: string): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.byteLength;
      if (size > maximumBytes) {
        callback(new DbtError(`The ${label} exceeded the ${maximumBytes} byte download limit`, { code: "ADBC_DRIVER_DOWNLOAD_TOO_LARGE" }));
        return;
      }
      hash.update(buffer);
      callback(null, buffer);
    }
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function downloadDriver(artifact: DriverArtifact, destination: string): Promise<string> {
  const driver = DBT_CDN_ADBC_DRIVERS[artifact.driverName];
  const url = `${DBT_CDN}/fs/adbc/${driver.backend}/adbc_driver_${driver.backend}-${encodeURIComponent(artifact.version)}-${artifact.arch}-${artifact.platform}${artifact.suffix}.zst`;
  const temporaryPath = `${destination}.${randomUUID()}.download`;
  await mkdir(path.dirname(destination), { recursive: true });

  let installed = false;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) {
      throw new DbtError(`The ${artifact.driverName} ADBC driver download returned HTTP ${response.status}`, { code: "ADBC_DRIVER_DOWNLOAD_FAILED" });
    }
    if (!response.body) {
      throw new DbtError(`The ${artifact.driverName} ADBC driver download returned an empty response`, { code: "ADBC_DRIVER_DOWNLOAD_FAILED" });
    }

    const compressedHash = createHash("sha256");
    const decompressedHash = createHash("sha256");
    await pipeline(
      Readable.from(response.body as AsyncIterable<Uint8Array>),
      hashTransform(compressedHash, MAX_COMPRESSED_DRIVER_BYTES, "compressed driver"),
      createZstdDecompress(),
      hashTransform(decompressedHash, MAX_DRIVER_BYTES, "decompressed driver"),
      createWriteStream(temporaryPath, { flags: "wx", mode: 0o644 })
    );

    const actualCompressedSha256 = compressedHash.digest("hex");
    if (actualCompressedSha256 !== artifact.compressedSha256) {
      throw new DbtError(`The ${artifact.driverName} ADBC driver archive failed its SHA-256 check`, { code: "ADBC_DRIVER_CHECKSUM_MISMATCH" });
    }
    const actualDecompressedSha256 = decompressedHash.digest("hex");
    if (actualDecompressedSha256 !== artifact.decompressedSha256) {
      throw new DbtError(`The ${artifact.driverName} ADBC driver failed its SHA-256 check after decompression`, { code: "ADBC_DRIVER_CHECKSUM_MISMATCH" });
    }

    try {
      await rename(temporaryPath, destination);
      installed = true;
    } catch (error) {
      if (!await isFile(destination)) throw error;
    }
    return destination;
  } catch (error) {
    if (error instanceof DbtError) throw error;
    throw new DbtError(`Could not install the ${artifact.driverName} ADBC driver: ${errorText(error)}`, { code: "ADBC_DRIVER_INSTALL_FAILED", cause: error });
  } finally {
    if (!installed) await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export async function installDbtCdnAdbcDriver(name: string): Promise<string> {
  if (!isDbtCdnAdbcDriverName(name)) {
    throw new DbtError(`The ${JSON.stringify(name)} driver is not distributed through the dbt ADBC CDN`, { code: "ADBC_DRIVER_NOT_IN_CDN" });
  }
  const artifact = driverArtifact(name);
  if (!artifact) {
    throw new DbtError(`The ${name} ADBC driver is not available for ${process.platform} ${os.arch()}`, { code: "ADBC_DRIVER_PLATFORM_UNSUPPORTED" });
  }
  const destination = artifactPath(artifact);
  if (await isFile(destination)) return destination;
  return downloadDriver(artifact, destination);
}

export async function resolveDbtCdnAdbcDriverForAdapter(adapterType: string): Promise<{ driver: string; entrypoint?: string } | undefined> {
  const name = DBT_CDN_ADBC_ADAPTER_DRIVERS[adapterType];
  if (!name) return undefined;
  const artifact = driverArtifact(name);
  if (!artifact) return undefined;
  const driver = await installDbtCdnAdbcDriver(name);
  return { driver, ...(artifact.entrypoint ? { entrypoint: artifact.entrypoint } : {}) };
}
