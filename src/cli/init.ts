import { dbtConsole } from "../core/logging.js";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseDocument, stringify } from "yaml";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";
import { ADBC_ADAPTER_TYPES, findAdapterProfileTemplateFile } from "../adapter/registry.js";
import { resolveProfilesDirectory } from "../config/profile.js";
import { findProjectFile, loadProject } from "../config/project.js";
import type { DbtProject } from "../core/types.js";
import type { CliArguments } from "./arguments.js";

const INIT_ADAPTER_TYPES = ["duckdb", "postgres", ...ADBC_ADAPTER_TYPES] as const;

interface InitProfileTemplateInput {
  type: "string" | "int" | "float" | "bool" | "infer";
  hint?: string;
  default?: string | number | boolean;
  hideInput: boolean;
}

type InitProfileTemplateNode =
  | { kind: "input"; input: InitProfileTemplateInput }
  | { kind: "fixed"; field: string; value: unknown }
  | { kind: "choice"; choices: Record<string, Record<string, InitProfileTemplateNode>> };

interface InitProfileTemplate {
  filePath: string;
  fixed: Record<string, unknown>;
  prompts: Record<string, InitProfileTemplateNode>;
}

function initTemplateMapping(value: unknown, key: string, filePath: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${key} in profile_template.yml must be a mapping`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  return value as Record<string, unknown>;
}

async function readInitProfileTemplateFile(filePath: string): Promise<InitProfileTemplate | undefined> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  const raw = yamlToJS(() => document.toJS(), { code: "INVALID_PROFILE_TEMPLATE", filePath });
  const root = initTemplateMapping(raw, "profile_template.yml", filePath);
  const unexpectedKeys = Object.keys(root).filter((key) => key !== "fixed" && key !== "prompts");
  if (unexpectedKeys.length > 0) {
    throw new DbtError(
      `Unexpected key${unexpectedKeys.length === 1 ? "" : "s"} ${unexpectedKeys.map((key) => JSON.stringify(key)).join(", ")} in profile_template.yml`,
      { code: "INVALID_PROFILE_TEMPLATE", filePath },
    );
  }
  const fixed = initTemplateMapping(root.fixed, "fixed", filePath);
  const prompts = parseInitProfileTemplateNodes(root.prompts, "prompts", filePath);
  if (fixed.type !== undefined && (typeof fixed.type !== "string" || fixed.type.trim().length === 0)) {
    throw new DbtError("fixed.type in profile_template.yml must be a non-empty adapter name", { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  if (fixed.target !== undefined && (typeof fixed.target !== "string" || fixed.target.trim().length === 0)) {
    throw new DbtError("fixed.target in profile_template.yml must be a non-empty target name", { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  return { filePath, fixed, prompts };
}

function parseInitProfileTemplateNodes(value: unknown, key: string, filePath: string): Record<string, InitProfileTemplateNode> {
  const mapping = initTemplateMapping(value, key, filePath);
  const nodes: Record<string, InitProfileTemplateNode> = {};
  for (const [name, fieldValue] of Object.entries(mapping)) {
    if (name.startsWith("_choose")) {
      const choicesMapping = initTemplateMapping(fieldValue, `${key}.${name}`, filePath);
      const choices: Record<string, Record<string, InitProfileTemplateNode>> = {};
      for (const [choiceName, choiceValue] of Object.entries(choicesMapping)) {
        choices[choiceName] = parseInitProfileTemplateNodes(choiceValue, `${key}.${name}.${choiceName}`, filePath);
      }
      if (Object.keys(choices).length === 0) {
        throw new DbtError(`${key}.${name} in profile_template.yml must define at least one choice`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
      }
      nodes[name] = { kind: "choice", choices };
    } else if (name.startsWith("_fixed")) {
      const field = name.slice(7);
      if (field.length === 0) {
        throw new DbtError(`${key}.${name} in profile_template.yml must name a profile field`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
      }
      nodes[name] = { kind: "fixed", field, value: fieldValue };
    } else {
      nodes[name] = { kind: "input", input: parseInitProfileTemplateInput(fieldValue, `${key}.${name}`, filePath) };
    }
  }
  return nodes;
}

function parseInitProfileTemplateInput(value: unknown, key: string, filePath: string): InitProfileTemplateInput {
  const descriptor = initTemplateMapping(value, key, filePath);
  const unexpectedPromptKeys = Object.keys(descriptor).filter((key) => !["type", "hint", "default", "hide_input"].includes(key));
  if (unexpectedPromptKeys.length > 0) {
    throw new DbtError(
      `Unexpected key${unexpectedPromptKeys.length === 1 ? "" : "s"} in ${key}: ${unexpectedPromptKeys.map((name) => JSON.stringify(name)).join(", ")}`,
      { code: "INVALID_PROFILE_TEMPLATE", filePath },
    );
  }
  const type = descriptor.type ?? "infer";
  if (type !== "string" && type !== "int" && type !== "float" && type !== "bool" && type !== "infer") {
    throw new DbtError(`${key}.type in profile_template.yml must be string, int, float, or bool`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  if (descriptor.hint !== undefined && typeof descriptor.hint !== "string") {
    throw new DbtError(`${key}.hint in profile_template.yml must be a string`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  if (descriptor.hide_input !== undefined && typeof descriptor.hide_input !== "boolean") {
    throw new DbtError(`${key}.hide_input in profile_template.yml must be a boolean`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  const defaultValue = descriptor.default;
  const validDefault =
    defaultValue === undefined ||
    (type === "string" && typeof defaultValue === "string") ||
    (type === "int" && typeof defaultValue === "number" && Number.isInteger(defaultValue)) ||
    (type === "float" && typeof defaultValue === "number" && Number.isFinite(defaultValue)) ||
    (type === "bool" && typeof defaultValue === "boolean") ||
    (type === "infer" && (typeof defaultValue === "string" || typeof defaultValue === "number" || typeof defaultValue === "boolean"));
  if (!validDefault) {
    throw new DbtError(`${key}.default in profile_template.yml must match type ${type}`, { code: "INVALID_PROFILE_TEMPLATE", filePath });
  }
  const normalizedDefault = defaultValue as string | number | boolean | undefined;
  return {
    type,
    ...(descriptor.hint === undefined ? {} : { hint: descriptor.hint }),
    ...(normalizedDefault === undefined ? {} : { default: normalizedDefault }),
    hideInput: descriptor.hide_input === true,
  };
}

async function readProjectInitProfileTemplate(projectRoot: string): Promise<InitProfileTemplate | undefined> {
  return readInitProfileTemplateFile(path.join(projectRoot, "profile_template.yml"));
}

async function resolveAdapterInitProfileTemplate(projectRoot: string, adapterType: string): Promise<InitProfileTemplate | undefined> {
  const adapterTemplatePath = await findAdapterProfileTemplateFile(adapterType, projectRoot);
  const adapterTemplate = adapterTemplatePath ? await readInitProfileTemplateFile(adapterTemplatePath) : undefined;
  if (adapterTemplate?.fixed.type !== undefined && adapterTemplate.fixed.type !== adapterType) {
    throw new DbtError(`Adapter template type ${JSON.stringify(adapterTemplate.fixed.type)} does not match ${JSON.stringify(adapterType)}`, {
      code: "INVALID_PROFILE_TEMPLATE",
      filePath: adapterTemplate.filePath,
    });
  }
  return adapterTemplate;
}

async function promptForInitTemplateValue(field: string, prompt: InitProfileTemplateInput, filePath: string): Promise<string | number | boolean> {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let value: string | number | boolean;
  if (!interactive) {
    if (prompt.default === undefined) {
      throw new DbtError(`Cannot prompt for ${JSON.stringify(field)} from ${filePath} without an interactive terminal or a default value`, {
        code: "CLI_USAGE",
        filePath,
      });
    }
    value = prompt.default;
  } else {
    const hint = prompt.hint ? ` (${prompt.hint})` : "";
    const defaultValue = prompt.default === undefined || prompt.hideInput ? "" : ` [${prompt.default}]`;
    const answer = await promptForInitTemplateText(`${field}${hint}${defaultValue}: `, prompt.hideInput);
    const normalized = answer?.trim() ?? "";
    value = normalized.length === 0 && prompt.default !== undefined ? prompt.default : normalized;
  }
  const inferredType =
    prompt.type === "infer"
      ? typeof prompt.default === "boolean"
        ? "bool"
        : typeof prompt.default === "number"
          ? Number.isInteger(prompt.default)
            ? "int"
            : "float"
          : "string"
      : prompt.type;
  if (inferredType === "int" || inferredType === "float") {
    if (typeof value === "string" && value.trim().length === 0) {
      throw new DbtError(`Value for ${JSON.stringify(field)} must be an integer`, { code: "CLI_USAGE", filePath });
    }
    const number = typeof value === "number" ? value : Number(value);
    if ((inferredType === "int" && !Number.isSafeInteger(number)) || (inferredType === "float" && !Number.isFinite(number))) {
      throw new DbtError(`Value for ${JSON.stringify(field)} must be a ${inferredType === "int" ? "integer" : "number"}`, { code: "CLI_USAGE", filePath });
    }
    return number;
  }
  if (inferredType === "bool") {
    if (typeof value === "boolean") return value;
    const normalized = String(value).trim().toLowerCase();
    if (["1", "true", "t", "yes", "y", "on"].includes(normalized)) return true;
    if (["0", "false", "f", "no", "n", "off"].includes(normalized)) return false;
    throw new DbtError(`Value for ${JSON.stringify(field)} must be a boolean`, { code: "CLI_USAGE", filePath });
  }
  return String(value);
}

async function promptForInitTemplateText(question: string, hideInput = false): Promise<string | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  const outputState = { hidden: false };
  const output = new Writable({
    write(chunk: Buffer | string, encoding, callback) {
      if (outputState.hidden) {
        callback();
        return;
      }
      process.stdout.write(chunk, encoding, callback);
    },
  });
  const terminal = createInterface({ input: process.stdin, output, terminal: true });
  try {
    if (!hideInput) return await terminal.question(question);
    process.stdout.write(question);
    outputState.hidden = true;
    const answer = await terminal.question("");
    outputState.hidden = false;
    process.stdout.write("\n");
    return answer;
  } finally {
    outputState.hidden = false;
    terminal.close();
    output.end();
  }
}

async function selectInitProfileTemplateChoice(
  field: string,
  choices: Readonly<Record<string, Record<string, InitProfileTemplateNode>>>,
  filePath: string,
): Promise<string> {
  const names = Object.keys(choices);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new DbtError(`Choose a value for ${JSON.stringify(field)} from ${filePath} in an interactive terminal`, { code: "CLI_USAGE", filePath });
  }
  dbtConsole.log(`Choose ${field.replace(/^_choose_/, "").replaceAll("_", " ")}:`);
  names.forEach((name, index) => {
    dbtConsole.log(`  ${index + 1}. ${name}`);
  });
  const answer = (await promptForInitTemplateText("Selection [1]: "))?.trim() ?? "";
  if (answer.length === 0) {
    const first = names[0];
    if (first) return first;
  }
  const selected = Number(answer);
  const byNumber = Number.isSafeInteger(selected) && selected > 0 ? names[selected - 1] : undefined;
  const byName = Object.hasOwn(choices, answer) ? answer : undefined;
  const choice = byNumber ?? byName;
  if (!choice) throw new DbtError(`Choose a listed value for ${JSON.stringify(field)}`, { code: "CLI_USAGE", filePath });
  return choice;
}

async function collectInitProfileTemplate(
  template: InitProfileTemplate,
  adapterType?: string,
): Promise<{ targetName: string; target: Record<string, unknown> }> {
  const target = { ...template.fixed };
  const applyPrompts = async (nodes: Record<string, InitProfileTemplateNode>): Promise<void> => {
    for (const [name, node] of Object.entries(nodes)) {
      if (node.kind === "fixed") {
        target[node.field] = node.value;
      } else if (node.kind === "input") {
        target[name] = await promptForInitTemplateValue(name, node.input, template.filePath);
      } else {
        const choiceName = await selectInitProfileTemplateChoice(name, node.choices, template.filePath);
        const choice = node.choices[choiceName];
        if (!choice)
          throw new DbtError(`Profile template choice ${JSON.stringify(choiceName)} was not found`, {
            code: "INVALID_PROFILE_TEMPLATE",
            filePath: template.filePath,
          });
        await applyPrompts(choice);
      }
    }
  };
  await applyPrompts(template.prompts);
  const configuredTargetName = target.target;
  delete target.target;
  const targetName = configuredTargetName === undefined ? "dev" : configuredTargetName;
  if (typeof targetName !== "string" || targetName.trim().length === 0) {
    throw new DbtError("The target value in profile_template.yml must be a non-empty string", {
      code: "INVALID_PROFILE_TEMPLATE",
      filePath: template.filePath,
    });
  }
  if (target.type === undefined && adapterType !== undefined) target.type = adapterType;
  if (typeof target.type !== "string" || target.type.trim().length === 0) {
    throw new DbtError("profile_template.yml must provide an adapter type", { code: "INVALID_PROFILE_TEMPLATE", filePath: template.filePath });
  }
  if (adapterType !== undefined && target.type !== adapterType) {
    throw new DbtError(`Profile template type ${JSON.stringify(target.type)} does not match adapter ${JSON.stringify(adapterType)}`, {
      code: "INVALID_PROFILE_TEMPLATE",
      filePath: template.filePath,
    });
  }
  return { targetName: targetName.trim(), target };
}

function initProfileTarget(adapterType: string, projectName: string): Record<string, unknown> {
  const environmentValue = (name: string): string => `{{ env_var('${name}') }}`;
  const common = { type: adapterType, threads: 4 };
  switch (adapterType) {
    case "exasol":
      return {
        ...common,
        host: environmentValue("EXASOL_HOST"),
        port: 8563,
        user: environmentValue("EXASOL_USER"),
        password: environmentValue("EXASOL_PASSWORD"),
        schema: "DBT",
        encryption: true,
        validate_server_certificate: true,
      };
    case "athena":
      return {
        ...common,
        database: "AwsDataCatalog",
        schema: "default",
        work_group: "primary",
        s3_staging_dir: environmentValue("ATHENA_S3_STAGING_DIR"),
      };
    case "duckdb":
      return { ...common, path: `${projectName}.duckdb`, schema: "main" };
    case "postgres":
      return {
        ...common,
        host: "localhost",
        port: 5432,
        user: environmentValue("DBT_USER"),
        password: environmentValue("DBT_PASSWORD"),
        dbname: environmentValue("DBT_DATABASE"),
        schema: "public",
      };
    case "bigquery":
      return { ...common, project: environmentValue("DBT_GCP_PROJECT"), dataset: "analytics", location: "US" };
    case "clickhouse":
      return {
        ...common,
        host: environmentValue("CLICKHOUSE_HOST"),
        port: 8123,
        user: environmentValue("CLICKHOUSE_USER"),
        password: environmentValue("CLICKHOUSE_PASSWORD"),
        database: "default",
        schema: "default",
      };
    case "lakecompute":
      return { ...common, token: environmentValue("DBT_COMPUTE_AUTH_TOKEN"), schema: "main" };
    case "databricks":
      return {
        ...common,
        host: environmentValue("DATABRICKS_HOST"),
        http_path: environmentValue("DATABRICKS_HTTP_PATH"),
        token: environmentValue("DATABRICKS_TOKEN"),
        catalog: "main",
        schema: "default",
      };
    case "redshift":
      return {
        ...common,
        host: environmentValue("REDSHIFT_HOST"),
        port: 5439,
        user: environmentValue("REDSHIFT_USER"),
        password: environmentValue("REDSHIFT_PASSWORD"),
        dbname: environmentValue("REDSHIFT_DATABASE"),
        schema: "public",
      };
    case "snowflake":
      return {
        ...common,
        account: environmentValue("SNOWFLAKE_ACCOUNT"),
        user: environmentValue("SNOWFLAKE_USER"),
        password: environmentValue("SNOWFLAKE_PASSWORD"),
        warehouse: environmentValue("SNOWFLAKE_WAREHOUSE"),
        role: environmentValue("SNOWFLAKE_ROLE"),
        database: projectName.toUpperCase(),
        schema: "PUBLIC",
      };
    case "spark":
      return {
        ...common,
        host: environmentValue("SPARK_HOST"),
        port: 15002,
        token: environmentValue("SPARK_TOKEN"),
        schema: "default",
      };
    case "trino":
      return {
        ...common,
        host: environmentValue("TRINO_HOST"),
        port: 8443,
        user: environmentValue("TRINO_USER"),
        password: environmentValue("TRINO_PASSWORD"),
        database: environmentValue("TRINO_CATALOG"),
        schema: environmentValue("TRINO_SCHEMA"),
      };
    case "starburst":
      return {
        ...common,
        host: environmentValue("STARBURST_HOST"),
        port: 443,
        user: environmentValue("STARBURST_USER"),
        password: environmentValue("STARBURST_PASSWORD"),
        database: environmentValue("STARBURST_CATALOG"),
        schema: environmentValue("STARBURST_SCHEMA"),
      };
    default:
      throw new DbtError(`Adapter ${JSON.stringify(adapterType)} is not available in dbt init`, { code: "INVALID_ADAPTER_TYPE" });
  }
}

async function updateOrReuseInitProfile(
  profilesDirectory: string,
  profileName: string,
  target?: Record<string, unknown>,
  targetName = "dev",
  overwriteExisting = false,
): Promise<{ filePath: string; created: boolean }> {
  const filePath = path.join(profilesDirectory, "profiles.yml");
  await mkdir(profilesDirectory, { recursive: true });
  let source = "{}\n";
  try {
    source = await readFile(filePath, "utf8");
    if (source.trim().length === 0) source = "{}\n";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROFILE_YAML", filePath });
  }
  const raw = yamlToJS(() => document.toJS(), { code: "INVALID_PROFILE_YAML", filePath }) ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DbtError("profiles.yml must contain a YAML mapping", { code: "INVALID_PROFILE", filePath });
  }
  const profileExists = Object.hasOwn(raw, profileName);
  if (profileExists && !overwriteExisting) return { filePath, created: false };
  if (target === undefined) {
    throw new DbtError(`Profile ${JSON.stringify(profileName)} was not found in ${filePath}`, { code: "PROFILE_NOT_FOUND", filePath });
  }
  document.set(profileName, { target: targetName, outputs: { [targetName]: target } });
  await writeFile(filePath, document.toString(), "utf8");
  return { filePath, created: true };
}

async function reuseInitProfileIfPresent(profilesDirectory: string, profileName: string): Promise<{ filePath: string; created: boolean } | undefined> {
  try {
    return await updateOrReuseInitProfile(profilesDirectory, profileName);
  } catch (error) {
    if (error instanceof DbtError && error.code === "PROFILE_NOT_FOUND") return undefined;
    throw error;
  }
}

async function confirmInitProfileOverwrite(profileName: string, filePath: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`Profile ${profileName} already exists in ${filePath}. Overwrite it? [y/N]: `);
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

async function findExistingInitProject(requestedDirectory?: string): Promise<DbtProject | undefined> {
  let projectFile: string;
  if (requestedDirectory !== undefined) {
    projectFile = path.join(path.resolve(requestedDirectory), "dbt_project.yml");
    try {
      await lstat(projectFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  } else {
    try {
      projectFile = await findProjectFile();
    } catch (error) {
      if (error instanceof DbtError && error.code === "PROJECT_NOT_FOUND") return undefined;
      throw error;
    }
  }
  return loadProject(path.dirname(projectFile), { deferTarget: true, deferUnknownProjectFlags: true });
}

async function writeInitGitignore(projectRoot: string): Promise<void> {
  const filePath = path.join(projectRoot, ".gitignore");
  let existing = "";
  try {
    existing = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const lines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const defaults = [".env", "target/", "dbt_packages/", "logs/"];
  const missing = defaults.filter((entry) => !lines.has(entry));
  if (missing.length === 0) return;
  const prefix = existing.trim().length === 0 ? "" : `${existing.trimEnd()}\n\n`;
  await writeFile(filePath, `${prefix}# dbt project files\n${missing.join("\n")}\n`, "utf8");
}

async function createProject(name: string, requestedDirectory: string | undefined, profileName: string): Promise<string> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new DbtError("Project names use lowercase letters, digits, and underscores", { code: "INVALID_PROJECT_NAME" });
  const projectRoot = path.resolve(requestedDirectory ?? path.join(process.cwd(), name));
  const projectFile = path.join(projectRoot, "dbt_project.yml");
  const modelFile = path.join(projectRoot, "models", "example.sql");
  for (const filePath of [projectFile, modelFile]) {
    try {
      await lstat(filePath);
      throw new DbtError(`Project files already exist at ${projectRoot}`, { code: "PROJECT_EXISTS", filePath });
    } catch (error) {
      if (error instanceof DbtError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  for (const directory of ["models", "seeds", "tests", "macros", "analyses", "snapshots", "functions"]) {
    await mkdir(path.join(projectRoot, directory), { recursive: true });
  }
  const projectConfig = {
    name,
    version: "1.0.0",
    "config-version": 2,
    profile: profileName,
    "model-paths": ["models"],
    "seed-paths": ["seeds"],
    "test-paths": ["tests"],
    "macro-paths": ["macros"],
    "analysis-paths": ["analyses"],
    "snapshot-paths": ["snapshots"],
    "target-path": "target",
    "clean-targets": ["target", "dbt_packages"],
    models: { [name]: { "+materialized": "view" } },
  };
  await writeFile(projectFile, stringify(projectConfig), { flag: "wx" });
  await writeFile(modelFile, "select 1 as id, 'dbt-typescript' as engine\n", { flag: "wx" });
  await writeInitGitignore(projectRoot);
  return projectRoot;
}

async function promptForInit(name: string | undefined, adapterPrompt: boolean): Promise<{ name?: string; adapterType?: string }> {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const prompt = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  try {
    if (prompt) {
      if (!name) name = (await prompt.question("Project name: ")).trim() || undefined;
      if (!adapterPrompt) return { ...(name ? { name } : {}) };
      dbtConsole.log("Choose an adapter:");
      INIT_ADAPTER_TYPES.forEach((adapterType, index) => {
        dbtConsole.log(`  ${index + 1}. ${adapterType}`);
      });
      const selection = (await prompt.question("Adapter [1]: ")).trim();
      const index = selection.length === 0 ? 0 : Number(selection) - 1;
      if (!Number.isSafeInteger(index) || index < 0 || index >= INIT_ADAPTER_TYPES.length) {
        throw new DbtError(`Choose an adapter number from 1 to ${INIT_ADAPTER_TYPES.length}`, { code: "CLI_USAGE" });
      }
      const adapterType = INIT_ADAPTER_TYPES[index];
      if (!adapterType) throw new DbtError("The selected adapter is not available", { code: "INVALID_ADAPTER_TYPE" });
      return { ...(name ? { name } : {}), adapterType };
    }
    return { ...(name ? { name } : {}), ...(adapterPrompt ? { adapterType: "duckdb" } : {}) };
  } finally {
    prompt?.close();
  }
}

export async function runInitCommand(args: CliArguments, projectDirectory?: string): Promise<number> {
  if (args.positional.length > 1) throw new DbtError("init accepts one project name", { code: "CLI_USAGE" });
  const requestedName = args.positional[0];
  const existingProject = requestedName === undefined ? await findExistingInitProject(projectDirectory) : undefined;
  const profilesDirectory = existingProject
    ? await resolveProfilesDirectory(existingProject, args.profilesDirectory)
    : path.resolve(args.profilesDirectory ?? path.join(os.homedir(), ".dbt"));
  if (existingProject) {
    if (args.profileName !== undefined) {
      throw new DbtError("--profile can only be used when creating a new project; existing projects use their dbt_project.yml profile", {
        code: "CLI_USAGE",
      });
    }
    const profileName = existingProject.config.profile ?? existingProject.config.name;
    if (args.skipProfileSetup === true) {
      dbtConsole.log(`Profile setup skipped for existing project at ${existingProject.root}`);
      return 0;
    }
    let profileResult = await reuseInitProfileIfPresent(profilesDirectory, profileName);
    let overwriteExistingProfile = false;
    if (profileResult) {
      overwriteExistingProfile = await confirmInitProfileOverwrite(profileName, profileResult.filePath);
      if (overwriteExistingProfile) profileResult = undefined;
    }
    if (!profileResult) {
      let projectTemplate: InitProfileTemplate | undefined;
      try {
        projectTemplate = await readProjectInitProfileTemplate(existingProject.root);
      } catch (error) {
        if (!(error instanceof DbtError) || error.code !== "INVALID_PROFILE_TEMPLATE") throw error;
        dbtConsole.warn("Project profile_template.yml could not be used; continuing with adapter profile setup.");
      }
      if (projectTemplate) {
        const profile = await collectInitProfileTemplate(projectTemplate);
        profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, profile.target, profile.targetName, overwriteExistingProfile);
      } else {
        const adapterType = (await promptForInit(existingProject.config.name, true)).adapterType ?? "duckdb";
        const template = await resolveAdapterInitProfileTemplate(existingProject.root, adapterType);
        if (template) {
          const profile = await collectInitProfileTemplate(template, adapterType);
          profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, profile.target, profile.targetName, overwriteExistingProfile);
        } else {
          profileResult = await updateOrReuseInitProfile(
            profilesDirectory,
            profileName,
            initProfileTarget(adapterType, existingProject.config.name),
            "dev",
            overwriteExistingProfile,
          );
        }
      }
    }
    dbtConsole.log(
      profileResult.created
        ? `Wrote profile ${profileName} to ${profileResult.filePath}`
        : `Using existing profile ${profileName} in ${profileResult.filePath}`,
    );
    dbtConsole.log(`Configured profile for ${existingProject.root}`);
    return 0;
  }

  let name = requestedName ?? (projectDirectory ? path.basename(path.resolve(projectDirectory)) : undefined);
  if (!name) name = (await promptForInit(undefined, false)).name;
  if (!name) throw new DbtError("init requires a project name when input is not interactive", { code: "CLI_USAGE" });
  const environmentProfileName = process.env.DBT_ENGINE_PROFILE?.trim() || undefined;
  const selectedProfileName = args.profileName ?? environmentProfileName;
  const hasExplicitProfile = selectedProfileName !== undefined;
  const shouldSetupProfile = !hasExplicitProfile && args.skipProfileSetup !== true;
  const profileName = selectedProfileName ?? name;
  let profileResult = hasExplicitProfile ? await updateOrReuseInitProfile(profilesDirectory, profileName) : undefined;
  let overwriteExistingProfile = false;
  if (shouldSetupProfile && !profileResult) {
    profileResult = await reuseInitProfileIfPresent(profilesDirectory, profileName);
    if (profileResult) {
      overwriteExistingProfile = await confirmInitProfileOverwrite(profileName, profileResult.filePath);
      if (overwriteExistingProfile) profileResult = undefined;
    }
  }
  const root = await createProject(name, projectDirectory, profileName);
  if (shouldSetupProfile) {
    if (!profileResult) {
      const prompted = await promptForInit(name, true);
      const adapterType = prompted.adapterType ?? "duckdb";
      const template = await resolveAdapterInitProfileTemplate(root, adapterType);
      if (template) {
        const profile = await collectInitProfileTemplate(template, adapterType);
        profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, profile.target, profile.targetName, overwriteExistingProfile);
      } else {
        profileResult = await updateOrReuseInitProfile(profilesDirectory, profileName, initProfileTarget(adapterType, name), "dev", overwriteExistingProfile);
      }
    }
  }
  if (profileResult)
    dbtConsole.log(
      profileResult.created
        ? `Wrote profile ${profileName} to ${profileResult.filePath}`
        : `Using existing profile ${profileName} in ${profileResult.filePath}`,
    );
  dbtConsole.log(`Created ${name} at ${root}`);
  return 0;
}
