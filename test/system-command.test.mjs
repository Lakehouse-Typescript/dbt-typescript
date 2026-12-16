import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ADBC_DRIVER_NAMES } from "../dist/adapter/registry.js";
import { DBT_CDN_ADBC_CHECKSUMS, DBT_CDN_ADBC_DRIVERS } from "../dist/adapter/adbc/driver-catalog.js";
import { runSystemCommand } from "../dist/cli/system.js";

test("validates system command arguments", async () => {
  for (const args of [[], ["unknown"], ["install-drivers", "extra"]]) {
    await assert.rejects(runSystemCommand(args), { code: "CLI_USAGE" });
  }
});

test("uses the community installer when the platform has no packaged drivers", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-system-platform-"));
  const previousPath = process.env.PATH;
  const logs = [];
  t.mock.method(os, "arch", () => "unsupported");
  t.mock.method(console, "log", (message) => logs.push(message));
  try {
    await writeFile(path.join(root, "dbc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = root;
    assert.equal(await runSystemCommand(["install-drivers"]), 0);
    assert.ok(logs.includes(`Ready ${ADBC_DRIVER_NAMES.length} ADBC drivers`));
    assert.equal(new Set(logs.filter((line) => line.startsWith("Installing "))).size, ADBC_DRIVER_NAMES.length);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("installs cached drivers and handles the community installer", {
  skip: process.platform !== "linux" || !["x64", "arm64"].includes(process.arch),
}, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-system-"));
  const saved = {
    PATH: process.env.PATH,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    DBT_ENV_SECRET_TEST: process.env.DBT_ENV_SECRET_TEST,
  };
  const logs = [];
  const stdout = [];
  const stderr = [];
  t.mock.method(console, "log", (message) => logs.push(message));
  t.mock.method(process.stdout, "write", (message) => {
    stdout.push(String(message));
    return true;
  });
  t.mock.method(process.stderr, "write", (message) => {
    stderr.push(String(message));
    return true;
  });
  try {
    process.env.XDG_CACHE_HOME = root;
    process.env.HOME = root;
    process.env.DBT_ENV_SECRET_TEST = "sample-secret";
    process.env.PATH = root;
    const arch = process.arch === "x64" ? "x86_64" : "aarch64";
    for (const name of Object.keys(DBT_CDN_ADBC_DRIVERS)) {
      const driver = DBT_CDN_ADBC_DRIVERS[name];
      const platform = ["manylinux_2_17-linux-gnu", "manylinux_2_28-linux-gnu"].find((candidate) =>
        DBT_CDN_ADBC_CHECKSUMS.has(`${driver.backend}|${candidate}|${arch}`),
      );
      if (!platform) continue;
      const directory = path.join(root, "com.getdbt", "adbc", `${arch}-${platform}`);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `libadbc_driver_${driver.backend}-${driver.version}.so`), "cached");
    }
    const previousFetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", () => {
      throw new Error("unexpected download");
    });
    assert.equal(await runSystemCommand(["install-drivers"]), 0);
    assert.ok(logs.some((line) => /Community ADBC drivers are available/.test(line)));
    assert.ok(logs.some((line) => /Cached .* at ~\/com\.getdbt\/adbc\//.test(line)));
    assert.equal(globalThis.fetch === previousFetch, false);

    await writeFile(path.join(root, "dbc"), '#!/bin/sh\necho "installed $DBT_ENV_SECRET_TEST"\necho "warning $DBT_ENV_SECRET_TEST" >&2\n', { mode: 0o755 });
    logs.length = 0;
    assert.equal(await runSystemCommand(["install-drivers"]), 0);
    assert.ok(logs.some((line) => line === `Ready ${ADBC_DRIVER_NAMES.length} ADBC drivers`));
    assert.ok(stdout.some((line) => line.includes("installed *****")));
    assert.ok(stderr.some((line) => line.includes("warning *****")));
    assert.ok([...stdout, ...stderr].every((line) => !line.includes("sample-secret")));

    process.env.HOME = path.join(root, "elsewhere");
    logs.length = 0;
    assert.equal(await runSystemCommand(["install-drivers"]), 0);
    assert.ok(logs.some((line) => line.startsWith("Cached ") && line.includes(path.join(root, "com.getdbt")) && !line.includes("~/")));

    delete process.env.HOME;
    process.env.USERPROFILE = root;
    logs.length = 0;
    assert.equal(await runSystemCommand(["install-drivers"]), 0);
    assert.ok(logs.some((line) => line.startsWith("Cached ") && line.includes(" at ~/com.getdbt/")));

    delete process.env.USERPROFILE;
    logs.length = 0;
    assert.equal(await runSystemCommand(["install-drivers"]), 0);
    assert.ok(logs.some((line) => line.startsWith("Cached ") && line.includes(path.join(root, "com.getdbt"))));

    process.env.HOME = root;
    if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.USERPROFILE;

    await writeFile(path.join(root, "dbc"), "#!/bin/sh\necho failed >&2\nexit 1\n");
    await assert.rejects(runSystemCommand(["install-drivers"]), { code: "ADBC_DRIVER_INSTALL_FAILED" });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
