import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsPromises from "node:fs/promises";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { DBT_CDN_ADBC_CHECKSUMS, DBT_CDN_ADBC_DRIVERS } from "../dist/adapter/adbc/driver-catalog.js";
import {
  DBT_CDN_ADBC_DRIVER_NAMES,
  installDbtCdnAdbcDriver,
  isDbtCdnAdbcDriverName,
  resolveDbtCdnAdbcDriverForAdapter,
} from "../dist/adapter/adbc/driver-installer.js";

const errorCode = (code) => (error) => error?.code === code;

function platformArtifact(name) {
  const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : undefined;
  const candidates =
    process.platform === "linux"
      ? ["manylinux_2_17-linux-gnu", "manylinux_2_28-linux-gnu"]
      : process.platform === "darwin"
        ? ["apple-darwin"]
        : process.platform === "win32"
          ? ["pc-windows-msvc"]
          : [];
  const platform = candidates.find((candidate) => DBT_CDN_ADBC_CHECKSUMS.has(`${name}|${candidate}|${arch}`));
  if (!arch || !platform) return undefined;
  const driver = DBT_CDN_ADBC_DRIVERS[name];
  const suffix = process.platform === "darwin" ? ".dylib" : process.platform === "win32" ? ".dll" : ".so";
  const prefix = process.platform === "win32" ? "" : "lib";
  return {
    platform,
    arch,
    pathFor(cacheRoot) {
      return join(cacheRoot, "com.getdbt", "adbc", `${arch}-${platform}`, `${prefix}adbc_driver_${driver.backend}-${driver.version}${suffix}`);
    },
  };
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "dbt-adbc-driver-"));
  const previousCache = process.env.XDG_CACHE_HOME;
  const previousLocalCache = process.env.LOCALAPPDATA;
  const previousFetch = globalThis.fetch;
  t.mock.method(os, "homedir", () => root);
  process.env.XDG_CACHE_HOME = root;
  process.env.LOCALAPPDATA = root;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCache;
    if (previousLocalCache === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalCache;
    await rm(root, { recursive: true, force: true });
  });
  return process.platform === "darwin" ? join(root, "Library", "Caches") : root;
}

test("lists and validates CDN drivers and resolves unconfigured adapters", async () => {
  assert.deepEqual(DBT_CDN_ADBC_DRIVER_NAMES, Object.keys(DBT_CDN_ADBC_DRIVERS));
  assert.equal(isDbtCdnAdbcDriverName("bigquery"), true);
  assert.equal(isDbtCdnAdbcDriverName("unknown"), false);
  assert.equal(await resolveDbtCdnAdbcDriverForAdapter("trino"), undefined);
  await assert.rejects(installDbtCdnAdbcDriver("unknown"), errorCode("ADBC_DRIVER_NOT_IN_CDN"));
});

test("resolves cached drivers for supported platforms and cache locations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dbt-driver-platforms-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalEnvironment = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  let arch = "x64";
  t.mock.method(os, "arch", () => arch);
  t.mock.method(os, "homedir", () => root);
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Cached drivers should not be downloaded");
  });
  try {
    for (const scenario of [
      { platform: "win32", arch: "x64", cache: "local", target: "x86_64-pc-windows-msvc", file: "adbc_driver_bigquery-0.21.0.dev+dbt0.21.25.dll" },
      {
        platform: "win32",
        arch: "x64",
        cache: "AppData/Local",
        relative: true,
        target: "x86_64-pc-windows-msvc",
        file: "adbc_driver_bigquery-0.21.0.dev+dbt0.21.25.dll",
      },
      {
        platform: "darwin",
        arch: "arm64",
        cache: "Library/Caches",
        target: "aarch64-apple-darwin",
        file: "libadbc_driver_bigquery-0.21.0.dev+dbt0.21.25.dylib",
      },
      {
        platform: "linux",
        arch: "x64",
        cache: "xdg",
        target: "x86_64-manylinux_2_28-linux-gnu",
        file: "libadbc_driver_dbt-0.4.0+dbt0.1.13.g2679dc0.so",
        driver: "dbt",
      },
      {
        platform: "linux",
        arch: "arm64",
        cache: ".cache",
        relative: true,
        target: "aarch64-manylinux_2_17-linux-gnu",
        file: "libadbc_driver_bigquery-0.21.0.dev+dbt0.21.25.so",
      },
    ]) {
      Object.defineProperty(process, "platform", { ...platform, value: scenario.platform });
      arch = scenario.arch;
      process.env.LOCALAPPDATA = scenario.relative ? "relative" : join(root, "local");
      process.env.XDG_CACHE_HOME = scenario.relative ? "relative" : join(root, "xdg");
      const destination = join(root, scenario.cache, "com.getdbt", "adbc", scenario.target, scenario.file);
      await mkdir(join(destination, ".."), { recursive: true });
      await writeFile(destination, "cached driver");
      assert.equal(await installDbtCdnAdbcDriver(scenario.driver ?? "bigquery"), destination);
    }
    for (const [osPlatform, osArch] of [
      ["linux", "s390x"],
      ["freebsd", "x64"],
      ["win32", "arm64"],
    ]) {
      Object.defineProperty(process, "platform", { ...platform, value: osPlatform });
      arch = osArch;
      await assert.rejects(installDbtCdnAdbcDriver("bigquery"), errorCode("ADBC_DRIVER_PLATFORM_UNSUPPORTED"));
      assert.equal(await resolveDbtCdnAdbcDriverForAdapter("bigquery"), undefined);
    }
  } finally {
    Object.defineProperty(process, "platform", platform);
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("uses cached driver files for installation and adapter resolution", { skip: !platformArtifact("bigquery") || !platformArtifact("dbt") }, async (t) => {
  const cacheRoot = await setup(t);
  const bigqueryPath = platformArtifact("bigquery").pathFor(cacheRoot);
  await mkdir(join(bigqueryPath, ".."), { recursive: true });
  await writeFile(bigqueryPath, "cached driver");
  globalThis.fetch = async () => {
    throw new Error("cached driver must not trigger a download");
  };
  assert.equal(await installDbtCdnAdbcDriver("bigquery"), bigqueryPath);
  assert.deepEqual(await resolveDbtCdnAdbcDriverForAdapter("bigquery"), { driver: bigqueryPath });

  const dbtPath = platformArtifact("dbt").pathFor(cacheRoot);
  await mkdir(join(dbtPath, ".."), { recursive: true });
  await writeFile(dbtPath, "cached driver");
  assert.deepEqual(await resolveDbtCdnAdbcDriverForAdapter("lakecompute"), { driver: dbtPath, entrypoint: "AdbcDriverDbtInit" });
});

test("reports rejected and empty CDN responses", { skip: !platformArtifact("bigquery") }, async (t) => {
  await setup(t);
  globalThis.fetch = async (url) => {
    assert.match(String(url), /public\.cdn\.getdbt\.com\/fs\/adbc\/bigquery\//);
    return new Response("missing", { status: 404 });
  };
  await assert.rejects(installDbtCdnAdbcDriver("bigquery"), errorCode("ADBC_DRIVER_DOWNLOAD_FAILED"));

  globalThis.fetch = async () => new Response(null, { status: 200 });
  await assert.rejects(installDbtCdnAdbcDriver("bigquery"), errorCode("ADBC_DRIVER_DOWNLOAD_FAILED"));
});

test("cleans up checksum failures and wraps decompression and network errors", { skip: !platformArtifact("bigquery") }, async (t) => {
  const cacheRoot = await setup(t);
  globalThis.fetch = async () => new Response(zstdCompressSync(Buffer.from("small fake driver")), { status: 200 });
  await assert.rejects(installDbtCdnAdbcDriver("bigquery"), errorCode("ADBC_DRIVER_CHECKSUM_MISMATCH"));
  const bigqueryDirectory = join(platformArtifact("bigquery").pathFor(cacheRoot), "..");
  assert.deepEqual(await readdir(bigqueryDirectory), []);

  globalThis.fetch = async () => new Response(Buffer.from("not zstd"), { status: 200 });
  await assert.rejects(installDbtCdnAdbcDriver("bigquery"), errorCode("ADBC_DRIVER_INSTALL_FAILED"));
  globalThis.fetch = async () => {
    throw new Error("network offline");
  };
  await assert.rejects(installDbtCdnAdbcDriver("bigquery"), (error) => error?.code === "ADBC_DRIVER_INSTALL_FAILED" && /network offline/.test(error.message));
});

test("preserves the installation error when temporary-file cleanup fails", { skip: !platformArtifact("bigquery") }, async (t) => {
  await setup(t);
  globalThis.fetch = async () => new Response(zstdCompressSync(Buffer.from("invalid driver")), { status: 200 });
  const remove = t.mock.method(fsPromises, "rm", async (filePath) => {
    assert.match(String(filePath), /\.download$/);
    throw new Error("cleanup failed");
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(installDbtCdnAdbcDriver("bigquery"), errorCode("ADBC_DRIVER_CHECKSUM_MISMATCH"));
    assert.equal(remove.mock.callCount(), 1);
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
  }
});

test("installs verified driver archives and handles competing installs", { skip: !platformArtifact("bigquery") }, async (t) => {
  const cacheRoot = await setup(t);
  const artifact = platformArtifact("bigquery");
  const checksumKey = `bigquery|${artifact.platform}|${artifact.arch}`;
  const original = DBT_CDN_ADBC_CHECKSUMS.get(checksumKey);
  const driver = Buffer.from("fixture driver library");
  const archive = zstdCompressSync(driver);
  const checksum = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const destination = artifact.pathFor(cacheRoot);
  let downloads = 0;
  globalThis.fetch = async () => {
    downloads++;
    return new Response(archive);
  };
  try {
    DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, { compressed: checksum(archive), decompressed: checksum(driver) });
    assert.equal(await installDbtCdnAdbcDriver("bigquery"), destination);
    assert.deepEqual(await readFile(destination), driver);
    assert.equal(await installDbtCdnAdbcDriver("bigquery"), destination);
    assert.equal(downloads, 1);

    await rm(destination);
    DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, { compressed: checksum(archive), decompressed: "0".repeat(64) });
    await assert.rejects(installDbtCdnAdbcDriver("bigquery"), errorCode("ADBC_DRIVER_CHECKSUM_MISMATCH"));
    assert.deepEqual(await readdir(join(destination, "..")), []);

    DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, { compressed: checksum(archive), decompressed: checksum(driver) });
    const rename = t.mock.method(fsPromises, "rename", async (_source, target) => {
      assert.equal(target, destination);
      await writeFile(target, driver);
      throw Object.assign(new Error("another install won the race"), { code: "EEXIST" });
    });
    syncBuiltinESMExports();
    try {
      assert.equal(await installDbtCdnAdbcDriver("bigquery"), destination);
      assert.deepEqual(await readFile(destination), driver);
      assert.deepEqual(await readdir(join(destination, "..")), [basename(destination)]);
    } finally {
      rename.mock.restore();
      syncBuiltinESMExports();
    }
  } finally {
    DBT_CDN_ADBC_CHECKSUMS.set(checksumKey, original);
  }
});
