import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PassThrough } from "node:stream";
import { parse } from "yaml";
import { ADBC_ADAPTER_TYPES } from "../dist/adapter/registry.js";
import { runInitCommand } from "../dist/cli/init.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-init-command-"));
  const project = path.join(root, "project");
  const profiles = path.join(root, "profiles");
  const args = (positional = [], extra = {}) => ({ positional, profilesDirectory: profiles, ...extra });
  try {
    await run({ root, project, profiles, args });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("creates a project and reuses its profile without overwriting it", async (t) =>
  fixture(async ({ project, profiles, args }) => {
    for (const method of ["log", "warn"]) t.mock.method(console, method, () => {});
    await runInitCommand(args(["analytics"]), project);
    const config = parse(await readFile(path.join(project, "dbt_project.yml"), "utf8"));
    assert.equal(config.name, "analytics");
    const profilePath = path.join(profiles, "profiles.yml");
    const original = await readFile(profilePath, "utf8");
    assert.equal(parse(original).analytics.outputs.dev.type, "duckdb");
    await runInitCommand(args(), project);
    assert.equal(await readFile(profilePath, "utf8"), original);
    await assert.rejects(runInitCommand(args(["analytics"]), project), (error) => error.code === "PROJECT_EXISTS");
    await assert.rejects(runInitCommand(args([], { profileName: "other" }), project), (error) => error.code === "CLI_USAGE");
  }));

test("preserves existing gitignore entries while adding missing project paths", async (t) =>
  fixture(async ({ project, args }) => {
    t.mock.method(console, "log", () => {});
    await mkdir(project);
    const ignorePath = path.join(project, ".gitignore");
    await writeFile(ignorePath, "# Local files\r\n.env\r\ntarget/\r\ncustom/\r\n");
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    const contents = await readFile(ignorePath, "utf8");
    assert.match(contents, /^# Local files\r\n\.env\r\ntarget\/\r\ncustom\//);
    assert.equal(contents.match(/^\.env$/gm)?.length, 1);
    assert.equal(contents.match(/^target\/$/gm)?.length, 1);
    assert.match(contents, /dbt_packages\/\nlogs\/\n$/);
  }));

test("leaves a complete gitignore unchanged during initialization", async (t) =>
  fixture(async ({ project, args }) => {
    t.mock.method(console, "log", () => {});
    await mkdir(project);
    const ignorePath = path.join(project, ".gitignore");
    const contents = "# Existing\n.env\ntarget/\ndbt_packages/\nlogs/\n";
    await writeFile(ignorePath, contents);
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    assert.equal(await readFile(ignorePath, "utf8"), contents);
  }));

test("builds a profile from typed defaults in a project template", async (t) =>
  fixture(async ({ project, profiles, args }) => {
    t.mock.method(console, "log", () => {});
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    await writeFile(
      path.join(project, "profile_template.yml"),
      [
        "fixed: {type: duckdb, target: local}",
        "prompts:",
        "  path: {type: string, default: warehouse.duckdb}",
        "  threads: {type: int, default: 4}",
        "  ratio: {type: float, default: 1.5}",
        "  read_only: {type: bool, default: false}",
        "  _fixed_schema: main",
      ].join("\n"),
    );
    await runInitCommand(args(), project);
    const profile = parse(await readFile(path.join(profiles, "profiles.yml"), "utf8")).analytics;
    assert.equal(profile.target, "local");
    assert.deepEqual(profile.outputs.local, { type: "duckdb", path: "warehouse.duckdb", threads: 4, ratio: 1.5, read_only: false, schema: "main" });
  }));

test("validates init arguments and falls back from invalid project templates", async (t) =>
  fixture(async ({ project, profiles, args }) => {
    const warnings = [];
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", (message) => warnings.push(message));
    await assert.rejects(runInitCommand(args(["a", "b"]), project), (error) => error.code === "CLI_USAGE");
    await assert.rejects(runInitCommand(args(["Invalid"]), project), (error) => error.code === "INVALID_PROJECT_NAME");
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    await writeFile(path.join(project, "profile_template.yml"), "fixed: {type: duckdb}\nprompts: {threads: {type: int, default: wrong}}\n");
    await runInitCommand(args(), project);
    assert.ok(warnings.some((message) => message.includes("profile_template.yml")));
    assert.equal(parse(await readFile(path.join(profiles, "profiles.yml"), "utf8")).analytics.outputs.dev.type, "duckdb");
  }));

test("preserves other profiles and rejects a missing explicit profile", async (t) =>
  fixture(async ({ project, profiles, args }) => {
    t.mock.method(console, "log", () => {});
    await mkdir(profiles);
    await writeFile(path.join(profiles, "profiles.yml"), "other: {target: dev, outputs: {dev: {type: duckdb, path: other.duckdb}}}\n");
    await assert.rejects(runInitCommand(args(["analytics"], { profileName: "missing" }), project), (error) => error.code === "PROFILE_NOT_FOUND");
    await runInitCommand(args(["analytics"]), project);
    const profilesFile = parse(await readFile(path.join(profiles, "profiles.yml"), "utf8"));
    assert.equal(profilesFile.other.outputs.dev.path, "other.duckdb");
    assert.equal(profilesFile.analytics.outputs.dev.type, "duckdb");
  }));

test("uses the environment profile for new projects and honors an explicit override", async (t) =>
  fixture(async ({ root, profiles, args }) => {
    t.mock.method(console, "log", () => {});
    const previous = process.env.DBT_ENGINE_PROFILE;
    process.env.DBT_ENGINE_PROFILE = "  shared  ";
    try {
      await mkdir(profiles);
      await writeFile(
        path.join(profiles, "profiles.yml"),
        "shared: {target: dev, outputs: {dev: {type: duckdb}}}\nother: {target: dev, outputs: {dev: {type: duckdb}}}\n",
      );
      for (const [name, options, expected] of [
        ["first", {}, "shared"],
        ["second", { profileName: "other" }, "other"],
      ]) {
        const project = path.join(root, name);
        assert.equal(await runInitCommand(args([name], options), project), 0);
        assert.equal(parse(await readFile(path.join(project, "dbt_project.yml"), "utf8")).profile, expected);
      }
      process.env.DBT_ENGINE_PROFILE = "missing";
      await assert.rejects(runInitCommand(args(["third"]), path.join(root, "third")), { code: "PROFILE_NOT_FOUND" });
      await assert.rejects(readFile(path.join(root, "third", "dbt_project.yml")), { code: "ENOENT" });
    } finally {
      if (previous === undefined) delete process.env.DBT_ENGINE_PROFILE;
      else process.env.DBT_ENGINE_PROFILE = previous;
    }
  }));

test("collects interactive profile choices and hidden values", async (t) =>
  fixture(async ({ project, profiles, args }) => {
    t.mock.method(console, "log", () => {});
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    await writeFile(
      path.join(project, "profile_template.yml"),
      [
        "fixed: {type: duckdb}",
        "prompts:",
        "  _choose_auth:",
        "    local:",
        "      _fixed_path: local.duckdb",
        "    remote:",
        "      _fixed_path: remote.duckdb",
        "  threads: {type: int, default: 2}",
        "  enabled: {type: bool, default: false}",
        "  token: {type: string, hide_input: true}",
      ].join("\n"),
    );
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => input;
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const answers = [
      ["Selection [1]:", "2"],
      ["threads [2]:", "4"],
      ["enabled [false]:", "yes"],
      ["token:", "secret"],
    ];
    let next = 0;
    const written = [];
    t.mock.method(process.stdout, "write", (chunk, encoding, callback) => {
      const text = String(chunk);
      written.push(text);
      if (answers[next] && text.includes(answers[next][0])) {
        const answer = answers[next++][1];
        setImmediate(() => input.write(answer + "\n"));
      }
      if (typeof encoding === "function") encoding();
      else if (typeof callback === "function") callback();
      return true;
    });
    try {
      await runInitCommand(args(), project);
      const target = parse(await readFile(path.join(profiles, "profiles.yml"), "utf8")).analytics.outputs.dev;
      assert.deepEqual(target, { type: "duckdb", path: "remote.duckdb", threads: 4, enabled: true, token: "secret" });
      assert.equal(next, answers.length);
      assert.ok(!written.join("").includes("secret"));
    } finally {
      t.mock.restoreAll();
      if (stdin) Object.defineProperty(process, "stdin", stdin);
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete process.stdout.isTTY;
      input.destroy();
    }
  }));

test("creates default profiles for each interactive adapter choice", async (t) =>
  fixture(async ({ root, project, args }) => {
    t.mock.method(console, "log", () => {});
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => input;
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    let answer = "";
    t.mock.method(process.stdout, "write", (chunk, encoding, callback) => {
      if (String(chunk).includes("Adapter [1]:")) {
        const selection = answer;
        setImmediate(() => input.write(selection + "\n"));
      }
      if (typeof encoding === "function") encoding();
      else if (typeof callback === "function") callback();
      return true;
    });
    try {
      const adapters = ["duckdb", "postgres", ...ADBC_ADAPTER_TYPES];
      for (const [index, adapter] of adapters.entries()) {
        answer = String(index + 1);
        const profilesDirectory = path.join(root, "profiles-" + index);
        await runInitCommand({ ...args(), profilesDirectory }, project);
        const profile = parse(await readFile(path.join(profilesDirectory, "profiles.yml"), "utf8")).analytics.outputs.dev;
        assert.equal(profile.type, adapter);
        assert.equal(profile.threads, 4);
      }
      answer = "0";
      await assert.rejects(runInitCommand({ ...args(), profilesDirectory: path.join(root, "invalid") }, project), { code: "CLI_USAGE" });
    } finally {
      t.mock.restoreAll();
      if (stdin) Object.defineProperty(process, "stdin", stdin);
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete process.stdout.isTTY;
      input.destroy();
    }
  }));

test("prompts for a project name and accepts the default adapter", async (t) =>
  fixture(async ({ root, profiles, args }) => {
    t.mock.method(console, "log", () => {});
    t.mock.method(process, "cwd", () => root);
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => input;
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const answers = [
      ["Project name:", ""],
      ["Project name:", "analytics"],
      ["Adapter [1]:", ""],
    ];
    let next = 0;
    t.mock.method(process.stdout, "write", (chunk, encoding, callback) => {
      if (answers[next] && String(chunk).includes(answers[next][0])) {
        const answer = answers[next++][1];
        setImmediate(() => input.write(answer + "\n"));
      }
      if (typeof encoding === "function") encoding();
      else if (typeof callback === "function") callback();
      return true;
    });
    try {
      await assert.rejects(runInitCommand(args([], { skipProfileSetup: true })), { code: "CLI_USAGE" });
      await runInitCommand(args());
      const config = parse(await readFile(path.join(root, "analytics", "dbt_project.yml"), "utf8"));
      const profile = parse(await readFile(path.join(profiles, "profiles.yml"), "utf8"));
      assert.equal(config.name, "analytics");
      assert.equal(profile.analytics.outputs.dev.type, "duckdb");
      assert.equal(next, answers.length);
    } finally {
      t.mock.restoreAll();
      if (stdin) Object.defineProperty(process, "stdin", stdin);
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete process.stdout.isTTY;
      input.destroy();
    }
  }));

test("falls back for malformed profile templates and validates collected values", async (t) =>
  fixture(async ({ root, project, args }) => {
    const warnings = [];
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", (message) => warnings.push(String(message)));
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    const invalid = [
      "fixed: [duckdb]",
      "fixed: {type: 1}",
      "fixed: {type: duckdb, target: ''}",
      "unknown: true",
      "prompts: []",
      "prompts: {_choose_auth: {}}",
      "prompts: {_fixed_: value}",
      "prompts: {path: {type: integer}}",
      "prompts: {path: {hint: 12}}",
      "prompts: {path: {hide_input: yes}}",
      "prompts: {path: {extra: true}}",
      "prompts: [",
    ];
    for (const [index, template] of invalid.entries()) {
      const profilesDirectory = path.join(root, "profiles-" + index);
      await writeFile(path.join(project, "profile_template.yml"), template);
      const count = warnings.length;
      await runInitCommand(args([], { profilesDirectory }), project);
      assert.equal(warnings.length, count + 1, template);
      const profile = parse(await readFile(path.join(profilesDirectory, "profiles.yml"), "utf8"));
      assert.equal(profile.analytics.outputs.dev.type, "duckdb", template);
    }
    for (const [template, code] of [
      ["fixed: {type: duckdb}\nprompts: {path: {type: string}}", "CLI_USAGE"],
      ["fixed: {type: duckdb}\nprompts: {_choose_auth: {local: {}}}", "CLI_USAGE"],
      ["fixed: {target: dev}", "INVALID_PROFILE_TEMPLATE"],
      ["fixed: {type: duckdb}\nprompts: {_fixed_target: 42}", "INVALID_PROFILE_TEMPLATE"],
    ]) {
      await writeFile(path.join(project, "profile_template.yml"), template);
      await assert.rejects(runInitCommand(args([], { profilesDirectory: path.join(root, "unused") }), project), { code }, template);
    }
  }));

test("reports invalid existing profiles before creating a project", async () =>
  fixture(async ({ project, profiles, args }) => {
    await mkdir(profiles);
    for (const [source, code] of [
      ["[", "INVALID_PROFILE_YAML"],
      ["[one, two]", "INVALID_PROFILE"],
    ]) {
      await writeFile(path.join(profiles, "profiles.yml"), source);
      await assert.rejects(runInitCommand(args(["analytics"], { profileName: "existing" }), project), { code });
    }
  }));

test("confirms profile overwrites for existing and new projects", async (t) =>
  fixture(async ({ root, project, profiles, args }) => {
    t.mock.method(console, "log", () => {});
    await runInitCommand(args(["analytics"]), project);
    const profilePath = path.join(profiles, "profiles.yml");
    const original = await readFile(profilePath, "utf8");
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => input;
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    let answer = "no";
    let prompts = 0;
    t.mock.method(process.stdout, "write", (chunk, encoding, callback) => {
      if (String(chunk).includes("Adapter [1]:")) setImmediate(() => input.write("\n"));
      if (String(chunk).includes("Overwrite it?")) {
        prompts += 1;
        const response = answer;
        setImmediate(() => input.write(response + "\n"));
      }
      if (typeof encoding === "function") encoding();
      else if (typeof callback === "function") callback();
      return true;
    });
    try {
      await runInitCommand(args(), project);
      assert.equal(await readFile(profilePath, "utf8"), original);
      await writeFile(path.join(project, "profile_template.yml"), "fixed: {type: duckdb, path: updated.duckdb}\n");
      answer = "yes";
      await runInitCommand(args(), project);
      assert.equal(parse(await readFile(profilePath, "utf8")).analytics.outputs.dev.path, "updated.duckdb");
      answer = "y";
      const otherProject = path.join(root, "other-project");
      await runInitCommand(args(["analytics"]), otherProject);
      assert.equal(prompts, 3);
      assert.equal(parse(await readFile(profilePath, "utf8")).analytics.outputs.dev.type, "duckdb");
    } finally {
      t.mock.restoreAll();
      if (stdin) Object.defineProperty(process, "stdin", stdin);
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete process.stdout.isTTY;
      input.destroy();
    }
  }));

test("validates interactive values and accepts named choices and inferred types", async (t) =>
  fixture(async ({ root, project, args }) => {
    t.mock.method(console, "log", () => {});
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => input;
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    let answers = [];
    t.mock.method(process.stdout, "write", (chunk, encoding, callback) => {
      if (answers[0] && String(chunk).includes(answers[0][0])) {
        const [, answer] = answers.shift();
        setImmediate(() => input.write(answer + "\n"));
      }
      if (typeof encoding === "function") encoding();
      else if (typeof callback === "function") callback();
      return true;
    });
    try {
      await writeFile(
        path.join(project, "profile_template.yml"),
        [
          "fixed: {type: duckdb}",
          "prompts:",
          "  _choose_auth:",
          "    local: {_fixed_path: local.duckdb}",
          "    remote: {_fixed_path: remote.duckdb}",
          "  threads: {default: 2}",
          "  ratio: {default: 1.5}",
          "  enabled: {default: true}",
          "  label: {type: string, hint: description}",
        ].join("\n"),
      );
      answers = [
        ["Selection [1]:", "remote"],
        ["threads [2]:", "4"],
        ["ratio [1.5]:", "2.75"],
        ["enabled [true]:", "off"],
        ["label (description):", "warehouse"],
      ];
      const profilesDirectory = path.join(root, "profiles-valid");
      await runInitCommand(args([], { profilesDirectory }), project);
      assert.equal(answers.length, 0);
      assert.deepEqual(parse(await readFile(path.join(profilesDirectory, "profiles.yml"), "utf8")).analytics.outputs.dev, {
        type: "duckdb",
        path: "remote.duckdb",
        threads: 4,
        ratio: 2.75,
        enabled: false,
        label: "warehouse",
      });
      for (const [index, answer] of ["bad", "bad", "maybe"].entries()) {
        const prompt = ["threads [2]:", "ratio [1.5]:", "enabled [true]:"][index];
        const preceding = [
          ["Selection [1]:", "local"],
          ...[
            ["threads [2]:", "2"],
            ["ratio [1.5]:", "1.5"],
          ].slice(0, index),
        ];
        answers = [...preceding, [prompt, answer]];
        await assert.rejects(runInitCommand(args([], { profilesDirectory: path.join(root, "profiles-invalid-" + index) }), project), {
          code: "CLI_USAGE",
        });
        assert.equal(answers.length, 0);
      }
      answers = [["Selection [1]:", "missing"]];
      await assert.rejects(runInitCommand(args([], { profilesDirectory: path.join(root, "profiles-invalid-choice") }), project), { code: "CLI_USAGE" });
      assert.equal(answers.length, 0);
      await writeFile(
        path.join(project, "profile_template.yml"),
        "fixed: {type: duckdb}\nprompts:\n  _choose_auth:\n    local: {_fixed_path: local.duckdb}\n    remote: {_fixed_path: remote.duckdb}\n  threads: {type: int}\n",
      );
      answers = [
        ["Selection [1]:", ""],
        ["threads:", ""],
      ];
      await assert.rejects(runInitCommand(args([], { profilesDirectory: path.join(root, "profiles-empty-integer") }), project), {
        code: "CLI_USAGE",
        message: /threads.*integer/,
      });
      assert.equal(answers.length, 0);
    } finally {
      t.mock.restoreAll();
      if (stdin) Object.defineProperty(process, "stdin", stdin);
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete process.stdout.isTTY;
      input.destroy();
    }
  }));

test("loads adapter profile templates and validates their adapter type", async (t) =>
  fixture(async ({ root, project, args }) => {
    t.mock.method(console, "log", () => {});
    await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
    const packageRoot = path.join(project, "node_modules", "dbt-ts-adapter-duckdb");
    const templateDirectory = path.join(packageRoot, "dbt", "include", "duckdb");
    await mkdir(templateDirectory, { recursive: true });
    await writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "dbt-ts-adapter-duckdb", main: "index.cjs" }));
    await writeFile(path.join(packageRoot, "index.cjs"), "module.exports = {};\n");
    const templatePath = path.join(templateDirectory, "profile_template.yml");
    const previousPackage = process.env.DBT_ADAPTER_PACKAGE;
    delete process.env.DBT_ADAPTER_PACKAGE;
    try {
      await writeFile(templatePath, "fixed: {type: duckdb, target: local}\nprompts: {path: {type: string, default: data.duckdb}}\n");
      const profilesDirectory = path.join(root, "adapter-profiles");
      await runInitCommand(args([], { profilesDirectory }), project);
      assert.deepEqual(parse(await readFile(path.join(profilesDirectory, "profiles.yml"), "utf8")).analytics, {
        target: "local",
        outputs: { local: { type: "duckdb", path: "data.duckdb" } },
      });
      await writeFile(templatePath, "fixed: {type: postgres}\n");
      await assert.rejects(runInitCommand(args([], { profilesDirectory: path.join(root, "invalid-profiles") }), project), {
        code: "INVALID_PROFILE_TEMPLATE",
        filePath: templatePath,
      });
      await writeFile(templatePath, "fixed: {type: duckdb}\nprompts: {_fixed_type: postgres}\n");
      await assert.rejects(runInitCommand(args([], { profilesDirectory: path.join(root, "conflicting-profiles") }), project), {
        code: "INVALID_PROFILE_TEMPLATE",
        filePath: templatePath,
        message: /does not match adapter/,
      });
    } finally {
      if (previousPackage === undefined) delete process.env.DBT_ADAPTER_PACKAGE;
      else process.env.DBT_ADAPTER_PACKAGE = previousPackage;
    }
  }));

test("discovers projects from the working directory during initialization", async (t) =>
  fixture(async ({ root, project, args }) => {
    t.mock.method(console, "log", () => {});
    const originalDirectory = process.cwd();
    const originalProjectDirectory = process.env.DBT_ENGINE_PROJECT_DIR;
    delete process.env.DBT_ENGINE_PROJECT_DIR;
    try {
      process.chdir(root);
      await assert.rejects(runInitCommand(args()), { code: "CLI_USAGE" });
      await runInitCommand(args(["analytics"], { skipProfileSetup: true }), project);
      process.chdir(project);
      assert.equal(await runInitCommand(args([], { skipProfileSetup: true })), 0);
    } finally {
      process.chdir(originalDirectory);
      if (originalProjectDirectory === undefined) delete process.env.DBT_ENGINE_PROJECT_DIR;
      else process.env.DBT_ENGINE_PROJECT_DIR = originalProjectDirectory;
    }
  }));

test("reports directories in place of gitignore and profile files", async () =>
  fixture(async ({ project, profiles, args }) => {
    await mkdir(path.join(project, ".gitignore"), { recursive: true });
    await assert.rejects(runInitCommand(args(["analytics"], { skipProfileSetup: true }), project), { code: "EISDIR" });
    await mkdir(path.join(profiles, "profiles.yml"), { recursive: true });
    await assert.rejects(runInitCommand(args(), project), { code: "EISDIR" });
  }));

test("reports cyclic project directory links during initialization", { skip: process.platform === "win32" }, async () =>
  fixture(async ({ root, args }) => {
    const loop = path.join(root, "loop");
    await symlink(loop, loop);
    await assert.rejects(runInitCommand(args(), loop), { code: "ELOOP" });
    await assert.rejects(runInitCommand(args(["analytics"], { skipProfileSetup: true }), loop), { code: "ELOOP" });
  }),
);
