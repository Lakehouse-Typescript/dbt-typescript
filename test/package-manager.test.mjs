import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { FeatureFlagSnapshot, withFeatureFlagSnapshot } from "../dist/config/feature-flags.js";
import { installedPackageDirectory, installProjectPackages, packageProvenanceForProjects, PACKAGE_SOURCE_KEYS } from "../dist/project/package-manager.js";

const execFile = promisify(execFileCallback);

async function withDirectory(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-packages-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function project(root, name = "root_project") {
  return {
    root,
    configPath: path.join(root, "dbt_project.yml"),
    config: { name, version: "1.0.0", packagesInstallPath: "dbt_packages", usedEnvVars: [] },
  };
}

async function writeProject(root, name, extraFiles = {}) {
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "dbt_project.yml"), `name: ${name}\nversion: 1.0.0\n`);
  for (const [relativePath, contents] of Object.entries(extraFiles)) {
    const filePath = path.join(root, relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }
}

async function makeTarball(root, folderName, projectName, extraFiles = {}) {
  const sourceRoot = path.join(root, folderName);
  await writeProject(sourceRoot, projectName, extraFiles);
  const archivePath = path.join(root, `${folderName}.tgz`);
  await execFile("tar", ["-czf", archivePath, folderName], { cwd: root });
  const bytes = await readFile(archivePath);
  return { archivePath, bytes, sha1: createHash("sha1").update(bytes).digest("hex") };
}

test("resolves cyclic local dependencies once", async () => {
  await withDirectory(async (root) => {
    await writeProject(root, "root_project", { "packages.yml": "packages:\n  - local: ./a\n  - local: ./b\n" });
    await writeProject(path.join(root, "a"), "package_a", { "packages.yml": "packages:\n  - local: ../b\n" });
    await writeProject(path.join(root, "b"), "package_b", { "packages.yml": "packages:\n  - local: ../a\n" });
    const installed = await installProjectPackages(project(root));
    assert.equal(installed.count, 2);
    const lock = parse(await readFile(installed.lockPath, "utf8"));
    assert.deepEqual(lock.packages.map((entry) => entry.name).sort(), ["package_a", "package_b"]);
    for (const name of ["package_a", "package_b"]) {
      assert.match(await readFile(path.join(root, "dbt_packages", name, "dbt_project.yml"), "utf8"), new RegExp(`name: ${name}`));
    }
  });
});

test("limits dependency resolution and accepts a chain at the limit", async () => {
  await withDirectory(async (root) => {
    await writeProject(root, "root_project", { "packages.yml": "packages:\n  - local: ./p0\n" });
    for (let index = 0; index <= 100; index += 1) {
      await writeProject(path.join(root, `p${index}`), `package_${index}`, {
        ...(index < 100 ? { "packages.yml": `packages:\n  - local: ../p${index + 1}\n` } : {}),
      });
    }
    await assert.rejects(installProjectPackages(project(root), { lockOnly: true }), { code: "PACKAGE_DEPENDENCY_CYCLE" });
    await assert.rejects(readFile(path.join(root, "package-lock.yml")), { code: "ENOENT" });
    await rm(path.join(root, "p99", "packages.yml"));
    const result = await installProjectPackages(project(root), { lockOnly: true });
    assert.equal(result.count, 100);
    const lock = parse(await readFile(result.lockPath, "utf8"));
    assert.ok(lock.packages.some((entry) => entry.name === "package_99"));
    assert.ok(!lock.packages.some((entry) => entry.name === "package_100"));
  });
});

test("installs local package trees, writes locks, preserves the previous install, and filters generated directories", async () => {
  await withDirectory(async (root) => {
    const packageA = path.join(root, "packages-src", "pkg_a");
    const packageB = path.join(root, "packages-src", "pkg_b");
    await writeProject(packageB, "pkg_b", { "models/b.sql": "select 2\n" });
    await writeProject(packageA, "pkg_a", {
      "models/a.sql": "select 1\n",
      "packages.yml": "packages:\n  - local: ../pkg_b\n",
      ".git/ignored": "metadata\n",
      "node_modules/ignored/index.js": "dependency\n",
      "target/ignored.txt": "build output\n",
      "dbt_packages/ignored.txt": "nested install\n",
    });
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "dbt_project.yml"), "name: root_project\nversion: 1.0.0\n");
    await writeFile(path.join(root, "packages.yml"), "packages:\n  - local: packages-src/pkg_a\n");
    const rootProject = project(root);

    assert.equal(installedPackageDirectory(rootProject), path.join(root, "dbt_packages"));
    const locked = await installProjectPackages(rootProject, { lockOnly: true });
    assert.deepEqual(locked, { count: 2, lockPath: path.join(root, "package-lock.yml"), installed: false });
    await assert.rejects(readFile(path.join(root, "dbt_packages", "pkg_a", "dbt_project.yml"), "utf8"), { code: "ENOENT" });

    const installed = await installProjectPackages(rootProject);
    assert.deepEqual(installed, { count: 2, lockPath: locked.lockPath, installed: true });
    assert.equal(await readFile(path.join(root, "dbt_packages", "pkg_a", "dbt_project.yml"), "utf8"), "name: pkg_a\nversion: 1.0.0\n");
    assert.equal(await readFile(path.join(root, "dbt_packages", "pkg_b", "models", "b.sql"), "utf8"), "select 2\n");
    for (const hidden of [".git", "node_modules", "target", "dbt_packages"]) {
      await assert.rejects(readFile(path.join(root, "dbt_packages", "pkg_a", hidden, "ignored.txt"), "utf8"), { code: "ENOENT" });
    }

    const lock = await readFile(locked.lockPath, "utf8");
    assert.match(lock, /name: pkg_a/);
    assert.match(lock, /name: pkg_b/);
    assert.match(lock, /local: packages-src\/pkg_a/);
    assert.match(lock, /local: packages-src\/pkg_b/);

    await writeFile(path.join(root, "dbt_packages", "stale.txt"), "preserve while staging\n");
    const upgraded = await installProjectPackages(rootProject, { upgrade: true });
    assert.equal(upgraded.count, 2);
    assert.equal(await readFile(path.join(root, "dbt_packages", "stale.txt"), "utf8"), "preserve while staging\n");

    await rm(path.join(root, "packages.yml"));
    const restored = await installProjectPackages(rootProject);
    assert.equal(restored.count, 2);
    assert.equal(await readFile(path.join(root, "dbt_packages", "pkg_b", "models", "b.sql"), "utf8"), "select 2\n");
    await writeFile(locked.lockPath, "packages:\n  - name: missing_source\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_PACKAGE_LOCK" });
    await writeFile(locked.lockPath, "packages:\n  - local: packages-src/pkg_a\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_PACKAGE_LOCK" });
  });
});

test("validates package install paths, source shapes, package names, and duplicate definition files", async () => {
  await withDirectory(async (root) => {
    const outsideProject = project(root);
    outsideProject.config.packagesInstallPath = "../outside";
    await assert.rejects(installProjectPackages(outsideProject), (error) => error.code === "INVALID_PROJECT_CONFIG");
  });

  const invalidDefinitions = [
    ["packages:\n  - version: 1.0.0\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - local: ./pkg\n    git: https://example.test/pkg.git\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - local: ''\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - package: org/pkg\n    version: null\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - package: invalid\n    version: latest\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - package: org/pkg\n    version: latest\n    install_prerelease: yes\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - git: ./repo\n    revision: ''\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - git: ./repo\n    subdirectory: 3\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - git: ./repo\n    warn-unpinned: maybe\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - git: ./repo\n    provider: 3\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - private: org/repo\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - private: org/repo\n    provider: unknown\n", "INVALID_PACKAGE_SPEC"],
    ["packages:\n  - tarball: https://example.test/pkg.tgz\n    name: ../unsafe\n", "INVALID_PACKAGE_SPEC"],
  ];
  for (const [definition, code] of invalidDefinitions) {
    await withDirectory(async (root) => {
      await writeFile(path.join(root, "packages.yml"), definition);
      await assert.rejects(installProjectPackages(project(root), { lockOnly: true }), (error) => error.code === code, definition);
    });
  }

  await withDirectory(async (root) => {
    await writeFile(path.join(root, "packages.yml"), "packages:\n  - local: ./pkg\n");
    await writeFile(path.join(root, "dependencies.yml"), "packages:\n  - local: ./other\n");
    await assert.rejects(installProjectPackages(project(root)), (error) => error.code === "INVALID_PACKAGE_CONFIG");
  });
});

test("updates aliased package entries and rejects conflicting definition files before writing", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "source_pkg");
    const packagesPath = path.join(root, "packages.yml");
    const dependenciesPath = path.join(root, "dependencies.yml");
    const source = "shared: &local {local: ./source_pkg}\npackages:\n  - *local\n";
    await writeFile(packagesPath, source);
    await writeFile(dependenciesPath, "packages:\n  - local: ./other\n");
    const options = { addPackages: ["source_pkg"], packageSource: "local", lockOnly: true };
    await assert.rejects(installProjectPackages(project(root), options), (error) => {
      assert.equal(error.code, "INVALID_PACKAGE_CONFIG");
      assert.equal(error.filePath, dependenciesPath);
      return true;
    });
    assert.equal(await readFile(packagesPath, "utf8"), source);

    await rm(dependenciesPath);
    const result = await installProjectPackages(project(root), options);
    assert.equal(result.count, 1);
    const updated = parse(await readFile(packagesPath, "utf8"));
    assert.deepEqual(updated.packages, [{ local: "source_pkg" }]);
    assert.deepEqual(updated.shared, { local: "./source_pkg" });
  });
});

test("renders package variables and environment values while tracking and redacting secrets", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "templated_pkg");
    await writeFile(
      path.join(root, "packages.yml"),
      [
        "packages:",
        "  - local: \"{{ var('package_path') }}\"",
        "  - local: \"{{ env_var('DBT_ENGINE_PACKAGE_PATH') }}\"",
        "  - local: \"{{ env_var('DBT_ENV_SECRET_PACKAGE_PATH') }}\"",
      ].join("\n"),
    );
    const oldPackagePath = process.env.DBT_ENGINE_PACKAGE_PATH;
    const oldSecretPath = process.env.DBT_ENV_SECRET_PACKAGE_PATH;
    process.env.DBT_ENGINE_PACKAGE_PATH = "./source_pkg";
    process.env.DBT_ENV_SECRET_PACKAGE_PATH = "./source_pkg";
    const rootProject = project(root);
    try {
      const result = await installProjectPackages(rootProject, { lockOnly: true, variables: { package_path: "./source_pkg" } });
      assert.equal(result.count, 1);
      assert.deepEqual(rootProject.config.usedEnvVars.sort(), ["DBT_ENGINE_PACKAGE_PATH", "DBT_ENV_SECRET_PACKAGE_PATH"]);
      const definitions = await readFile(path.join(root, "packages.yml"), "utf8");
      assert.match(definitions, /DBT_ENV_SECRET_PACKAGE_PATH/);
      const lock = await readFile(result.lockPath, "utf8");
      assert.doesNotMatch(lock, /DBT_ENV_SECRET_PACKAGE_PATH/);
      assert.match(lock, /source_pkg/);
    } finally {
      if (oldPackagePath === undefined) delete process.env.DBT_ENGINE_PACKAGE_PATH;
      else process.env.DBT_ENGINE_PACKAGE_PATH = oldPackagePath;
      if (oldSecretPath === undefined) delete process.env.DBT_ENV_SECRET_PACKAGE_PATH;
      else process.env.DBT_ENV_SECRET_PACKAGE_PATH = oldSecretPath;
    }
  });
});

test("resolves secrets in native package mappings", async (t) => {
  const previous = process.env.DBT_ENV_SECRET_PACKAGE_MAPPING;
  process.env.DBT_ENV_SECRET_PACKAGE_MAPPING = "./source_pkg";
  t.after(() => {
    if (previous === undefined) delete process.env.DBT_ENV_SECRET_PACKAGE_MAPPING;
    else process.env.DBT_ENV_SECRET_PACKAGE_MAPPING = previous;
  });
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "mapped_pkg");
    await writeFile(path.join(root, "packages.yml"), `packages:\n  - "{{ {'local': env_var('DBT_ENV_SECRET_PACKAGE_MAPPING')} }}"\n`);
    const rootProject = project(root);
    const result = await installProjectPackages(rootProject, { lockOnly: true });
    assert.equal(result.count, 1);
    assert.deepEqual(rootProject.config.usedEnvVars, ["DBT_ENV_SECRET_PACKAGE_MAPPING"]);
    assert.match(await readFile(result.lockPath, "utf8"), /mapped_pkg/);
  });
});

test("adds and updates package entries from CLI values without duplicates", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "pkg");
    const rootProject = project(root);
    const first = await installProjectPackages(rootProject, { addPackages: ["source_pkg"], packageSource: "local", lockOnly: true });
    assert.equal(first.count, 1);
    assert.match(await readFile(path.join(root, "packages.yml"), "utf8"), /local: source_pkg/);

    await installProjectPackages(rootProject, { addPackages: ["source_pkg", "source_pkg"], packageSource: "local", lockOnly: true });
    const updated = await readFile(path.join(root, "packages.yml"), "utf8");
    assert.equal((updated.match(/local: source_pkg/g) ?? []).length, 1);

    await assert.rejects(
      installProjectPackages(rootProject, { addPackages: ["org/pkg"], packageSource: "package", lockOnly: true }),
      (error) => error.code === "INVALID_PACKAGE_SPEC",
    );
    await assert.rejects(
      installProjectPackages(rootProject, { addPackages: ["missing-version"], packageSource: "package", lockOnly: true }),
      (error) => error.code === "INVALID_PACKAGE_SPEC",
    );
  });
});

test("returns package provenance from lock entries and strips Git credentials", async () => {
  await withDirectory(async (root) => {
    const lock = [
      { package: "hub/pkg", name: "hub_pkg", version: "1.2.0" },
      { git: "https://user:password@example.test/team/repo.git?access=secret", name: "git_pkg", revision: "abc123" },
      { private: "team/private", provider: "github", name: "private_pkg", revision: "def456" },
      { local: "packages/local_pkg", name: "local_pkg" },
      { tarball: "https://example.test/archive.tgz", name: "archive_pkg" },
    ];
    await writeFile(
      path.join(root, "package-lock.yml"),
      `packages:\n${lock
        .map(
          (entry) =>
            `  - ${Object.entries(entry)
              .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
              .join("\n    ")}`,
        )
        .join("\n")}\n`,
    );
    const rootProject = project(root);
    const resources = [
      { root, config: { name: "root_project", version: "0.1.0" } },
      ...["hub_pkg", "git_pkg", "private_pkg", "local_pkg", "archive_pkg"].map((name) => ({ root: path.join(root, name), config: { name, version: "0.2.0" } })),
    ];
    assert.deepEqual(await packageProvenanceForProjects(rootProject, resources), [
      { packageName: "root_project", packageSource: "local", version: "0.1.0", gitUrl: null, gitRevision: null, localPath: root },
      { packageName: "hub_pkg", packageSource: "package", version: "1.2.0", gitUrl: null, gitRevision: null, localPath: null },
      { packageName: "git_pkg", packageSource: "git", version: "0.2.0", gitUrl: "https://example.test/team/repo.git", gitRevision: "abc123", localPath: null },
      {
        packageName: "private_pkg",
        packageSource: "private",
        version: "0.2.0",
        gitUrl: "git@github.com:team/private.git",
        gitRevision: "def456",
        localPath: null,
      },
      { packageName: "local_pkg", packageSource: "local", version: "0.2.0", gitUrl: null, gitRevision: null, localPath: "packages/local_pkg" },
      { packageName: "archive_pkg", packageSource: "tarball", version: "0.2.0", gitUrl: null, gitRevision: null, localPath: null },
    ]);
    assert.deepEqual(PACKAGE_SOURCE_KEYS, ["package", "git", "local", "private", "tarball"]);
  });
});

test("reads scp Git lock URLs and matches packages by project name", async () => {
  await withDirectory(async (root) => {
    const lock = path.join(root, "package-lock.yml");
    await writeFile(
      lock,
      [
        "packages:",
        "  - name: configured_package_name",
        "    git: git@github.com:demo/repository.git",
        "    revision: main",
        "    warn-unpinned: true",
        "    version: 42",
        "sha1_hash: lock-hash",
      ].join("\n"),
    );

    const resourceRoot = path.join(root, "directory-name-does-not-match");
    const provenance = await packageProvenanceForProjects(project(root), [
      { root: resourceRoot, config: { name: "configured_package_name", version: "1.2.3" } },
    ]);

    assert.deepEqual(provenance, [
      {
        packageName: "configured_package_name",
        packageSource: "git",
        version: "1.2.3",
        gitUrl: "git@github.com:demo/repository.git",
        gitRevision: "main",
        localPath: null,
      },
    ]);
  });
});

test("returns default provenance without a lock and preserves unparseable Git URLs", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    assert.deepEqual(
      await packageProvenanceForProjects(rootProject, [
        { root, config: { name: "root_project", version: "1.0.0" } },
        { root: path.join(root, "unlocked"), config: { name: "unlocked", version: "2.0.0" } },
      ]),
      [
        { packageName: "root_project", packageSource: "local", version: "1.0.0", gitUrl: null, gitRevision: null, localPath: root },
        { packageName: "unlocked", packageSource: "package", version: "2.0.0", gitUrl: null, gitRevision: null, localPath: null },
      ],
    );

    await writeFile(path.join(root, "package-lock.yml"), 'packages:\n  - name: malformed_git\n    git: "not a URL"\n');
    assert.deepEqual(
      await packageProvenanceForProjects(rootProject, [{ root: path.join(root, "another-directory"), config: { name: "malformed_git", version: "3.0.0" } }]),
      [
        {
          packageName: "malformed_git",
          packageSource: "git",
          version: "3.0.0",
          gitUrl: "not a URL",
          gitRevision: null,
          localPath: null,
        },
      ],
    );
  });
});

test("restores local packages from a lockfile and reports malformed lock entries", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "local_pkg"), "local_pkg");
    const lockPath = path.join(root, "package-lock.yml");
    await writeFile(lockPath, "packages:\n  - local: local_pkg\n    name: local_pkg\nsha1_hash: old\n");
    const rootProject = project(root);
    const result = await installProjectPackages(rootProject);
    assert.equal(result.count, 1);
    assert.equal(
      await readFile(path.join(installedPackageDirectory(rootProject), "local_pkg", "dbt_project.yml"), "utf8"),
      "name: local_pkg\nversion: 1.0.0\n",
    );

    for (const [source, code] of [
      ["packages: [{local: local_pkg}]", "INVALID_PACKAGE_LOCK"],
      ["packages: [{name: local_pkg}]", "INVALID_PACKAGE_LOCK"],
      ["packages: [", "INVALID_PACKAGE_YAML"],
    ]) {
      await writeFile(lockPath, source);
      await assert.rejects(installProjectPackages(rootProject), { code }, source);
    }
  });
});

test("resolves private package provenance when a provider is unavailable", async () => {
  await withDirectory(async (root) => {
    await writeFile(
      path.join(root, "package-lock.yml"),
      "packages:\n  - private: team/repository\n    provider: custom\n    name: private_pkg\n    revision: release\n  - private: team/repository\n    provider: gitlab\n    name: gitlab_pkg\n",
    );
    const resource = { root: path.join(root, "private_pkg"), config: { name: "private_pkg", version: "2.0.0" } };
    const gitlab = { root: path.join(root, "gitlab_pkg"), config: { name: "gitlab_pkg", version: "2.0.0" } };
    assert.deepEqual(await packageProvenanceForProjects(project(root), [resource, gitlab]), [
      { packageName: "private_pkg", packageSource: "private", version: "2.0.0", gitUrl: "team/repository", gitRevision: "release", localPath: null },
      {
        packageName: "gitlab_pkg",
        packageSource: "private",
        version: "2.0.0",
        gitUrl: "git@gitlab.com:team/repository.git",
        gitRevision: null,
        localPath: null,
      },
    ]);
  });
});

test("installs from a local Git repository and rejects subdirectories outside the clone", async () => {
  await withDirectory(async (root) => {
    const repository = path.join(root, "repository");
    await writeProject(repository, "git_pkg", { "models/git.sql": "select 3\n" });
    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: repository });
    await execFile("git", ["config", "user.email", "dbt-package@example.test"], { cwd: repository });
    await execFile("git", ["config", "user.name", "package test"], { cwd: repository });
    await execFile("git", ["add", "."], { cwd: repository });
    await execFile("git", ["commit", "--quiet", "-m", "initial"], { cwd: repository });

    const rootProject = project(path.join(root, "root"));
    await mkdir(rootProject.root, { recursive: true });
    await writeFile(path.join(rootProject.root, "packages.yml"), `packages:\n  - git: ${repository}\n    revision: main\n`);
    const result = await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(rootProject));
    assert.equal(result.count, 1);
    assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "git_pkg", "models", "git.sql"), "utf8"), "select 3\n");
    assert.match(await readFile(path.join(rootProject.root, "package-lock.yml"), "utf8"), /revision: [a-f0-9]{40}/);

    await writeFile(path.join(repository, "models", "git.sql"), "select 9\n");
    await execFile("git", ["commit", "--quiet", "-am", "change"], { cwd: repository });
    await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(rootProject));
    assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "git_pkg", "models", "git.sql"), "utf8"), "select 3\n");
    await rm(path.join(rootProject.root, "packages.yml"));
    await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(rootProject));
    assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "git_pkg", "models", "git.sql"), "utf8"), "select 3\n");

    await writeFile(path.join(rootProject.root, "packages.yml"), `packages:\n  - git: ${repository}\n    subdirectory: ../../outside\n`);
    await assert.rejects(
      withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(rootProject, { upgrade: true })),
      (error) => error.code === "INVALID_PACKAGE_SPEC",
    );
  });
});

test("reports an empty Git repository without writing a lockfile", async () => {
  await withDirectory(async (root) => {
    const repository = path.join(root, "empty.git");
    await execFile("git", ["init", "--quiet", "--bare", repository]);
    const definition = path.join(root, "packages.yml");
    const source = `packages:\n  - git: ${pathToFileURL(repository).href}\n`;
    await writeFile(definition, source);
    await assert.rejects(
      withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(project(root), { lockOnly: true })),
      (error) => error.code === "PACKAGE_GIT_FAILED" && /Git package operation failed/.test(error.message),
    );
    await assert.rejects(readFile(path.join(root, "package-lock.yml"), "utf8"), { code: "ENOENT" });
    assert.equal(await readFile(definition, "utf8"), source);
  });
});

test("resolves Hub packages, combines transitive version constraints, verifies downloads, and installs archive contents", async () => {
  await withDirectory(async (root) => {
    const rootArchive = await makeTarball(root, "root-archive", "root_pkg", { "models/root.sql": "select 'root'\n" });
    const sharedArchive = await makeTarball(root, "shared-archive", "shared_pkg", { "models/shared.sql": "select 'shared'\n" });
    const rootProject = project(path.join(root, "project"));
    await mkdir(rootProject.root, { recursive: true });
    await writeFile(path.join(rootProject.root, "packages.yml"), 'packages:\n  - package: demo/root\n    version: ">=1.0.0 <2.0.0"\n');
    const oldHubUrl = process.env.DBT_ENGINE_PACKAGE_HUB_URL;
    process.env.DBT_ENGINE_PACKAGE_HUB_URL = "https://hub.example.test/";
    const requested = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      requested.push({ url: String(url), init });
      if (String(url) === "https://hub.example.test/api/v1/demo/root.json") {
        return new Response(
          JSON.stringify({
            versions: {
              "1.0.0": { name: "root_pkg", downloads: { tarball: "https://packages.example.test/root-1.0.0.tgz" } },
              "1.5.0": {
                name: "root_pkg",
                packages: [
                  { package: "demo/shared", version: ">=1.1.0" },
                  { package: "demo/shared", version: "<2.0.0" },
                ],
                downloads: { hub: { tarball: "https://packages.example.test/root-1.5.0.tgz", sha1: rootArchive.sha1 } },
              },
              "not-semver": { name: "ignored" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (String(url) === "https://hub.example.test/api/v1/demo/shared.json") {
        return new Response(
          JSON.stringify({
            versions: {
              "1.6.0": { name: "shared_pkg", downloads: { tarball: "https://packages.example.test/shared-1.6.0.tgz", sha1: sharedArchive.sha1 } },
              "2.0.0": { name: "shared_pkg", downloads: { tarball: "https://packages.example.test/shared-2.0.0.tgz" } },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (String(url).endsWith("root-1.5.0.tgz")) return new Response(rootArchive.bytes);
      if (String(url).endsWith("shared-1.6.0.tgz")) return new Response(sharedArchive.bytes);
      throw new Error(`Unexpected package request: ${String(url)}`);
    };
    try {
      const result = await installProjectPackages(rootProject);
      assert.deepEqual(result, { count: 2, lockPath: path.join(rootProject.root, "package-lock.yml"), installed: true });
      assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "root_pkg", "models", "root.sql"), "utf8"), "select 'root'\n");
      assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "shared_pkg", "models", "shared.sql"), "utf8"), "select 'shared'\n");
      const lock = await readFile(result.lockPath, "utf8");
      assert.match(lock, /version: 1\.5\.0/);
      assert.match(lock, /version: 1\.6\.0/);
      assert.equal(requested.filter(({ url }) => url.endsWith(".json")).length, 2);
      assert.equal(requested.filter(({ url }) => url.endsWith(".tgz")).length, 2);
      assert.equal(requested[0]?.init?.headers?.accept, "application/json");
    } finally {
      globalThis.fetch = originalFetch;
      if (oldHubUrl === undefined) delete process.env.DBT_ENGINE_PACKAGE_HUB_URL;
      else process.env.DBT_ENGINE_PACKAGE_HUB_URL = oldHubUrl;
    }
  });
});

test("selects prerelease Hub versions when requested across constraints", async () => {
  await withDirectory(async (root) => {
    const archive = await makeTarball(root, "preview", "preview_pkg");
    const previousHub = process.env.DBT_ENGINE_PACKAGE_HUB_URL;
    const originalFetch = globalThis.fetch;
    process.env.DBT_ENGINE_PACKAGE_HUB_URL = "https://hub.example.test";
    globalThis.fetch = async (url) => {
      if (String(url) === "https://hub.example.test/api/v1/demo/preview.json") {
        const downloads = { tarball: "https://packages.example.test/preview.tgz", sha1: archive.sha1 };
        return new Response(
          JSON.stringify({
            versions: {
              "1.0.0": { name: "preview_pkg", downloads },
              "1.1.0-rc.1": { name: "preview_pkg", downloads },
            },
          }),
        );
      }
      assert.equal(String(url), "https://packages.example.test/preview.tgz");
      return new Response(archive.bytes);
    };
    try {
      for (const [name, entries, expected] of [
        ["stable", ['version: ">=1.0.0 <2.0.0"'], "1.0.0"],
        ["opted_in", ['version: ">=1.0.0"', 'version: "<2.0.0"\n    install_prerelease: true'], "1.1.0-rc.1"],
        ["pinned", ["version: 1.1.0-rc.1"], "1.1.0-rc.1"],
      ]) {
        const projectRoot = path.join(root, name);
        await mkdir(projectRoot);
        await writeFile(path.join(projectRoot, "packages.yml"), "packages:\n" + entries.map((entry) => `  - package: demo/preview\n    ${entry}\n`).join(""));
        const result = await installProjectPackages(project(projectRoot), { lockOnly: true });
        const lock = parse(await readFile(result.lockPath, "utf8"));
        assert.equal(lock.packages[0].version, expected, name);
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (previousHub === undefined) delete process.env.DBT_ENGINE_PACKAGE_HUB_URL;
      else process.env.DBT_ENGINE_PACKAGE_HUB_URL = previousHub;
    }
  });
});

test("resolves private provider aliases and writes their Git lock metadata", async (t) => {
  const originalPath = process.env.PATH;
  const originalSource = process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalSource === undefined) delete process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE;
    else process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE = originalSource;
  });

  await withDirectory(async (root) => {
    const sourceRoot = path.join(root, "repository");
    await writeProject(sourceRoot, "repository_pkg");
    await writeProject(path.join(sourceRoot, "package"), "private_pkg");
    const bin = path.join(root, "bin");
    await mkdir(bin);
    await writeFile(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$1" = clone ]; then',
        "  for destination do :; done",
        '  mkdir -p "$destination"',
        '  cp -R "$DBT_TYPESCRIPT_TEST_GIT_SOURCE"/. "$destination"/',
        'elif [ "$1" = rev-parse ]; then',
        "  printf '%040d\\n' 1",
        "fi",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE = sourceRoot;
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;

    for (const [provider, lockedProvider] of [
      ["github", "github"],
      ["gitlab", "gitlab"],
      ["azure_devops", "ado"],
    ]) {
      const projectRoot = path.join(root, provider);
      await writeProject(projectRoot, "root_project");
      await writeFile(
        path.join(projectRoot, "packages.yml"),
        ["packages:", "  - private: org/repo", `    provider: ${provider}`, "    revision: main", "    warn-unpinned: false", "    subdirectory: package"].join(
          "\n",
        ),
      );
      await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () =>
        installProjectPackages(project(projectRoot), { lockOnly: true }),
      );
      const lock = await readFile(path.join(projectRoot, "package-lock.yml"), "utf8");
      assert.match(lock, new RegExp(`provider: ${lockedProvider}`));
      assert.match(lock, /revision: "[a-f0-9]{40}"/);
      assert.match(lock, /warn-unpinned: false/);
      assert.match(lock, /subdirectory: package/);
    }

    const scpProject = path.join(root, "scp_revision");
    await writeProject(scpProject, "root_project");
    await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () =>
      installProjectPackages(project(scpProject), {
        addPackages: ["git@github.com:org/repo.git@main"],
        packageSource: "git",
        lockOnly: true,
      }),
    );
    const definition = await readFile(path.join(scpProject, "packages.yml"), "utf8");
    assert.match(definition, /git: git@github\.com:org\/repo\.git/);
    assert.match(definition, /revision: main/);
  });
});

test("installs named tarballs and exercises Hub and download failure paths", async () => {
  await withDirectory(async (root) => {
    const archive = await makeTarball(root, "archive", "archive_pkg", { "models/archive.sql": "select 4\n" });
    const projectRoot = path.join(root, "project");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(path.join(projectRoot, "packages.yml"), "packages:\n  - tarball: https://packages.example.test/archive.tgz\n    name: renamed_archive\n");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://packages.example.test/archive.tgz");
      assert.equal(init.headers["user-agent"], "dbt-typescript");
      return new Response(archive.bytes);
    };
    try {
      const result = await installProjectPackages(project(projectRoot));
      assert.equal(result.count, 1);
      assert.equal(await readFile(path.join(projectRoot, "dbt_packages", "renamed_archive", "models", "archive.sql"), "utf8"), "select 4\n");
      assert.match(await readFile(result.lockPath, "utf8"), /name: renamed_archive/);
      await rm(path.join(projectRoot, "packages.yml"));
      const restored = await installProjectPackages(project(projectRoot));
      assert.equal(restored.count, 1);
      assert.equal(await readFile(path.join(projectRoot, "dbt_packages", "renamed_archive", "models", "archive.sql"), "utf8"), "select 4\n");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  const cases = [
    {
      name: "registry request failure",
      fetch: async () => {
        throw new Error("offline");
      },
      code: "PACKAGE_FETCH_FAILED",
    },
    { name: "registry HTTP failure", fetch: async () => new Response("unavailable", { status: 503 }), code: "PACKAGE_FETCH_FAILED" },
    { name: "registry JSON failure", fetch: async () => new Response("{", { headers: { "content-type": "application/json" } }), code: "PACKAGE_FETCH_FAILED" },
    { name: "invalid version constraint", versions: { "1.0.0": {} }, version: "not a range", code: "INVALID_PACKAGE_SPEC" },
    { name: "unmatched version constraint", versions: { "1.0.0": {} }, version: "^3.0.0", code: "PACKAGE_VERSION_NOT_FOUND" },
    { name: "missing download URL", versions: { "1.0.0": { name: "hub_pkg" } }, version: "^1.0.0", code: "PACKAGE_FETCH_FAILED" },
    {
      name: "download HTTP failure",
      versions: { "1.0.0": { name: "hub_pkg", downloads: { tarball: "https://packages.example.test/fail.tgz" } } },
      version: "^1.0.0",
      fetchDownload: async () => new Response("missing", { status: 404 }),
      code: "PACKAGE_FETCH_FAILED",
    },
    {
      name: "checksum mismatch",
      versions: { "1.0.0": { name: "hub_pkg", downloads: { tarball: "https://packages.example.test/wrong.tgz", sha1: "0".repeat(40) } } },
      version: "^1.0.0",
      fetchDownload: async () => new Response("not the recorded archive"),
      code: "PACKAGE_CHECKSUM_MISMATCH",
    },
  ];
  for (const scenario of cases) {
    await withDirectory(async (root) => {
      const projectRoot = path.join(root, "project");
      await mkdir(projectRoot, { recursive: true });
      await writeFile(path.join(projectRoot, "packages.yml"), `packages:\n  - package: demo/example\n    version: "${scenario.version ?? "^1.0.0"}"\n`);
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (String(url).endsWith(".json")) {
          if (scenario.fetch) return scenario.fetch();
          return new Response(JSON.stringify({ versions: scenario.versions }), { headers: { "content-type": "application/json" } });
        }
        if (scenario.fetchDownload) return scenario.fetchDownload();
        throw new Error(`Unexpected package request: ${String(url)}`);
      };
      try {
        await assert.rejects(installProjectPackages(project(projectRoot), { lockOnly: true }), (error) => error.code === scenario.code, scenario.name);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
});

test("rejects empty Hub constraints and registry versions without package metadata", async (t) => {
  const previousHub = process.env.DBT_ENGINE_PACKAGE_HUB_URL;
  process.env.DBT_ENGINE_PACKAGE_HUB_URL = "https://hub.example.test";
  t.after(() => {
    if (previousHub === undefined) delete process.env.DBT_ENGINE_PACKAGE_HUB_URL;
    else process.env.DBT_ENGINE_PACKAGE_HUB_URL = previousHub;
  });

  for (const scenario of [
    { name: "empty constraint list", definition: "version: []", body: { versions: {} }, code: "INVALID_PACKAGE_SPEC" },
    { name: "missing version map", definition: 'version: "^1.0.0"', body: {}, code: "PACKAGE_VERSION_NOT_FOUND" },
    { name: "version without metadata", definition: 'version: "^1.0.0"', body: { versions: { "1.0.0": null } }, code: "PACKAGE_VERSION_NOT_FOUND" },
  ]) {
    await withDirectory(async (root) => {
      await writeFile(path.join(root, "packages.yml"), `packages:\n  - package: demo/example\n    ${scenario.definition}\n`);
      const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(scenario.body));
      try {
        await assert.rejects(installProjectPackages(project(root), { lockOnly: true }), { code: scenario.code }, scenario.name);
      } finally {
        fetch.mock.restore();
      }
    });
  }
});

test("extracts tarballs that place project files at the archive root", async (t) => {
  await withDirectory(async (root) => {
    const sourceRoot = path.join(root, "flat_package");
    await writeProject(sourceRoot, "flat_pkg", { "models/example.sql": "select 1 as id\n" });
    const archivePath = path.join(root, "flat.tgz");
    await execFile("tar", ["-czf", archivePath, "-C", sourceRoot, "."]);
    const archive = await readFile(archivePath);
    t.mock.method(globalThis, "fetch", async (url) => {
      if (String(url) === "https://packages.example.test/flat.tgz") return new Response(archive);
      throw new Error(`Unexpected request ${String(url)}`);
    });
    await writeFile(path.join(root, "packages.yml"), "packages:\n  - tarball: https://packages.example.test/flat.tgz\n");

    const result = await installProjectPackages(project(root), { lockOnly: true });
    assert.equal(result.count, 1);
    assert.match(await readFile(result.lockPath, "utf8"), /name: flat_pkg/);
  });
});

test("resolves public and private GitHub packages from authenticated archives and validates refs", async () => {
  await withDirectory(async (root) => {
    const archiveRoot = path.join(root, "repo-archive");
    await writeProject(path.join(archiveRoot, "git_models"), "git_archive_pkg", { "models/git.sql": "select 'git'\n" });
    await writeProject(path.join(archiveRoot, "private_models"), "private_archive_pkg", { "models/private.sql": "select 'private'\n" });
    const archivePath = path.join(root, "repo-archive.tgz");
    await execFile("tar", ["-czf", archivePath, "repo-archive"], { cwd: root });
    const archiveBytes = await readFile(archivePath);
    const rootProject = project(path.join(root, "project"));
    const revision = "a".repeat(40);
    await mkdir(rootProject.root, { recursive: true });
    await writeFile(
      path.join(rootProject.root, "packages.yml"),
      [
        "packages:",
        "  - git: https://x-access-token:super-secret@github.com/demo/monorepo.git",
        "    revision: release/v1",
        "    subdirectory: git_models",
        "  - private: demo/monorepo",
        "    provider: github",
        `    revision: ${revision}`,
        "    subdirectory: private_models",
      ].join("\n"),
    );
    const oldGithubToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const calls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url) === "https://api.github.com/graphql") {
        const body = JSON.parse(init.body);
        assert.match(body.query, /owner: "demo"/);
        assert.match(body.query, /name: "monorepo"/);
        assert.match(body.query, /refs\/tags\/release\/v1/);
        assert.equal(init.headers.authorization, "Bearer super-secret");
        return new Response(JSON.stringify({ data: { repository: { tag_ref: { target: { oid: revision } } } } }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url) === `https://github.com/demo/monorepo/archive/${revision}.tar.gz`) {
        return new Response(archiveBytes, { headers: { "content-type": "application/gzip" } });
      }
      throw new Error(`Unexpected package request: ${String(url)}`);
    };
    try {
      const result = await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=on"]), () => installProjectPackages(rootProject));
      assert.equal(result.count, 2);
      assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "git_archive_pkg", "models", "git.sql"), "utf8"), "select 'git'\n");
      assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "private_archive_pkg", "models", "private.sql"), "utf8"), "select 'private'\n");
      const lock = await readFile(result.lockPath, "utf8");
      assert.doesNotMatch(lock, /super-secret/);
      assert.match(lock, /git: https:\/\/github\.com\/demo\/monorepo\.git/);
      assert.equal(calls.filter(({ url }) => url === "https://api.github.com/graphql").length, 1);
      assert.equal(calls.filter(({ url }) => url.endsWith(".tar.gz")).length, 2);
      assert.equal(calls[1]?.init?.headers?.authorization, "Bearer super-secret");
      assert.equal(calls[2]?.init?.headers?.authorization, undefined);
      await rm(path.join(rootProject.root, "packages.yml"));
      calls.length = 0;
      const restored = await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=on"]), () => installProjectPackages(rootProject));
      assert.equal(restored.count, 2);
      assert.deepEqual(
        calls.map(({ url }) => url),
        [`https://github.com/demo/monorepo/archive/${revision}.tar.gz`, `https://github.com/demo/monorepo/archive/${revision}.tar.gz`],
      );
      assert.equal(await readFile(path.join(rootProject.root, "dbt_packages", "private_archive_pkg", "models", "private.sql"), "utf8"), "select 'private'\n");
    } finally {
      globalThis.fetch = originalFetch;
      if (oldGithubToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = oldGithubToken;
    }
  });

  const invalidRefResponses = [
    { response: async () => new Response("unavailable", { status: 503 }), code: "PACKAGE_FETCH_FAILED" },
    { response: async () => new Response("{"), code: "PACKAGE_FETCH_FAILED" },
    { response: async () => new Response(JSON.stringify({ errors: [{ message: "not found" }] })), code: "PACKAGE_FETCH_FAILED" },
    { response: async () => new Response(JSON.stringify({ data: { repository: { object_ref: { oid: "short" } } } })), code: "PACKAGE_FETCH_FAILED" },
    {
      response: async () => {
        throw new Error("offline");
      },
      code: "PACKAGE_FETCH_FAILED",
    },
    {
      response: async () => {
        throw "revision service unavailable";
      },
      code: "PACKAGE_FETCH_FAILED",
    },
  ];
  await withDirectory(async (root) => {
    const fallbackRepository = path.join(root, "fallback-repository");
    await writeProject(fallbackRepository, "fallback_pkg", { "models/fallback.sql": "select 'fallback'\n" });
    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: fallbackRepository });
    await execFile("git", ["config", "user.email", "dbt-package@example.test"], { cwd: fallbackRepository });
    await execFile("git", ["config", "user.name", "package test"], { cwd: fallbackRepository });
    await execFile("git", ["add", "."], { cwd: fallbackRepository });
    await execFile("git", ["commit", "--quiet", "-m", "initial"], { cwd: fallbackRepository });
    await execFile("git", ["tag", "release"], { cwd: fallbackRepository });
    const savedGitConfig = [process.env.GIT_CONFIG_COUNT, process.env.GIT_CONFIG_KEY_0, process.env.GIT_CONFIG_VALUE_0];
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = `url.file://${fallbackRepository}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = "https://github.com/demo/missing.git";
    try {
      for (const [index, scenario] of invalidRefResponses.entries()) {
        const projectRoot = path.join(root, `fallback-project-${index}`);
        await mkdir(projectRoot, { recursive: true });
        await writeFile(path.join(projectRoot, "packages.yml"), "packages:\n  - git: https://github.com/demo/missing.git\n    revision: release\n");
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => scenario.response();
        try {
          const result = await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=on"]), () => installProjectPackages(project(projectRoot)));
          assert.equal(result.count, 1);
          assert.equal(await readFile(path.join(projectRoot, "dbt_packages", "fallback_pkg", "models", "fallback.sql"), "utf8"), "select 'fallback'\n");
        } finally {
          globalThis.fetch = originalFetch;
        }
      }
    } finally {
      for (const [index, name] of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"].entries()) {
        if (savedGitConfig[index] === undefined) delete process.env[name];
        else process.env[name] = savedGitConfig[index];
      }
    }
  });
});

test("installs authenticated Git packages without storing credentials in the lock", async (t) => {
  await withDirectory(async (root) => {
    const repository = path.join(root, "repository");
    await writeProject(repository, "authenticated_pkg", { "models/example.sql": "select 1\n" });
    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: repository });
    await execFile("git", ["config", "user.email", "package@example.test"], { cwd: repository });
    await execFile("git", ["config", "user.name", "Package Test"], { cwd: repository });
    await execFile("git", ["add", "."], { cwd: repository });
    await execFile("git", ["commit", "--quiet", "-m", "initial"], { cwd: repository });
    const original = { ...process.env };
    t.after(() => {
      for (const key of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
    });
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = `url.file://${repository}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = "https://packages.example.test/repository.git";
    const projectRoot = path.join(root, "project");
    await mkdir(projectRoot);
    await writeFile(path.join(projectRoot, "packages.yml"), "packages:\n  - git: https://reader:example-password@packages.example.test/repository.git\n");
    const result = await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(project(projectRoot)));
    const lock = await readFile(result.lockPath, "utf8");
    assert.match(lock, /https:\/\/packages\.example\.test\/repository\.git/);
    assert.doesNotMatch(lock, /reader|example-password/);
    assert.equal(await readFile(path.join(projectRoot, "dbt_packages", "authenticated_pkg", "models", "example.sql"), "utf8"), "select 1\n");
  });
});

test("rejects malformed Git credentials and configuration counts", async (t) => {
  const count = process.env.GIT_CONFIG_COUNT;
  t.after(() => {
    if (count === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = count;
  });
  await withDirectory(async (root) => {
    const scenarios = [
      ["https://reader%0A:password@packages.example.test/repo.git", "0", "INVALID_PACKAGE_SPEC"],
      ["https://reader%ZZ:password@packages.example.test/repo.git", "0", "INVALID_PACKAGE_SPEC"],
      ["https://reader:password@packages.example.test/repo.git", "invalid", "PACKAGE_GIT_FAILED"],
    ];
    for (const [index, [url, configCount, code]] of scenarios.entries()) {
      const projectRoot = path.join(root, String(index));
      await mkdir(projectRoot);
      await writeFile(path.join(projectRoot, "packages.yml"), `packages:\n  - git: ${url}\n`);
      process.env.GIT_CONFIG_COUNT = configCount;
      await assert.rejects(
        withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(project(projectRoot))),
        { code },
      );
    }
  });
});

test("redacts credentials and environment secrets from Git failures", { skip: process.platform === "win32" }, async (t) => {
  const originalPath = process.env.PATH;
  const originalSecret = process.env.DBT_ENV_SECRET_PACKAGE_TEST;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalSecret === undefined) delete process.env.DBT_ENV_SECRET_PACKAGE_TEST;
    else process.env.DBT_ENV_SECRET_PACKAGE_TEST = originalSecret;
  });
  await withDirectory(async (root) => {
    const bin = path.join(root, "bin");
    const projectRoot = path.join(root, "project");
    await mkdir(bin);
    await mkdir(projectRoot);
    await writeFile(
      path.join(bin, "git"),
      "#!/bin/sh\nprintf '%s\\n' 'https://reader:example-password@packages.example.test/repo.git secret-value' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    await writeFile(path.join(projectRoot, "packages.yml"), "packages:\n  - git: https://reader:example-password@packages.example.test/repo.git\n");
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
    process.env.DBT_ENV_SECRET_PACKAGE_TEST = "secret-value";
    await assert.rejects(
      withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(project(projectRoot))),
      (error) => {
        assert.equal(error.code, "PACKAGE_GIT_FAILED");
        assert.doesNotMatch(error.message, /reader|example-password|secret-value/);
        assert.doesNotMatch(error.cause.message, /reader|example-password|secret-value/);
        assert.match(error.message, /\*\*\*\*\*@packages\.example\.test/);
        return true;
      },
    );
  });
});

test("renders package defaults and reports invalid native conversions", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "default_pkg");
    const file = path.join(root, "packages.yml");
    const rootProject = project(root);
    await writeFile(
      file,
      ["packages:", "  - local: \"{{ var('missing', default='./source_pkg') | as_text }}\"", "    warn-unpinned: \"{{ 'False' | as_bool }}\""].join("\n"),
    );
    assert.equal((await installProjectPackages(rootProject, { lockOnly: true })).count, 1);
    for (const [expression, code] of [
      ["{{ var('missing') }}", "Required var"],
      ["{{ env_var(123) }}", "requires a string name"],
      ["{{ var(123) }}", "requires a string name"],
      ["{{ 'not a boolean' | as_bool }}", "to a boolean"],
      ["{{ 'not a number' | as_number }}", "to a number"],
    ]) {
      await writeFile(file, "packages:\n  - local: " + JSON.stringify(expression) + "\n");
      await assert.rejects(
        installProjectPackages(rootProject, { lockOnly: true }),
        (error) => error.code === "INVALID_PACKAGE_YAML" && error.message.includes(code),
        expression,
      );
    }
  });
});

test("covers text and native package conversion values", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "source_pkg");
    const file = path.join(root, "packages.yml");
    const rootProject = project(root);
    const textExpressions = ["{{ missing | as_text }}", "{{ none | as_text }}", "{{ true | as_text }}", "{{ false | as_text }}"];

    for (const expression of textExpressions) {
      await writeFile(file, `packages:\n  - local: ./source_pkg\n    provider: ${JSON.stringify(expression)}\n`);
      assert.equal((await installProjectPackages(rootProject, { lockOnly: true })).count, 1, expression);
    }

    await writeFile(file, `packages:\n  - local: ./source_pkg\n    provider: ${JSON.stringify("{{ 7 | as_native }}")}\n`);
    await assert.rejects(installProjectPackages(rootProject, { lockOnly: true }), { code: "INVALID_PACKAGE_SPEC", message: "provider must be a string" });

    for (const expression of ["{{ 'plain text' | as_native }}"]) {
      await writeFile(file, `packages:\n  - local: ./source_pkg\n    provider: ${JSON.stringify(expression)}\n`);
      assert.equal((await installProjectPackages(rootProject, { lockOnly: true })).count, 1, expression);
    }
  });
});

test("propagates package definition filesystem errors other than missing files", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "source_pkg");
    await mkdir(path.join(root, "packages.yml"));
    await assert.rejects(installProjectPackages(project(root), { addPackages: ["./source_pkg"], packageSource: "local", lockOnly: true }), { code: "EISDIR" });
  });
});

test("renders block-style package templates and wraps template failures", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "source_pkg");
    const file = path.join(root, "packages.yml");
    await writeFile(file, `packages:\n  - local: "{% set source = './source_pkg' %}{{ source }}"\n`);
    assert.equal((await installProjectPackages(project(root), { lockOnly: true })).count, 1);

    await writeFile(file, `packages:\n  - local: ${JSON.stringify("{{ 'value' | missing_filter }}")}\n`);
    await assert.rejects(installProjectPackages(project(root), { lockOnly: true }), {
      code: "INVALID_PACKAGE_YAML",
      message: /Could not render package definition/,
    });
  });
});

test("renders JSON in package definitions and reports invalid JSON filter options", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "source_pkg");
    const file = path.join(root, "packages.yml");
    const expression = `./{{ 'source_pkg' | tojson | replace('"', '') }}`;
    await writeFile(file, `packages:\n  - local: ${JSON.stringify(expression)}\n`);
    assert.equal((await installProjectPackages(project(root), { lockOnly: true })).count, 1);

    const invalid = `{{ {'name': 'source_pkg'} | tojson(indent='two', unexpected=true) }}`;
    await writeFile(file, `packages:\n  - local: ${JSON.stringify(invalid)}\n`);
    await assert.rejects(installProjectPackages(project(root), { lockOnly: true }), {
      code: "INVALID_PACKAGE_YAML",
      message: /tojson filter does not accept/,
    });
  });
});

test("handles malformed HTTP Git URLs while creating package keys", async () => {
  await withDirectory(async (root) => {
    for (const url of ["https://reader@packages.example.test /repo.git", "https://packages.example.test /repo.git"]) {
      await writeFile(path.join(root, "packages.yml"), `packages:\n  - git: ${JSON.stringify(url)}\n`);
      await assert.rejects(
        withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=off"]), () => installProjectPackages(project(root), { lockOnly: true })),
        { code: "INVALID_PACKAGE_SPEC" },
      );
    }
  });
});

test("uses env_var defaults in package definitions and rejects null defaults", async (t) => {
  const environmentName = "DBT_ENGINE_TEST_PACKAGE_DEFAULT";
  const previous = process.env[environmentName];
  delete process.env[environmentName];
  t.after(() => {
    if (previous === undefined) delete process.env[environmentName];
    else process.env[environmentName] = previous;
  });

  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "default_pkg");
    const file = path.join(root, "packages.yml");
    const rootProject = project(root);
    await writeFile(file, `packages:\n  - local: "{{ env_var('${environmentName}', './source_pkg') }}"\n`);
    assert.equal((await installProjectPackages(rootProject, { lockOnly: true })).count, 1);

    await writeFile(file, `packages:\n  - local: "{{ env_var('${environmentName}', default=none) }}"\n`);
    await assert.rejects(
      installProjectPackages(rootProject, { lockOnly: true }),
      (error) => error.code === "INVALID_PACKAGE_YAML" && error.message.includes("was not set"),
    );
  });
});

test("resolves native package version lists with secret environment values", async (t) => {
  const originalSecret = process.env.DBT_ENV_SECRET_PACKAGE_CONSTRAINT;
  const originalHub = process.env.DBT_ENGINE_PACKAGE_HUB_URL;
  t.after(() => {
    if (originalSecret === undefined) delete process.env.DBT_ENV_SECRET_PACKAGE_CONSTRAINT;
    else process.env.DBT_ENV_SECRET_PACKAGE_CONSTRAINT = originalSecret;
    if (originalHub === undefined) delete process.env.DBT_ENGINE_PACKAGE_HUB_URL;
    else process.env.DBT_ENGINE_PACKAGE_HUB_URL = originalHub;
  });
  process.env.DBT_ENV_SECRET_PACKAGE_CONSTRAINT = ">=1.0.0";
  process.env.DBT_ENGINE_PACKAGE_HUB_URL = "https://hub.example.test/";
  await withDirectory(async (root) => {
    const archive = await makeTarball(root, "archive", "demo_pkg");
    const projectRoot = path.join(root, "project");
    await mkdir(projectRoot);
    const packagesFile = path.join(projectRoot, "packages.yml");
    const fetch = t.mock.method(globalThis, "fetch", async (url) => {
      if (String(url).endsWith("/demo/pkg.json")) {
        return Response.json({
          versions: { "1.2.0": { name: "demo_pkg", downloads: { tarball: "https://packages.example.test/pkg.tgz", sha1: archive.sha1 } } },
        });
      }
      if (String(url) === "https://packages.example.test/pkg.tgz") return new Response(archive.bytes);
      throw new Error(`Unexpected request ${String(url)}`);
    });
    try {
      for (const [expression, variables] of [
        ["{{ [env_var('DBT_ENV_SECRET_PACKAGE_CONSTRAINT'), '<2.0.0'] | as_native }}", {}],
        ["{{ var('constraints') | as_native }}", { constraints: "['>=1.0.0', '<2.0.0']" }],
        ["{{ 1 | as_number }}", {}],
      ]) {
        await writeFile(packagesFile, `packages:\n  - package: demo/pkg\n    version: ${JSON.stringify(expression)}\n`);
        const result = await installProjectPackages(project(projectRoot), { lockOnly: true, upgrade: true, variables });
        assert.equal(result.count, 1);
        assert.match(await readFile(result.lockPath, "utf8"), /version: 1\.2\.0/);
      }
    } finally {
      fetch.mock.restore();
    }
  });
});

test("keeps Hub versions pinned until an upgrade or definition change", async (t) => {
  await withDirectory(async (root) => {
    const archives = new Map();
    for (const version of ["1.0.0", "1.1.0", "1.2.0"]) {
      archives.set(version, await makeTarball(root, `pkg-${version}`, "demo_pkg", { "models/version.sql": `select '${version}'\n` }));
    }
    const projectRoot = path.join(root, "project");
    await mkdir(projectRoot);
    const definitions = path.join(projectRoot, "packages.yml");
    await writeFile(definitions, 'packages:\n  - package: demo/pkg\n    version: "^1.0.0"\n');
    let latest = "1.0.0";
    const downloads = [];
    const fetch = t.mock.method(globalThis, "fetch", async (url) => {
      const address = String(url);
      if (address.endsWith("/demo/pkg.json")) {
        return Response.json({
          versions: Object.fromEntries(
            [...archives]
              .filter(([version]) => version <= latest)
              .map(([version, archive]) => [
                version,
                {
                  name: "demo_pkg",
                  downloads: { tarball: `https://packages.example.test/${version}.tgz`, sha1: archive.sha1 },
                },
              ]),
          ),
        });
      }
      const version = /\/(\d+\.\d+\.\d+)\.tgz$/.exec(address)?.[1];
      assert.ok(version && archives.has(version), address);
      downloads.push(version);
      return new Response(archives.get(version).bytes);
    });
    try {
      const rootProject = project(projectRoot);
      const lockedVersion = async () => parse(await readFile(path.join(projectRoot, "package-lock.yml"), "utf8")).packages[0].version;
      await installProjectPackages(rootProject);
      assert.equal(await lockedVersion(), "1.0.0");
      latest = "1.1.0";
      await installProjectPackages(rootProject);
      assert.equal(await lockedVersion(), "1.0.0");
      await installProjectPackages(rootProject, { upgrade: true });
      assert.equal(await lockedVersion(), "1.1.0");
      latest = "1.2.0";
      await rm(definitions);
      await installProjectPackages(rootProject);
      assert.equal(await lockedVersion(), "1.1.0");
      assert.equal(await readFile(path.join(projectRoot, "dbt_packages", "demo_pkg", "models", "version.sql"), "utf8"), "select '1.1.0'\n");
      await writeFile(definitions, 'packages:\n  - package: demo/pkg\n    version: "1.2.0"\n');
      await installProjectPackages(rootProject);
      assert.equal(await lockedVersion(), "1.2.0");
      assert.deepEqual(downloads, ["1.0.0", "1.0.0", "1.1.0", "1.1.0", "1.2.0"]);
    } finally {
      fetch.mock.restore();
    }
  });
});

test("preserves the previous package installation when promotion or restoration fails", async (t) => {
  for (const restoreFails of [false, true]) {
    await withDirectory(async (root) => {
      await writeProject(path.join(root, "source_pkg"), "source_pkg");
      await writeFile(path.join(root, "packages.yml"), "packages:\n  - local: ./source_pkg\n");
      const destination = path.join(root, "dbt_packages");
      await mkdir(destination);
      await writeFile(path.join(destination, "previous.txt"), "previous installation");
      const rename = fsPromises.rename;
      const promotionError = new Error("promotion failed");
      const restorationError = new Error("restoration failed");
      let backup;
      const mock = t.mock.method(fsPromises, "rename", async (from, to) => {
        if (from === destination && String(to).includes("-backup-")) backup = to;
        if (to === destination && String(from).includes("-stage-")) throw promotionError;
        if (restoreFails && to === destination && String(from).includes("-backup-")) throw restorationError;
        return rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(installProjectPackages(project(root)), (error) => {
          if (!restoreFails) return error === promotionError;
          assert.equal(error.code, "PACKAGE_INSTALL_RESTORE_FAILED");
          assert.deepEqual(error.cause.errors, [promotionError, restorationError]);
          assert.ok(error.message.includes(backup));
          return true;
        });
        assert.ok(backup);
        assert.equal(await readFile(path.join(restoreFails ? backup : destination, "previous.txt"), "utf8"), "previous installation");
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }
});

test("loads dependency definitions when packages.yml is absent or empty", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "dependency_pkg");
    const rootProject = project(root);
    const dependencies = path.join(root, "dependencies.yml");
    const packages = path.join(root, "packages.yml");
    await writeFile(dependencies, "packages:\n  - local: ./source_pkg\n");
    const first = await installProjectPackages(rootProject);
    assert.equal(first.count, 1);
    assert.match(await readFile(path.join(root, "dbt_packages", "dependency_pkg", "dbt_project.yml"), "utf8"), /dependency_pkg/);
    await writeFile(packages, "packages: []\n");
    assert.equal((await installProjectPackages(rootProject, { lockOnly: true })).count, 1);
    await writeFile(packages, "packages:\n  - local: ./source_pkg\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_PACKAGE_CONFIG" });
    await writeFile(packages, "packages: [\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_PACKAGE_YAML", filePath: packages });
  });
});

test("reports invalid local packages and transitive dependency definitions", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    const packageRoot = path.join(root, "local_package");
    await mkdir(packageRoot);
    await writeFile(path.join(root, "packages.yml"), "packages:\n  - local: ./local_package\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_DBT_PACKAGE" });
    await writeFile(path.join(packageRoot, "dbt_project.yml"), "name: Invalid-Name\nversion: 1\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_DBT_PACKAGE" });
    await writeFile(path.join(packageRoot, "dbt_project.yml"), "name: local_package\nversion: 1\n");
    await writeFile(path.join(packageRoot, "packages.yml"), "packages: [\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_PACKAGE_YAML" });
    await writeFile(path.join(packageRoot, "packages.yml"), "packages:\n  - local: ../first\n");
    await writeFile(path.join(packageRoot, "dependencies.yml"), "packages:\n  - local: ../second\n");
    await assert.rejects(installProjectPackages(rootProject), { code: "INVALID_PACKAGE_CONFIG" });
  });
});

test("validates nested package definitions and creates a package file when adding the first dependency", async () => {
  await withDirectory(async (root) => {
    await writeProject(root, "root_project", { "packages.yml": "packages:\n  - local: ./outer\n" });
    await writeProject(path.join(root, "outer"), "outer", {
      "packages.yml": "packages:\n  - local: ../first\n",
      "dependencies.yml": "packages:\n  - local: ../second\n",
    });
    await assert.rejects(installProjectPackages(project(root)), { code: "INVALID_PACKAGE_CONFIG" });
  });

  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source"), "source_pkg");
    const result = await installProjectPackages(project(root), {
      addPackages: ["./source"],
      packageSource: "local",
      lockOnly: true,
    });
    assert.equal(result.count, 1);
    assert.match(await readFile(path.join(root, "packages.yml"), "utf8"), /local: \.\/source/);
  });
});

test("reports a tarball download connection failure", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("offline");
  });
  await withDirectory(async (root) => {
    await writeFile(path.join(root, "packages.yml"), "packages:\n  - tarball: https://packages.example.test/package.tgz\n");
    await assert.rejects(installProjectPackages(project(root)), (error) => error.code === "PACKAGE_FETCH_FAILED" && /offline/.test(error.message));
  });
});

test("preserves non-Error network failures for registry and archive downloads", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw "network unavailable";
  });
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "local"), "local_pkg");
    const file = path.join(root, "packages.yml");
    await writeFile(file, "packages:\n  - package: org/pkg\n    version: '^1.0.0'\n");
    await assert.rejects(
      installProjectPackages(project(root), { addPackages: ["./local"], packageSource: "local", lockOnly: true }),
      (error) => error.code === "PACKAGE_FETCH_FAILED" && error.cause === "network unavailable" && /Could not connect.*network unavailable/.test(error.message),
    );
    assert.deepEqual(parse(await readFile(file, "utf8")).packages, [{ package: "org/pkg", version: "^1.0.0" }, { local: "./local" }]);

    await writeFile(file, "packages:\n  - tarball: https://packages.example.test/pkg.tgz\n");
    await assert.rejects(
      installProjectPackages(project(root), { lockOnly: true }),
      (error) =>
        error.code === "PACKAGE_FETCH_FAILED" && error.cause === "network unavailable" && /Could not download.*network unavailable/.test(error.message),
    );
  });
});

test("adds and updates Git package revisions without duplicating the source", async () => {
  await withDirectory(async (root) => {
    const repository = path.join(root, "repository");
    await writeProject(repository, "git_pkg");
    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: repository });
    await execFile("git", ["config", "user.email", "dbt-package@example.test"], { cwd: repository });
    await execFile("git", ["config", "user.name", "package test"], { cwd: repository });
    await execFile("git", ["add", "."], { cwd: repository });
    await execFile("git", ["commit", "--quiet", "-m", "chore: initial package"], { cwd: repository });
    const rootProject = project(path.join(root, "project"));
    await mkdir(rootProject.root);
    const options = { packageSource: "git", lockOnly: true };
    await installProjectPackages(rootProject, { ...options, addPackages: [repository + "@main"] });
    const file = path.join(rootProject.root, "packages.yml");
    assert.match(await readFile(file, "utf8"), /revision: main/);
    await installProjectPackages(rootProject, { ...options, addPackages: [repository] });
    const updated = await readFile(file, "utf8");
    assert.doesNotMatch(updated, /revision:/);
    assert.equal((updated.match(/git:/g) ?? []).length, 1);
  });
});

test("validates package files before adding entries and preserves dependency files", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    const options = { addPackages: ["source_pkg"], packageSource: "local", lockOnly: true };
    const packages = path.join(root, "packages.yml");
    for (const source of ["packages: [\n", "a scalar\n", "- local: other\n", "packages: wrong\n", "packages: {}\n"]) {
      await writeFile(packages, source);
      await assert.rejects(installProjectPackages(rootProject, options), { code: "INVALID_PACKAGE_YAML" });
      assert.equal(await readFile(packages, "utf8"), source);
    }
    await rm(packages);
    await writeProject(path.join(root, "source_pkg"), "source_pkg");
    const dependencies = path.join(root, "dependencies.yml");
    await writeFile(dependencies, "# Local dependencies\npackages: []\n");
    await installProjectPackages(rootProject, options);
    const updated = await readFile(dependencies, "utf8");
    assert.match(updated, /Local dependencies/);
    assert.match(updated, /local: source_pkg/);
    await assert.rejects(readFile(packages, "utf8"), { code: "ENOENT" });
    for (const value of ["org/pkg", "org/pkg@", "@1"]) {
      await assert.rejects(installProjectPackages(rootProject, { addPackages: [value], packageSource: "package", lockOnly: true }), {
        code: "INVALID_PACKAGE_SPEC",
      });
    }
  });
});

test("adds the first package to an existing file without a packages key", async () => {
  await withDirectory(async (root) => {
    await writeProject(path.join(root, "source_pkg"), "source_pkg");
    const file = path.join(root, "packages.yml");
    await writeFile(file, "# Local dependencies\n");
    await installProjectPackages(project(root), { addPackages: ["source_pkg"], packageSource: "local", lockOnly: true });
    const source = await readFile(file, "utf8");
    assert.match(source, /Local dependencies/);
    assert.deepEqual(parse(source).packages, [{ local: "source_pkg" }]);
  });
});

test("reports unreadable package definition paths", async () => {
  await withDirectory(async (root) => {
    const options = { addPackages: ["source_pkg"], packageSource: "local", lockOnly: true };
    for (const name of ["packages.yml", "dependencies.yml"]) {
      const file = path.join(root, name);
      await mkdir(file);
      await assert.rejects(installProjectPackages(project(root), options), (error) => ["EISDIR", "EACCES", "EPERM"].includes(error.code));
      await rm(file, { recursive: true });
    }
    await assert.rejects(readFile(path.join(root, "package-lock.yml")), { code: "ENOENT" });
  });
});

test("adds and updates Hub package versions without duplicating entries", async () => {
  await withDirectory(async (root) => {
    const archive = await makeTarball(root, "hub-archive", "example_pkg");
    const rootProject = project(path.join(root, "project"));
    await mkdir(rootProject.root);
    const previousHub = process.env.DBT_ENGINE_PACKAGE_HUB_URL;
    const originalFetch = globalThis.fetch;
    process.env.DBT_ENGINE_PACKAGE_HUB_URL = "https://hub.example.test";
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/api/v1/demo/example.json")) {
        return new Response(
          JSON.stringify({
            versions: Object.fromEntries(
              ["1.0.0", "2.0.0"].map((version) => [
                version,
                { name: "example_pkg", downloads: { tarball: `https://packages.example.test/${version}.tgz`, sha1: archive.sha1 } },
              ]),
            ),
          }),
        );
      }
      if (/\/\d+\.0\.0\.tgz$/.test(String(url))) return new Response(archive.bytes);
      throw new Error(`Unexpected request: ${url}`);
    };
    try {
      const options = { packageSource: "package", lockOnly: true };
      await installProjectPackages(rootProject, { ...options, addPackages: ["demo/example@1.0.0"] });
      await installProjectPackages(rootProject, { ...options, addPackages: ["demo/example@2.0.0", "demo/example@2.0.0"] });
      const definitions = await readFile(path.join(rootProject.root, "packages.yml"), "utf8");
      assert.equal((definitions.match(/package: demo\/example/g) ?? []).length, 1);
      assert.match(definitions, /version: 2\.0\.0/);
      assert.match(await readFile(path.join(rootProject.root, "package-lock.yml"), "utf8"), /version: 2\.0\.0/);
      await rm(path.join(rootProject.root, "packages.yml"));
      const restored = await installProjectPackages(rootProject);
      assert.equal(restored.count, 1);
      assert.equal(restored.installed, true);
      assert.match(await readFile(path.join(rootProject.root, "dbt_packages", "example_pkg", "dbt_project.yml"), "utf8"), /name: example_pkg/);
    } finally {
      globalThis.fetch = originalFetch;
      if (previousHub === undefined) delete process.env.DBT_ENGINE_PACKAGE_HUB_URL;
      else process.env.DBT_ENGINE_PACKAGE_HUB_URL = previousHub;
    }
  });
});

test("downloads GitHub archives for HTTPS, SSH and scp repository URLs", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  });

  await withDirectory(async (root) => {
    const archive = await makeTarball(root, "github-archive", "archive_pkg", { "models/orders.sql": "select 1\n" });
    const revision = "a".repeat(40);
    const urls = [
      ["https://github.com/demo/repository.git", undefined],
      ["https://token%2Dvalue@github.com/demo/repository.git", "Bearer token-value"],
      ["ssh://git@github.com/demo/repository.git", undefined],
      ["git@github.com:demo/repository.git", undefined],
    ];
    for (const [index, [url, authorization]] of urls.entries()) {
      const projectRoot = path.join(root, `project-${index}`);
      await writeProject(projectRoot, "root_project", { "packages.yml": `packages:\n  - git: ${url}\n    revision: ${revision}\n` });
      const requests = [];
      globalThis.fetch = async (request, options) => {
        requests.push({ url: String(request), authorization: options?.headers?.authorization });
        return new Response(archive.bytes);
      };
      const result = await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=on"]), () => installProjectPackages(project(projectRoot)));
      assert.equal(result.count, 1);
      assert.deepEqual(requests, [{ url: `https://github.com/demo/repository/archive/${revision}.tar.gz`, authorization }]);
      assert.equal(await readFile(path.join(projectRoot, "dbt_packages", "archive_pkg", "models", "orders.sql"), "utf8"), "select 1\n");
      assert.doesNotMatch(await readFile(result.lockPath, "utf8"), /token%2Dvalue|token-value/);
    }
  });
});

test("falls back to Git for other repository hosts and paths", { skip: process.platform === "win32" }, async (t) => {
  const originalPath = process.env.PATH;
  const originalSource = process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalSource === undefined) delete process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE;
    else process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE = originalSource;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected archive request");
  });

  await withDirectory(async (root) => {
    const source = path.join(root, "source");
    await writeProject(source, "fallback_pkg");
    const bin = path.join(root, "bin");
    await mkdir(bin);
    await writeFile(
      path.join(bin, "git"),
      [
        "#!/bin/sh",
        'if [ "$1" = clone ]; then',
        "  for destination do :; done",
        '  mkdir -p "$destination"',
        '  cp -R "$DBT_TYPESCRIPT_TEST_GIT_SOURCE"/. "$destination"/',
        'elif [ "$1" = rev-parse ]; then',
        "  printf '%040d\\n' 1",
        "fi",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    process.env.DBT_TYPESCRIPT_TEST_GIT_SOURCE = source;
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
    const definitions = [
      "git: https://git.example.test/demo/repository.git",
      "git: git@other.example.test:demo/repository.git",
      "git: https://github.com/demo/repository/extra.git",
      "git: https://github.com/demo/repository%20name.git",
      "private: demo/repository\n    provider: gitlab",
      "private: demo/repository/extra\n    provider: github",
    ];
    for (const [index, definition] of definitions.entries()) {
      const projectRoot = path.join(root, `project-${index}`);
      await writeProject(projectRoot, "root_project", { "packages.yml": `packages:\n  - ${definition}\n    revision: main\n` });
      const result = await withFeatureFlagSnapshot(new FeatureFlagSnapshot(["git_deps_fast_path=on"]), () =>
        installProjectPackages(project(projectRoot), { lockOnly: true }),
      );
      assert.equal(result.count, 1, definition);
      assert.match(await readFile(result.lockPath, "utf8"), /name: fallback_pkg/);
    }
    assert.equal(fetch.mock.callCount(), 0);
  });
});
