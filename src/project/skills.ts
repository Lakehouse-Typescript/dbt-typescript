import { dbtConsole } from "../core/logging.js";
import type { Dirent, Stats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument, stringify } from "yaml";
import { loadProject } from "../config/project.js";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";
import { emitDbtWarningOnce } from "../core/warnings.js";
import type { DbtProject } from "../core/types.js";
import { installedPackageDirectory } from "./package-manager.js";
import { isDbtPathIgnored, loadDbtIgnore } from "./dbt-ignore.js";
import type { DbtIgnoreMatcher } from "./dbt-ignore.js";

const SUPPORTED_PROVIDERS = new Set(["wizard", "claude", "openai", "codex", "cursor", "gemini"]);
const EXCLUDED_DIRECTORIES = new Set([".git", ".agents", ".claude", "node_modules", "target", "dbt_packages"]);
const OUTPUT_DIRECTORIES = [".agents/skills", ".claude/skills"] as const;

type Mapping = Record<string, unknown>;

interface ParsedSkillFile {
  frontmatter: Mapping;
  body: string;
}

interface SkillSource {
  project: DbtProject;
  packageName: string;
  sourceType: "project" | "package";
  directory: string;
  relativePath: string;
  name: string;
  description: string;
  hash: string;
  sourceText: string;
  ignoreMatcher: DbtIgnoreMatcher;
}

interface SkillInstallPlan {
  skill: SkillSource;
  providerDirectory: string;
  destination: string;
  installedText: string;
  write: boolean;
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asMapping(value: unknown): Mapping {
  return isMapping(value) ? value : {};
}

function insideDirectory(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function projectSkillsConfig(project: DbtProject): Mapping {
  const value = project.config.raw.skills;
  if (value === undefined) return {};
  if (!isMapping(value)) {
    throw new DbtError("skills must be a mapping", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  return value;
}

function settingsEntry(value: unknown, project: DbtProject, key: string): Mapping {
  if (value === undefined) return {};
  if (!isMapping(value)) {
    throw new DbtError(`skills.${key} must be a mapping`, { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  return value;
}

function configuredEnabled(value: unknown, project: DbtProject, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  const settings = settingsEntry(value, project, key);
  const enabled = settings["+enabled"];
  if (enabled === undefined) return undefined;
  if (typeof enabled !== "boolean") {
    throw new DbtError(`${key ? `skills.${key}` : "skills"}.+enabled must be a boolean`, { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  return enabled;
}

function skillEnabled(rootProject: DbtProject, sourceProject: DbtProject, skillName: string): boolean {
  const rootSettings = projectSkillsConfig(rootProject);
  const sourceSettings = projectSkillsConfig(sourceProject);
  const packageName = sourceProject.config.name;
  const rootPackage = settingsEntry(rootSettings[packageName], rootProject, packageName);
  const rootSkill = settingsEntry(rootPackage[skillName], rootProject, `${packageName}.${skillName}`);
  const sourcePackage = settingsEntry(sourceSettings[packageName], sourceProject, packageName);
  const sourceSkill = settingsEntry(sourcePackage[skillName], sourceProject, `${packageName}.${skillName}`);
  const rootDirectSkill = settingsEntry(rootSettings[skillName], rootProject, skillName);

  return (
    configuredEnabled(rootSkill, rootProject, `${packageName}.${skillName}`) ??
    configuredEnabled(rootPackage, rootProject, packageName) ??
    configuredEnabled(rootDirectSkill, rootProject, skillName) ??
    configuredEnabled(rootSettings, rootProject, "") ??
    configuredEnabled(sourceSkill, sourceProject, `${packageName}.${skillName}`) ??
    configuredEnabled(sourcePackage, sourceProject, packageName) ??
    configuredEnabled(settingsEntry(sourceSettings[skillName], sourceProject, skillName), sourceProject, skillName) ??
    configuredEnabled(sourceSettings, sourceProject, "") ??
    true
  );
}

function parseProviders(value: unknown, source: string): string[] {
  const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const providers = values
    .flatMap((entry) => (typeof entry === "string" ? entry.split(",") : [String(entry)]))
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (providers.length === 0) {
    throw new DbtError(`${source} must contain at least one provider`, { code: "INVALID_AI_PROVIDER" });
  }
  for (const provider of providers) {
    if (!SUPPORTED_PROVIDERS.has(provider)) {
      throw new DbtError(`Unsupported ai_provider ${JSON.stringify(provider)}; supported values are ${[...SUPPORTED_PROVIDERS].join(", ")}`, {
        code: "INVALID_AI_PROVIDER",
      });
    }
  }
  return [...new Set(providers)];
}

function providerDirectories(providers: readonly string[]): string[] {
  return [...new Set(providers.map((provider) => (provider === "claude" ? ".claude/skills" : ".agents/skills")))];
}

function resolveProviders(rootProject: DbtProject, cliProvider: string | undefined): string[] | undefined {
  if (cliProvider !== undefined) return parseProviders(cliProvider, "--ai-provider");
  const environmentProvider = process.env.DBT_ENGINE_AI_PROVIDER;
  if (environmentProvider?.trim()) return parseProviders(environmentProvider, "DBT_ENGINE_AI_PROVIDER");
  const flags = asMapping(rootProject.config.raw.flags);
  if (flags.ai_provider === undefined) return undefined;
  return parseProviders(flags.ai_provider, "flags.ai_provider");
}

function parseSkillFile(source: string, filePath: string): ParsedSkillFile {
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) throw new DbtError("SKILL.md must begin with YAML frontmatter", { code: "INVALID_SKILL", filePath });
  const document = parseDocument(match[1] ?? "", { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("; "), { code: "INVALID_SKILL", filePath });
  }
  const value = yamlToJS(() => document.toJS(), { code: "INVALID_SKILL", filePath });
  if (!isMapping(value)) throw new DbtError("SKILL.md frontmatter must be a YAML mapping", { code: "INVALID_SKILL", filePath });
  return { frontmatter: value, body: source.slice(match[0].length) };
}

function warningForInvalidSkill(filePath: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  emitDbtWarningOnce("InvalidSkill", `${filePath}: ${message}`, `[warning] [InvalidSkill]: ${filePath}: ${message}`);
}

async function walkSkillDirectories(directory: string, rootPath: string, project: DbtProject, ignoreMatcher: DbtIgnoreMatcher): Promise<string[]> {
  const result: string[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }
  const hasSkillFile = entries.some(
    (entry) => entry.isFile() && entry.name === "SKILL.md" && !isDbtPathIgnored(project.root, path.join(directory, entry.name), ignoreMatcher),
  );
  if (hasSkillFile && directory !== rootPath) result.push(directory);
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || EXCLUDED_DIRECTORIES.has(entry.name)) continue;
    const child = path.join(directory, entry.name);
    if (!insideDirectory(project.root, child) || isDbtPathIgnored(project.root, child, ignoreMatcher, true)) continue;
    result.push(...(await walkSkillDirectories(child, rootPath, project, ignoreMatcher)));
  }
  return result;
}

function resolveSkillPath(project: DbtProject, configuredPath: string): string {
  if (path.isAbsolute(configuredPath)) {
    throw new DbtError("skill-paths entries must be relative to the project", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  const resolved = path.resolve(project.root, configuredPath);
  if (resolved === path.resolve(project.root) || !insideDirectory(project.root, resolved)) {
    throw new DbtError("skill-paths entries must resolve to a directory inside the project", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  return resolved;
}

async function hashSkillDirectory(directory: string, projectRoot: string, ignoreMatcher: DbtIgnoreMatcher): Promise<string> {
  const files: string[] = [];
  const visit = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!isDbtPathIgnored(projectRoot, absolute, ignoreMatcher, true)) await visit(absolute);
      } else if (entry.isFile() && !isDbtPathIgnored(projectRoot, absolute, ignoreMatcher)) files.push(absolute);
    }
  };
  await visit(directory);
  const hash = createHash("sha256");
  for (const filePath of files) {
    const relative = path.relative(directory, filePath).split(path.sep).join("/");
    hash
      .update(relative)
      .update("\0")
      .update(await readFile(filePath))
      .update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

async function collectProjectSkills(rootProject: DbtProject, projects: readonly DbtProject[]): Promise<SkillSource[]> {
  const skills: SkillSource[] = [];
  const ignoreMatchers = new Map<string, DbtIgnoreMatcher>();
  for (const project of projects) {
    const projectRoot = path.resolve(project.root);
    let ignoreMatcher = ignoreMatchers.get(projectRoot);
    if (!ignoreMatcher) {
      ignoreMatcher = await loadDbtIgnore(projectRoot);
      ignoreMatchers.set(projectRoot, ignoreMatcher);
    }
    for (const configuredPath of project.config.skillPaths) {
      const skillRoot = resolveSkillPath(project, configuredPath);
      if (isDbtPathIgnored(project.root, skillRoot, ignoreMatcher, true)) continue;
      let rootStats: Stats;
      try {
        rootStats = await lstat(skillRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
        throw new DbtError(`skill-paths entry ${JSON.stringify(configuredPath)} must be a directory`, {
          code: "INVALID_PROJECT_CONFIG",
          filePath: project.configPath,
        });
      }
      for (const directory of await walkSkillDirectories(skillRoot, skillRoot, project, ignoreMatcher)) {
        const filePath = path.join(directory, "SKILL.md");
        let sourceText: string;
        let parsed: ParsedSkillFile;
        try {
          sourceText = await readFile(filePath, "utf8");
          parsed = parseSkillFile(sourceText, filePath);
          const expectedName = path.basename(directory);
          if (parsed.frontmatter.name !== expectedName) {
            throw new DbtError(`frontmatter name must match the directory name ${JSON.stringify(expectedName)}`, { code: "INVALID_SKILL", filePath });
          }
          if (typeof parsed.frontmatter.description !== "string" || parsed.frontmatter.description.trim().length === 0) {
            throw new DbtError("frontmatter description must be a non-empty string", { code: "INVALID_SKILL", filePath });
          }
          if (parsed.frontmatter.metadata !== undefined && !isMapping(parsed.frontmatter.metadata)) {
            throw new DbtError("frontmatter metadata must be a mapping", { code: "INVALID_SKILL", filePath });
          }
        } catch (error) {
          warningForInvalidSkill(filePath, error);
          continue;
        }
        const packageName = project.config.name;
        if (!skillEnabled(rootProject, project, path.basename(directory))) continue;
        const relativePath = path.relative(project.root, directory).split(path.sep).join("/");
        skills.push({
          project,
          packageName,
          sourceType: project.root === rootProject.root ? "project" : "package",
          directory,
          relativePath,
          name: path.basename(directory),
          description: parsed.frontmatter.description,
          hash: await hashSkillDirectory(directory, project.root, ignoreMatcher),
          sourceText,
          ignoreMatcher,
        });
      }
    }
  }
  return skills;
}

function skillTextWithMetadata(skill: SkillSource, installedAt: string): string {
  const parsed = parseSkillFile(skill.sourceText, path.join(skill.directory, "SKILL.md"));
  const metadata = asMapping(parsed.frontmatter.metadata);
  parsed.frontmatter.metadata = {
    ...metadata,
    "dbt.managed_by": "dbt",
    "dbt.source": skill.sourceType,
    "dbt.package": skill.packageName,
    "dbt.source_path": skill.relativePath,
    "dbt.source_hash": skill.hash,
    "dbt.installed_at": installedAt,
  };
  const frontmatter = stringify(parsed.frontmatter, { lineWidth: 0 }).trimEnd();
  return `---\n${frontmatter}\n---\n${parsed.body}`;
}

async function readManagedHash(directory: string): Promise<string | undefined> {
  let stats: Stats;
  try {
    stats = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new DbtError(`Skill output ${directory} is not a regular directory`, { code: "SKILL_INSTALL_CONFLICT" });
  }
  const skillFile = path.join(directory, "SKILL.md");
  const source = await readFile(skillFile, "utf8");
  const parsed = parseSkillFile(source, skillFile);
  const metadata = asMapping(parsed.frontmatter.metadata);
  if (metadata["dbt.managed_by"] !== "dbt") {
    throw new DbtError(`Skill output ${directory} is not managed by this project`, { code: "SKILL_INSTALL_CONFLICT" });
  }
  return typeof metadata["dbt.source_hash"] === "string" ? metadata["dbt.source_hash"] : undefined;
}

async function assertSafeOutputDirectory(projectRoot: string, relativeDirectory: string, create: boolean): Promise<string | undefined> {
  let current = projectRoot;
  for (const part of relativeDirectory.split("/")) {
    current = path.join(current, part);
    let stats: Stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return undefined;
      await mkdir(current);
      stats = await lstat(current);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new DbtError(`Skill output path ${current} must be a regular directory`, { code: "SKILL_INSTALL_CONFLICT" });
    }
  }
  return current;
}

async function copySkillTree(source: string, destination: string, projectRoot: string, ignoreMatcher: DbtIgnoreMatcher): Promise<void> {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    if (isDbtPathIgnored(projectRoot, sourcePath, ignoreMatcher, entry.isDirectory())) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await copySkillTree(sourcePath, destinationPath, projectRoot, ignoreMatcher);
    else if (entry.isFile()) await copyFile(sourcePath, destinationPath);
  }
}

async function writeSkillCopy(plan: SkillInstallPlan): Promise<void> {
  const parent = path.dirname(plan.destination);
  const staging = path.join(parent, `.${path.basename(plan.destination)}-stage-${randomUUID()}`);
  const backup = path.join(parent, `.${path.basename(plan.destination)}-backup-${randomUUID()}`);
  await copySkillTree(plan.skill.directory, staging, plan.skill.project.root, plan.skill.ignoreMatcher);
  await writeFile(path.join(staging, "SKILL.md"), plan.installedText, "utf8");
  let hadDestination = false;
  let preserveBackup = false;
  try {
    await lstat(plan.destination);
    hadDestination = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    if (hadDestination) await rename(plan.destination, backup);
    try {
      await rename(staging, plan.destination);
    } catch (error) {
      if (hadDestination) {
        try {
          await rename(backup, plan.destination);
        } catch (restoreError) {
          preserveBackup = true;
          throw new DbtError(`Could not restore the skill installation. The previous copy is at ${backup}`, {
            code: "SKILL_INSTALL_RESTORE_FAILED",
            cause: new AggregateError([error, restoreError]),
          });
        }
      }
      throw error;
    }
    if (hadDestination) await rm(backup, { recursive: true, force: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
    if (!preserveBackup) await rm(backup, { recursive: true, force: true });
  }
}

export async function installProjectSkills(project: DbtProject, resourceProjects: readonly DbtProject[], cliProvider?: string): Promise<number> {
  const projects = resourceProjects.some((entry) => entry.root === project.root) ? resourceProjects : [project, ...resourceProjects];
  const providers = resolveProviders(project, cliProvider);
  const skills = await collectProjectSkills(project, projects);
  if (skills.length === 0) return 0;
  if (!providers) {
    emitDbtWarningOnce(
      "AiProviderUnset",
      `Found ${skills.length} skill(s) in this project and its packages, but ai_provider is not set. Set it with --ai-provider, DBT_ENGINE_AI_PROVIDER, or flags.ai_provider.`,
      `[warning] [AiProviderUnset]: Found ${skills.length} skill(s), but ai_provider is not set. Set it with --ai-provider, DBT_ENGINE_AI_PROVIDER, or flags.ai_provider.`,
    );
    return 0;
  }

  const names = new Map<string, SkillSource>();
  for (const skill of skills) {
    const prior = names.get(skill.name);
    if (prior) {
      throw new DbtError(
        `Skills named ${JSON.stringify(skill.name)} from ${prior.sourceType === "project" ? "this project" : `package ${JSON.stringify(prior.packageName)}`} and ${skill.sourceType === "project" ? "this project" : `package ${JSON.stringify(skill.packageName)}`} would install into the same directory. Skill names must be unique.`,
        { code: "DUPLICATE_SKILL_NAME" },
      );
    }
    names.set(skill.name, skill);
  }

  const plan: SkillInstallPlan[] = [];
  const directories = providerDirectories(providers);
  for (const skill of skills) {
    const sourceHash = skill.hash;
    for (const providerDirectory of directories) {
      const outputRoot = await assertSafeOutputDirectory(project.root, providerDirectory, false);
      const destination = path.join(project.root, providerDirectory, skill.name);
      const existingHash = outputRoot ? await readManagedHash(destination) : undefined;
      const write = existingHash !== sourceHash;
      plan.push({
        skill,
        providerDirectory,
        destination,
        installedText: skillTextWithMetadata(skill, new Date().toISOString()),
        write,
      });
    }
  }

  let installed = 0;
  for (const entry of plan) {
    if (!entry.write) continue;
    await assertSafeOutputDirectory(project.root, entry.providerDirectory, true);
    await writeSkillCopy(entry);
    installed += 1;
    dbtConsole.log(`Installed ${entry.skill.name} (${entry.skill.packageName}) -> ${entry.providerDirectory}`);
  }
  return installed;
}

export function skillOutputDirectories(project: DbtProject): string[] {
  return OUTPUT_DIRECTORIES.map((directory) => path.join(project.root, directory));
}

async function existingOutputDirectory(project: DbtProject, relativeDirectory: string): Promise<string | undefined> {
  let current = project.root;
  for (const part of relativeDirectory.split("/")) {
    current = path.join(current, part);
    let stats: Stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
  }
  return current;
}

export async function removeManagedProjectSkills(project: DbtProject): Promise<string[]> {
  const removed: string[] = [];
  for (const relativeDirectory of OUTPUT_DIRECTORIES) {
    const outputRoot = await existingOutputDirectory(project, relativeDirectory);
    if (!outputRoot) continue;
    for (const entry of await readdir(outputRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillDirectory = path.join(outputRoot, entry.name);
      let managed = false;
      try {
        const source = await readFile(path.join(skillDirectory, "SKILL.md"), "utf8");
        const parsed = parseSkillFile(source, path.join(skillDirectory, "SKILL.md"));
        managed = asMapping(parsed.frontmatter.metadata)["dbt.managed_by"] === "dbt";
      } catch {
        managed = false;
      }
      if (!managed) continue;
      await rm(skillDirectory, { recursive: true, force: true });
      removed.push(path.relative(project.root, skillDirectory).split(path.sep).join("/"));
    }
  }
  return removed;
}

export async function loadInstalledSkillProjects(project: DbtProject): Promise<DbtProject[]> {
  const directory = installedPackageDirectory(project);
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const projects: DbtProject[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const projectFile = path.join(directory, entry.name, "dbt_project.yml");
    try {
      await lstat(projectFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    projects.push(
      await loadProject(path.dirname(projectFile), {
        variables: project.config.vars,
        deferTarget: true,
        deferUnknownProjectFlags: true,
      }),
    );
  }
  return projects;
}
