import assert from "node:assert/strict";
import fsPromises, { mkdir, readFile, readdir, rm, symlink, writeFile, mkdtemp } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installProjectSkills, loadInstalledSkillProjects, removeManagedProjectSkills, skillOutputDirectories } from "../dist/project/skills.js";

async function withDirectory(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-skills-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function project(root, name = "root_project", values = {}) {
  return {
    root,
    configPath: path.join(root, "dbt_project.yml"),
    config: {
      name,
      vars: {},
      packagesInstallPath: "dbt_packages",
      skillPaths: ["skills"],
      raw: { flags: {}, ...values },
    },
  };
}

async function skill(root, directory, name, body = "Skill body\n", metadata = "") {
  const skillDirectory = path.join(root, directory);
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(path.join(skillDirectory, "SKILL.md"), "---\nname: " + name + "\ndescription: A useful " + name + " skill\n" + metadata + "---\n" + body);
  return skillDirectory;
}

async function captureLogs(run) {
  const oldLog = console.log;
  const logs = [];
  console.log = (...values) => logs.push(values.join(" "));
  try {
    return { result: await run(), logs };
  } finally {
    console.log = oldLog;
  }
}

test("warns and leaves skills untouched when no provider is configured", async (t) => {
  await withDirectory(async (root) => {
    const previous = process.env.DBT_ENGINE_AI_PROVIDER;
    delete process.env.DBT_ENGINE_AI_PROVIDER;
    const warnings = [];
    t.mock.method(console, "warn", (message) => warnings.push(message));
    try {
      await skill(root, "skills/review", "review");
      assert.equal(await installProjectSkills(project(root), []), 0);
      assert.ok(warnings.some((message) => message.includes("AiProviderUnset") && message.includes("1 skill")));
      for (const output of skillOutputDirectories(project(root))) await assert.rejects(readdir(output), { code: "ENOENT" });
    } finally {
      if (previous === undefined) delete process.env.DBT_ENGINE_AI_PROVIDER;
      else process.env.DBT_ENGINE_AI_PROVIDER = previous;
    }
  });
});

test("discovers project and package skills, installs provider copies, refreshes content, and removes managed outputs", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    const packageRoot = path.join(root, "dbt_packages", "analytics_pkg");
    const packageProject = project(packageRoot, "analytics_pkg");
    await skill(root, "skills/root_skill", "root_skill", "Root skill body\n", "metadata:\n  custom: kept\n");
    await skill(root, "skills/nested/child_skill", "child_skill", "Nested skill body\n");
    await skill(packageRoot, "skills/package_skill", "package_skill", "Package skill body\n");
    await writeFile(path.join(root, "skills", "root_skill", "guide.md"), "supporting guide\n");
    await writeFile(path.join(root, "skills", "root_skill", "ignored.tmp"), "ignored by dbtignore\n");
    await writeFile(path.join(root, ".dbtignore"), "skills/root_skill/ignored.tmp\nskills/ignored/**\n");
    await skill(root, "skills/ignored/not_installed", "not_installed");
    await skill(root, "skills/node_modules/not_installed", "not_installed");
    await skill(root, "skills/.agents/skills/old_skill", "old_skill");

    const installed = await captureLogs(() => installProjectSkills(rootProject, [rootProject, packageProject], "openai,cursor,claude,claude"));
    assert.equal(installed.result, 6);
    assert.equal(installed.logs.length, 6);
    for (const outputDirectory of [".agents/skills", ".claude/skills"]) {
      for (const skillName of ["root_skill", "child_skill", "package_skill"]) {
        const target = path.join(root, outputDirectory, skillName);
        const contents = await readFile(path.join(target, "SKILL.md"), "utf8");
        assert.match(contents, /dbt\.managed_by: dbt/);
        assert.match(contents, /dbt\.source_hash: sha256:[a-f0-9]{64}/);
      }
    }
    assert.match(await readFile(path.join(root, ".agents/skills/package_skill/SKILL.md"), "utf8"), /dbt\.source: package/);
    assert.match(await readFile(path.join(root, ".agents/skills/root_skill/SKILL.md"), "utf8"), /custom: kept/);
    assert.equal(await readFile(path.join(root, ".agents/skills/root_skill/guide.md"), "utf8"), "supporting guide\n");
    await assert.rejects(readFile(path.join(root, ".agents/skills/root_skill/ignored.tmp"), "utf8"), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(root, ".agents/skills/old_skill/SKILL.md"), "utf8"), { code: "ENOENT" });

    const installedAt = (await readFile(path.join(root, ".agents/skills/root_skill/SKILL.md"), "utf8")).match(/dbt\.installed_at: (.+)/)?.[1];
    const second = await captureLogs(() => installProjectSkills(rootProject, [packageProject], "openai,cursor,claude,claude"));
    assert.equal(second.result, 0);
    assert.deepEqual(second.logs, []);
    assert.equal((await readFile(path.join(root, ".agents/skills/root_skill/SKILL.md"), "utf8")).match(/dbt\.installed_at: (.+)/)?.[1], installedAt);

    await writeFile(path.join(root, "skills/root_skill/guide.md"), "updated guide\n");
    const refreshed = await captureLogs(() => installProjectSkills(rootProject, [packageProject], "openai,cursor,claude"));
    assert.equal(refreshed.result, 2);
    assert.equal((await removeManagedProjectSkills(rootProject)).length, 6);
    assert.deepEqual(skillOutputDirectories(rootProject), [path.join(root, ".agents/skills"), path.join(root, ".claude/skills")]);
    await assert.rejects(readFile(path.join(root, ".agents/skills/root_skill/SKILL.md"), "utf8"), { code: "ENOENT" });
  });
});

test("honors enablement and provider precedence and handles projects without skills", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root, "root_project", { flags: { ai_provider: ["wizard", "claude"] } });
    await skill(root, "skills/root_off", "root_off");
    await skill(root, "skills/root_on", "root_on");
    const packageRoot = path.join(root, "dbt_packages", "analytics_pkg");
    const packageProject = project(packageRoot, "analytics_pkg", { skills: { package_off: { "+enabled": false } } });
    await skill(packageRoot, "skills/package_off", "package_off");
    await skill(packageRoot, "skills/package_on", "package_on");
    rootProject.config.raw.skills = {
      root_off: { "+enabled": false },
      analytics_pkg: { package_on: { "+enabled": false } },
    };
    const result = await captureLogs(() => installProjectSkills(rootProject, [rootProject, packageProject]));
    assert.equal(result.result, 2);
    await assert.rejects(readFile(path.join(root, ".agents/skills/root_off/SKILL.md"), "utf8"), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(root, ".agents/skills/package_off/SKILL.md"), "utf8"), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(root, ".agents/skills/package_on/SKILL.md"), "utf8"), { code: "ENOENT" });
  });

  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/skill", "skill");
    const oldProvider = process.env.DBT_ENGINE_AI_PROVIDER;
    process.env.DBT_ENGINE_AI_PROVIDER = "cursor,gemini";
    try {
      assert.equal(await installProjectSkills(rootProject, [], " CLAUDE, claude "), 1);
      assert.equal(await installProjectSkills(rootProject, []), 1);
      assert.equal(await readFile(path.join(root, ".agents/skills/skill/SKILL.md"), "utf8").then((text) => text.includes("dbt.managed_by")), true);
    } finally {
      if (oldProvider === undefined) delete process.env.DBT_ENGINE_AI_PROVIDER;
      else process.env.DBT_ENGINE_AI_PROVIDER = oldProvider;
    }
  });

  await withDirectory(async (root) => {
    const rootProject = project(root);
    assert.equal(await installProjectSkills(rootProject, [], "openai"), 0);
  });
});

test("skips invalid skills with warnings and rejects invalid project paths and provider values", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/good", "good");
    await mkdir(path.join(root, "skills/wrong_name"), { recursive: true });
    await writeFile(path.join(root, "skills/wrong_name/SKILL.md"), "---\nname: another_name\ndescription: mismatch\n---\nBody\n");
    await mkdir(path.join(root, "skills/missing_description"), { recursive: true });
    await writeFile(path.join(root, "skills/missing_description/SKILL.md"), "---\nname: missing_description\ndescription: ''\n---\nBody\n");
    const warnings = [];
    const oldWarn = console.warn;
    console.warn = (...values) => warnings.push(values.join(" "));
    try {
      assert.equal(await installProjectSkills(rootProject, [], "gemini"), 1);
    } finally {
      console.warn = oldWarn;
    }
    assert.ok(warnings.some((message) => message.includes("frontmatter name must match")));
    assert.ok(warnings.some((message) => message.includes("description must be a non-empty string")));
  });

  const cases = [
    {
      configure: (value) => {
        value.config.raw.skills = [];
      },
      code: "INVALID_PROJECT_CONFIG",
    },
    {
      configure: (value) => {
        value.config.raw.flags.ai_provider = "unknown";
      },
      code: "INVALID_AI_PROVIDER",
    },
    { provider: "", code: "INVALID_AI_PROVIDER" },
    { provider: "cursor,unknown", code: "INVALID_AI_PROVIDER" },
    {
      configure: (value) => {
        value.config.skillPaths = ["."];
      },
      code: "INVALID_PROJECT_CONFIG",
    },
    {
      configure: (value) => {
        value.config.skillPaths = ["../outside"];
      },
      code: "INVALID_PROJECT_CONFIG",
    },
    {
      configure: (value, root) => {
        value.config.skillPaths = [path.join(root, "skills")];
      },
      code: "INVALID_PROJECT_CONFIG",
    },
    {
      configure: async (value, root) => {
        await symlink(path.join(root, "skills"), path.join(root, "linked-skills"));
        value.config.skillPaths = ["linked-skills"];
      },
      code: "INVALID_PROJECT_CONFIG",
    },
    {
      configure: async (value, root) => {
        await writeFile(path.join(root, "skills-file"), "file\n");
        value.config.skillPaths = ["skills-file"];
      },
      code: "INVALID_PROJECT_CONFIG",
    },
  ];
  for (const scenario of cases) {
    await withDirectory(async (root) => {
      const rootProject = project(root);
      await skill(root, "skills/skill", "skill");
      await scenario.configure?.(rootProject, root);
      await assert.rejects(installProjectSkills(rootProject, [], scenario.provider), { code: scenario.code });
    });
  }
});

test("protects duplicate and symlinked outputs, removes only managed skill files, and loads installed packages", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    const packageRoot = path.join(root, "dbt_packages", "package");
    const packageProject = project(packageRoot, "package");
    await skill(root, "skills/shared", "shared");
    await skill(packageRoot, "skills/shared", "shared");
    await assert.rejects(installProjectSkills(rootProject, [rootProject, packageProject], "openai"), { code: "DUPLICATE_SKILL_NAME" });
  });

  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/skill", "skill");
    await mkdir(path.join(root, "outside"), { recursive: true });
    await symlink(path.join(root, "outside"), path.join(root, ".agents"));
    await assert.rejects(installProjectSkills(rootProject, [], "openai"), { code: "SKILL_INSTALL_CONFLICT" });
    assert.deepEqual(await removeManagedProjectSkills(rootProject), []);
  });

  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/managed", "managed");
    const userSkill = path.join(root, ".claude/skills/user_skill");
    await mkdir(userSkill, { recursive: true });
    await writeFile(path.join(userSkill, "SKILL.md"), "---\nname: user_skill\ndescription: User skill\n---\nMine\n");
    await mkdir(path.join(root, "dbt_packages/good_package"), { recursive: true });
    await writeFile(path.join(root, "dbt_packages/good_package/dbt_project.yml"), "name: good_package\nversion: 1.0.0\n");
    await mkdir(path.join(root, "dbt_packages/.hidden"), { recursive: true });
    await mkdir(path.join(root, "dbt_packages/not_a_project"), { recursive: true });
    await writeFile(path.join(root, "dbt_packages/not_a_project/notes.txt"), "skip\n");
    const projects = await loadInstalledSkillProjects(rootProject);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].config.name, "good_package");
    await installProjectSkills(rootProject, [], "claude");
    assert.deepEqual(await removeManagedProjectSkills(rootProject), [".claude/skills/managed"]);
    assert.match(await readFile(path.join(userSkill, "SKILL.md"), "utf8"), /Mine/);
  });

  await withDirectory(async (root) => {
    const rootProject = project(root);
    assert.deepEqual(await loadInstalledSkillProjects(rootProject), []);
    await mkdir(path.join(root, "outside"), { recursive: true });
    await symlink(path.join(root, "outside"), path.join(root, ".agents"));
    assert.deepEqual(await removeManagedProjectSkills(rootProject), []);
  });
});

test("skips malformed skill frontmatter and preserves unmanaged output directories", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (...values) => warnings.push(values.join(" ")));
  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/valid", "valid");
    for (const [name, content] of [
      ["no_header", "A skill without frontmatter"],
      ["list_header", "---\n- one\n- two\n---\nBody"],
      ["duplicate_header", "---\nname: duplicate_header\nname: duplicate_header\n---\nBody"],
      ["invalid_metadata", "---\nname: invalid_metadata\ndescription: A skill\nmetadata: [one, two]\n---\nBody"],
    ]) {
      const directory = path.join(root, "skills", name);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "SKILL.md"), content);
    }
    assert.equal(await installProjectSkills(rootProject, [], "claude"), 1);
    assert.equal(warnings.length, 4);
    const unmanaged = path.join(root, ".claude", "skills", "unmanaged");
    await mkdir(unmanaged);
    await writeFile(path.join(unmanaged, "SKILL.md"), "Unmanaged content");
    assert.deepEqual(await removeManagedProjectSkills(rootProject), [".claude/skills/valid"]);
    assert.equal(await readFile(path.join(unmanaged, "SKILL.md"), "utf8"), "Unmanaged content");
  });
});

test("validates skill settings and preserves conflicting output files", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/report", "report");
    for (const settings of [{ "+enabled": "false" }, { root_project: [] }, { root_project: { report: false } }, { report: { "+enabled": 1 } }]) {
      rootProject.config.raw.skills = settings;
      await assert.rejects(installProjectSkills(rootProject, [], "claude"), { code: "INVALID_PROJECT_CONFIG" });
    }
    rootProject.config.raw.skills = {};
    const destination = path.join(root, ".claude/skills/report");
    await mkdir(destination, { recursive: true });
    const output = path.join(destination, "SKILL.md");
    const original = "---\nname: report\ndescription: User content\n---\nKeep this content\n";
    await writeFile(output, original);
    await assert.rejects(installProjectSkills(rootProject, [], "claude"), { code: "SKILL_INSTALL_CONFLICT" });
    assert.equal(await readFile(output, "utf8"), original);
    assert.deepEqual(await removeManagedProjectSkills(rootProject), []);
  });
});

test("resolves skill enablement across root and package settings", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    const packageRoot = path.join(root, "dbt_packages", "analytics");
    const packageProject = project(packageRoot, "analytics");
    await skill(packageRoot, "skills/report", "report");
    const priorities = [
      [rootProject, "analytics", "report"],
      [rootProject, "analytics"],
      [rootProject, "report"],
      [rootProject],
      [packageProject, "analytics", "report"],
      [packageProject, "analytics"],
      [packageProject, "report"],
      [packageProject],
    ];
    for (let priority = 0; priority < priorities.length; priority++) {
      for (const enabled of [false, true]) {
        rootProject.config.raw.skills = {};
        packageProject.config.raw.skills = {};
        for (let index = priority; index < priorities.length; index++) {
          const [owner, ...keys] = priorities[index];
          let settings = owner.config.raw.skills;
          for (const key of keys) settings = settings[key] ??= {};
          settings["+enabled"] = index === priority ? enabled : !enabled;
        }
        const installed = await captureLogs(() => installProjectSkills(rootProject, [packageProject], "claude"));
        assert.equal(installed.result, enabled ? 1 : 0, `priority ${priority}, enabled ${enabled}`);
        assert.equal((await removeManagedProjectSkills(rootProject)).length, enabled ? 1 : 0);
      }
    }
  });
});

test("restores the previous skill or reports its backup when promotion fails", async (t) => {
  for (const restoreFails of [false, true]) {
    await withDirectory(async (root) => {
      const rootProject = project(root);
      const source = await skill(root, "skills/report", "report", "Original body\n");
      await captureLogs(() => installProjectSkills(rootProject, [], "claude"));
      const destination = path.join(root, ".claude/skills/report");
      const previous = await readFile(path.join(destination, "SKILL.md"), "utf8");
      await writeFile(path.join(source, "SKILL.md"), "---\nname: report\ndescription: Updated\n---\nNew body\n");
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
        await assert.rejects(installProjectSkills(rootProject, [], "claude"), (error) => {
          if (!restoreFails) return error === promotionError;
          assert.equal(error.code, "SKILL_INSTALL_RESTORE_FAILED");
          assert.deepEqual(error.cause.errors, [promotionError, restorationError]);
          assert.ok(error.message.includes(backup));
          return true;
        });
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.ok(backup);
      assert.equal(await readFile(path.join(restoreFails ? backup : destination, "SKILL.md"), "utf8"), previous);
      assert.equal((await readdir(path.dirname(destination))).length, 1);
    });
  }
});

test("copies nested skill files while ignoring links and reports invalid package directories", async () => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    const source = await skill(root, "skills/report", "report");
    await mkdir(path.join(source, "examples"));
    await writeFile(path.join(source, "examples", "query.sql"), "select 1");
    await writeFile(path.join(root, "private.txt"), "local only");
    await symlink(path.join(root, "private.txt"), path.join(source, "linked.txt"));
    await symlink(path.join(source, "examples"), path.join(source, "linked-directory"));
    await installProjectSkills(rootProject, [], "openai");
    const installed = path.join(root, ".agents/skills/report");
    assert.equal(await readFile(path.join(installed, "examples/query.sql"), "utf8"), "select 1");
    for (const name of ["linked.txt", "linked-directory"]) {
      await assert.rejects(readFile(path.join(installed, name)), { code: "ENOENT" });
    }
    await writeFile(path.join(root, "private.txt"), "changed");
    assert.equal(await installProjectSkills(rootProject, [], "openai"), 0);
    await writeFile(path.join(root, "dbt_packages"), "not a directory");
    await assert.rejects(loadInstalledSkillProjects(rootProject), { code: "ENOTDIR" });
  });
});

test("propagates filesystem errors when inspecting skill and package directories", async (t) => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/report", "report");
    const denied = Object.assign(new Error("access denied"), { code: "EACCES" });
    const originalLstat = fsPromises.lstat;
    const originalReaddir = fsPromises.readdir;
    const lstatMock = t.mock.method(fsPromises, "lstat", async (file, ...options) => {
      if ([path.join(root, "skills"), path.dirname(skillOutputDirectories(rootProject)[0])].includes(String(file))) throw denied;
      return originalLstat(file, ...options);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(installProjectSkills(rootProject, [], "claude"), (error) => error === denied);
      await assert.rejects(removeManagedProjectSkills(rootProject), (error) => error === denied);
    } finally {
      lstatMock.mock.restore();
      syncBuiltinESMExports();
    }
    const readdirMock = t.mock.method(fsPromises, "readdir", async (file, ...options) => {
      if (String(file) === path.join(root, "dbt_packages")) throw denied;
      return originalReaddir(file, ...options);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(loadInstalledSkillProjects(rootProject), (error) => error === denied);
    } finally {
      readdirMock.mock.restore();
      syncBuiltinESMExports();
    }
    const destination = path.join(root, ".claude/skills/report");
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, "User content");
    await assert.rejects(installProjectSkills(rootProject, [], "claude"), { code: "SKILL_INSTALL_CONFLICT" });
    assert.equal(await readFile(destination, "utf8"), "User content");
  });
});

test("handles skill directories disappearing during discovery and reports access errors", async (t) => {
  await withDirectory(async (root) => {
    const rootProject = project(root);
    await skill(root, "skills/report", "report");
    const originalReaddir = fsPromises.readdir;
    for (const code of ["ENOENT", "EACCES"]) {
      const failure = Object.assign(new Error(code), { code });
      const readdirMock = t.mock.method(fsPromises, "readdir", async (directory, ...options) => {
        if (String(directory) === path.join(root, "skills")) throw failure;
        return originalReaddir(directory, ...options);
      });
      syncBuiltinESMExports();
      try {
        if (code === "ENOENT") assert.equal(await installProjectSkills(rootProject, [], "claude"), 0);
        else await assert.rejects(installProjectSkills(rootProject, [], "claude"), (error) => error === failure);
      } finally {
        readdirMock.mock.restore();
        syncBuiltinESMExports();
      }
    }
  });
});
