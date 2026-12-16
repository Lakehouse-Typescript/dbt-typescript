import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseDocument as parseYamlDocument } from "yaml";
import { createAdapterForProfile } from "../adapter/registry.js";
import {
  completeAt,
  DbtTemplateProvider,
  displayName,
  formatType,
  resolveDialect,
  Schema,
  SqlDocument,
  type Column,
  type Dialect,
  type LineageHop,
  type SchemaMapping,
  type TemplateCall,
  type TemplateCandidate,
  type ResolvedRelation,
} from "sqllens";
import { minijinja } from "sqllens/minijinja";
import { compileProject } from "../compiler/compiler.js";
import { redactDbtSecretValues } from "../config/environment.js";
import { loadProfile } from "../config/profile.js";
import { checkDbtVersionRequirements, configuredProjectDirectory, findProjectFile, loadProject } from "../config/project.js";
import { loadUserSettingsFlags } from "../config/user-settings.js";
import type { DbtNode, DbtProfile, DbtProject, DbtSourceNode, StaticAnalysisMode } from "../core/types.js";
import { schemaMappingForResources } from "../compiler/static-analysis.js";
import { discoverProject, findDocsBlock, type DiscoveredProject } from "../project/discover.js";
import { selectRefCandidates } from "../project/ref-resolution.js";

export interface DbtLanguageServerOptions {
  projectDirectory?: string;
  targetPath?: string;
  profilesDirectory?: string;
  profileName?: string;
  targetName?: string;
  staticAnalysis?: StaticAnalysisMode;
  variables?: Record<string, unknown>;
  noVersionCheck?: boolean;
  versionCheck?: boolean;
  userSettingsFlags?: Record<string, unknown>;
}

interface ProjectContext {
  root: string;
  project: DbtProject;
  discovered: DiscoveredProject;
  profile?: DbtProfile;
  dialect: Dialect;
  schema: Schema;
  schemaMapping: SchemaMapping;
}

interface OpenDocument {
  uri: string;
  filePath: string;
  text: string;
  version: number;
  kind: "sql" | "yaml";
  sqlDocument?: SqlDocument;
  provider?: DbtTemplateProvider;
  node?: DbtNode;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface LspPosition {
  line: number;
  character: number;
}

interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

function redactLspPayload(value: unknown, field?: string): unknown {
  if (typeof value === "string") return field === "uri" ? value : redactDbtSecretValues(value);
  if (Array.isArray(value)) return value.map((entry) => redactLspPayload(entry));
  if (typeof value === "object" && value !== null) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactLspPayload(entry, key)]));
  }
  return value;
}

interface TemplateCallTag {
  name: string;
  nameSpan: { start: number; end: number };
  packageName?: string;
  args: Array<{
    value: string | null;
    span: { start: number; end: number };
    valueSpan?: { start: number; end: number };
  }>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function uriPath(uri: string): string | undefined {
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

function rangeFromOffsets(document: SqlDocument, start: number, end: number): LspRange {
  const startPosition = document.lines.positionAt(start);
  const endPosition = document.lines.positionAt(end);
  return {
    start: { line: startPosition.line, character: startPosition.column },
    end: { line: endPosition.line, character: endPosition.column },
  };
}

function rangeFromLineColumns(startLine: number, startColumn: number, endLine: number, endColumn: number): LspRange {
  return {
    start: { line: Math.max(0, startLine - 1), character: Math.max(0, startColumn) },
    end: { line: Math.max(0, endLine - 1), character: Math.max(0, endColumn) },
  };
}

function positionOffset(document: SqlDocument, position: LspPosition): number {
  return document.lines.offsetAt(Math.max(0, position.line), Math.max(0, position.character));
}

function cteForDeclaration(document: SqlDocument, provider: DbtTemplateProvider | undefined, declaration: { start: number; end: number }) {
  return document
    .unionCtes(provider)
    .find((candidate) => candidate.declarationSpan.start === declaration.start && candidate.declarationSpan.end <= declaration.end);
}

function templateCallFromTag(document: SqlDocument, tag: TemplateCallTag): TemplateCall {
  const args: Array<string | null> = [];
  const kwargs: NonNullable<TemplateCall["kwargs"]> = [];
  for (const argument of tag.args) {
    const raw = document.text.slice(argument.span.start, argument.span.end);
    const name = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw)?.[1];
    if (name) kwargs.push({ name, value: argument.value });
    else args.push(argument.value);
  }
  return {
    name: tag.name,
    args,
    ...(kwargs.length > 0 ? { kwargs } : {}),
    ...(tag.packageName ? { packageParts: tag.packageName.split(".") } : {}),
  };
}

function templateReferenceSpan(document: SqlDocument, tag: TemplateCallTag, call: TemplateCall): { start: number; end: number } {
  const namedArguments = call.name.toLowerCase() === "source" ? ["table_name"] : ["name", "model"];
  const positionalIndex = call.name.toLowerCase() === "source" ? 1 : call.args.length - 1;
  let positional = 0;
  for (const argument of tag.args) {
    const raw = document.text.slice(argument.span.start, argument.span.end);
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw);
    if (match?.[1]) {
      if (namedArguments.includes(match[1])) return argument.valueSpan ?? argument.span;
      continue;
    }
    if (positional === positionalIndex) return argument.valueSpan ?? argument.span;
    positional += 1;
  }
  return tag.nameSpan;
}

function lineageOrigins(hop: LineageHop): string[] {
  const origins = new Set<string>();
  const visited = new Set<LineageHop>();
  const visit = (current: LineageHop): void => {
    if (visited.has(current)) return;
    visited.add(current);
    if (Array.isArray(current.terminal)) {
      for (const origin of current.terminal) origins.add(`${origin.table.join(".")}.${origin.column}`);
    }
    for (const downstream of current.downstream) visit(downstream);
  };
  visit(hop);
  return [...origins];
}

function lspJsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString("base64");
  if (Array.isArray(value)) return value.map(lspJsonValue);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, lspJsonValue(entry)]));
  }
  return value;
}

function resourceColumns(resource: DbtNode | DbtSourceNode): Column[] {
  const declared = resource.columns.map((column) => ({ name: column.name, ...(column.dataType ? { type: column.dataType } : {}) }));
  if (resource.resourceType === "source" || !resource.inferredColumns) return declared;
  const inferred = new Map(resource.inferredColumns.map((column) => [column.name.toLowerCase(), column.dataType]));
  const names = new Set(declared.map((column) => column.name.toLowerCase()));
  const columns: Column[] = declared.map((column) => {
    const type = inferred.get(column.name.toLowerCase()) ?? column.type;
    return type === undefined ? { name: column.name } : { name: column.name, type };
  });
  for (const column of resource.inferredColumns) {
    if (!names.has(column.name.toLowerCase())) columns.push({ name: column.name, type: column.dataType });
  }
  return columns;
}

function resourceRelation(resource: DbtNode | DbtSourceNode, profile?: DbtProfile): ResolvedRelation {
  const identifier = resource.resourceType === "source" ? resource.identifier : resource.alias;
  const parts = [resource.database ?? profile?.database, resource.schema || profile?.schema, identifier].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return { nameParts: parts, columns: resourceColumns(resource) };
}

function literalArgument(call: TemplateCall, name: string): string | undefined {
  const named = call.kwargs?.find((argument) => argument.name === name)?.value;
  return named === null ? undefined : named;
}

class ProjectTemplateProvider extends DbtTemplateProvider {
  override readonly world = "closed" as const;

  constructor(
    private readonly context: ProjectContext,
    private readonly currentNode?: DbtNode,
  ) {
    super();
  }

  override columnsFor(parts: string[], dialect?: string): Column[] | undefined {
    return this.context.schema.columnsFor(parts, dialect);
  }

  override tables(dialect?: string): string[] {
    return this.context.schema.tables(dialect);
  }

  override relationOf(call: TemplateCall): ResolvedRelation | undefined {
    const target = this.resolveCall(call);
    return target ? resourceRelation(target, this.context.profile) : super.relationOf(call);
  }

  override templateCandidates(call: TemplateCall, argIndex: number): TemplateCandidate[] {
    const name = call.name.toLowerCase();
    if (name === "doc") {
      const docs = this.context.discovered.docs;
      const currentPackage = this.currentNode?.packageName ?? this.context.project.config.name;
      const rootPackage = this.context.project.config.name;
      const requestedPackage = call.args[1] ?? literalArgument(call, "package") ?? undefined;
      if (argIndex === 0) {
        return docs
          .filter((doc) => requestedPackage === undefined || doc.packageName === requestedPackage)
          .map((doc) => {
            const preferred = findDocsBlock(docs, doc.name, currentPackage, rootPackage, requestedPackage);
            const label = requestedPackage !== undefined || preferred?.packageName === doc.packageName ? doc.name : `${doc.packageName}.${doc.name}`;
            return { label, detail: `${doc.packageName} · ${doc.relativePath}` };
          });
      }
      if (argIndex === 1) {
        const requestedName = call.args[0] ?? literalArgument(call, "name");
        const blockName = requestedName?.split(".").at(-1);
        return [...new Set(docs.filter((doc) => blockName === undefined || doc.name === blockName).map((doc) => doc.packageName))].map((packageName) => ({
          label: packageName,
          detail: "dbt package",
        }));
      }
    }
    if (name === "ref") {
      const packageName = call.packageParts?.join(".") ?? literalArgument(call, "package") ?? (call.args.length > 1 ? (call.args[0] ?? undefined) : undefined);
      const candidates = selectRefCandidates(
        this.context.discovered.nodes.filter((node) => ["model", "seed", "snapshot"].includes(node.resourceType) && node.config.enabled !== false),
        this.context.project,
        this.currentNode?.packageName ?? this.context.project.config.name,
        packageName,
      );
      return candidates.map((node) => ({
        label: node.packageName === (this.currentNode?.packageName ?? this.context.project.config.name) ? node.name : `${node.packageName}.${node.name}`,
        detail: node.version === undefined ? node.path : `${node.path} · v${node.version}`,
      }));
    }
    if (name === "source") {
      const sourceName = call.args[0] ?? literalArgument(call, "source_name");
      const sources = this.context.discovered.sources.filter(
        (source) =>
          source.packageName === (this.currentNode?.packageName ?? this.context.project.config.name) &&
          (argIndex !== 1 || sourceName === undefined || source.sourceName === sourceName),
      );
      return [
        ...new Map(
          sources.map((source) => [
            argIndex === 1 ? source.name : source.sourceName,
            { label: argIndex === 1 ? source.name : source.sourceName, detail: source.schema },
          ]),
        ).values(),
      ];
    }
    if (argIndex === -1) {
      const builtins = ["config", "doc", "env_var", "log", "ref", "return", "source", "var"].map((label) => ({ label, detail: "dbt macro" }));
      const macros = this.context.discovered.macroFiles.flatMap((file) => {
        const names: TemplateCandidate[] = [];
        for (const match of file.source.matchAll(/\{%[-+]?\s*macro\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
          if (match[1]) names.push({ label: match[1], detail: file.packageName });
        }
        return names;
      });
      return [...new Map([...builtins, ...macros].map((candidate) => [candidate.label, candidate])).values()];
    }
    return [];
  }

  resolveCall(call: TemplateCall): DbtNode | DbtSourceNode | undefined {
    const name = call.name.toLowerCase();
    if (name === "ref") {
      const packageName = call.packageParts?.join(".") ?? literalArgument(call, "package") ?? (call.args.length > 1 ? (call.args[0] ?? undefined) : undefined);
      const modelName = literalArgument(call, "name") ?? call.args.at(-1) ?? undefined;
      if (!modelName) return undefined;
      const version = literalArgument(call, "version") ?? literalArgument(call, "v");
      const candidates = selectRefCandidates(
        this.context.discovered.nodes.filter((node) => ["model", "seed", "snapshot"].includes(node.resourceType) && node.name === modelName),
        this.context.project,
        this.currentNode?.packageName ?? this.context.project.config.name,
        packageName,
      );
      if (version !== undefined) return candidates.find((node) => String(node.version) === version);
      return (
        candidates.find((node) => node.version === undefined) ??
        candidates.find((node) => node.version !== undefined && String(node.version) === String(node.latestVersion)) ??
        (candidates.length === 1 ? candidates[0] : undefined)
      );
    }
    if (name === "source") {
      const sourceName = call.args[0] ?? literalArgument(call, "source_name");
      const tableName = call.args[1] ?? literalArgument(call, "table_name");
      if (!sourceName || !tableName) return undefined;
      const local = this.context.discovered.sources.filter(
        (source) =>
          source.packageName === (this.currentNode?.packageName ?? this.context.project.config.name) &&
          source.sourceName === sourceName &&
          source.name === tableName,
      );
      return local.length === 1 ? local[0] : undefined;
    }
    return undefined;
  }
}

async function projectContext(root: string, options: DbtLanguageServerOptions): Promise<ProjectContext | undefined> {
  let projectFile: string;
  try {
    const configuredDirectory = configuredProjectDirectory(options.projectDirectory);
    projectFile = configuredDirectory === undefined ? await findProjectFile(root) : path.join(path.resolve(configuredDirectory), "dbt_project.yml");
  } catch {
    return undefined;
  }
  const project = await loadProject(path.dirname(projectFile), {
    ...(options.variables ? { variables: options.variables } : {}),
    ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
  });
  let profile: DbtProfile | undefined;
  try {
    profile = await loadProfile(project, {
      ...(options.profilesDirectory ? { profilesDirectory: options.profilesDirectory } : {}),
      ...(options.profileName ? { profileName: options.profileName } : {}),
      ...(options.targetName ? { targetName: options.targetName } : {}),
      ...(options.variables ? { variables: options.variables } : {}),
    });
  } catch {
    profile = undefined;
  }
  const target = profile
    ? {
        ...profile.target,
        profile_name: profile.profileName,
        name: profile.targetName,
        type: profile.adapterType,
        schema: profile.schema,
        threads: profile.threads,
        ...(profile.database !== undefined && profile.target.database === undefined ? { database: profile.database } : {}),
        ...(profile.adapterType === "bigquery"
          ? {
              ...(profile.target.dataset === undefined ? { dataset: profile.schema } : {}),
              ...(profile.target.project === undefined && profile.database !== undefined ? { project: profile.database } : {}),
            }
          : {}),
      }
    : undefined;
  const discovered = await discoverProject(project, {
    ...(profile && target ? { schema: profile.schema, targetName: profile.targetName, target } : {}),
    ...(profile?.database === undefined ? {} : { database: profile.database }),
    ...(options.variables ? { variables: options.variables } : {}),
  });
  checkDbtVersionRequirements(discovered.resourceProjects, {
    ...(options.noVersionCheck === undefined ? {} : { noVersionCheck: options.noVersionCheck }),
    ...(options.versionCheck === undefined ? {} : { versionCheck: options.versionCheck }),
    ...(options.userSettingsFlags === undefined ? {} : { userSettingsFlags: options.userSettingsFlags }),
  });
  let dialect: Dialect = "duckdb";
  if (profile) {
    try {
      const resolvedDialect = resolveDialect(profile.adapterType);
      if (resolvedDialect) dialect = resolvedDialect;
    } catch {
      dialect = "duckdb";
    }
  }
  const schemaMapping = schemaMappingForResources({
    nodes: discovered.nodes,
    sources: discovered.sources,
    ...(profile?.database === undefined ? {} : { defaultDatabase: profile.database }),
    ...(profile?.schema === undefined ? {} : { defaultSchema: profile.schema }),
    inferSeeds: true,
  });
  return { root: project.root, project, discovered, ...(profile ? { profile } : {}), dialect, schema: new Schema(schemaMapping), schemaMapping };
}

function yamlDiagnostics(text: string): Array<Record<string, unknown>> {
  const document = parseYamlDocument(text, { uniqueKeys: true, prettyErrors: true });
  return document.errors.map((error) => {
    const first = error.linePos?.[0];
    const line = Math.max(0, (first?.line ?? 1) - 1);
    const character = Math.max(0, (first?.col ?? 1) - 1);
    return {
      range: { start: { line, character }, end: { line, character: character + 1 } },
      severity: 1,
      source: "dbt-typescript",
      code: "YAML_PARSE",
      message: error.message,
    };
  });
}

function lspKind(kind: string): number {
  if (kind === "function") return 12;
  if (kind === "table" || kind === "alias") return 7;
  if (kind === "cte" || kind === "subquery") return 23;
  if (kind === "column") return 8;
  if (kind === "variable" || kind === "parameter") return 13;
  return 8;
}

function macroDefinition(context: ProjectContext, name: string, packageName?: string): Record<string, unknown> | undefined {
  const candidates = context.discovered.macroFiles.filter((file) => packageName === undefined || file.packageName === packageName);
  for (const file of candidates) {
    const match = [...file.source.matchAll(/\{%[-+]?\s*macro\s+([A-Za-z_][A-Za-z0-9_]*)/g)].find((candidate) => candidate[1] === name);
    if (!match) continue;
    const offset = (match.index ?? 0) + (match[0]?.lastIndexOf(name) ?? 0);
    const before = file.source.slice(0, offset);
    const line = before.split("\n").length - 1;
    const column = offset - (before.lastIndexOf("\n") + 1);
    const uri = pathToFileURL(file.absolutePath).toString();
    return { uri, range: { start: { line, character: column }, end: { line, character: column + name.length } } };
  }
  return undefined;
}

function docsBlockLocation(context: ProjectContext, name: string, currentPackage: string, requestedPackage?: string): Record<string, unknown> | undefined {
  const block = findDocsBlock(context.discovered.docs, name, currentPackage, context.project.config.name, requestedPackage);
  if (!block) return undefined;
  let source: string;
  try {
    source = readFileSync(block.absolutePath, "utf8");
  } catch {
    return undefined;
  }
  const pattern = /\{%[-+]?\s*docs\s+([A-Za-z_][A-Za-z0-9_]*)\s*[-+]?%\}/g;
  for (const match of source.matchAll(pattern)) {
    if (match[1] !== block.name) continue;
    const offset = (match.index ?? 0) + (match[0]?.lastIndexOf(block.name) ?? 0);
    const before = source.slice(0, offset);
    const line = before.split("\n").length;
    const column = offset - (before.lastIndexOf("\n") + 1);
    return {
      uri: pathToFileURL(block.absolutePath).toString(),
      range: rangeFromLineColumns(line, column, line, column + block.name.length),
    };
  }
  return undefined;
}

class DbtLanguageServer {
  private context: ProjectContext | undefined;
  private rootDirectory: string;
  private documents = new Map<string, OpenDocument>();
  private projectDocuments = new Map<string, { document: SqlDocument; provider: DbtTemplateProvider }>();
  private inputBuffer = Buffer.alloc(0);
  private queue: Promise<void> = Promise.resolve();
  private shutdownRequested = false;
  private finish: ((exitCode: number) => void) | undefined;
  private dataHandler?: (chunk: Buffer) => void;
  private endHandler?: () => void;
  private errorHandler?: (error: Error) => void;

  private traceProtocol(phase: string, message?: JsonRpcMessage): void {
    if (process.env.DBT_LSP_DEBUG_PROTOCOL !== "1") return;
    const detail = message ? ` ${message.method ?? "notification"}${message.id === undefined ? "" : ` id=${message.id}`}` : "";
    process.stderr.write(`[lsp-debug] ${phase}${detail}\n`);
  }

  constructor(private readonly options: DbtLanguageServerOptions) {
    this.rootDirectory = path.resolve(configuredProjectDirectory(options.projectDirectory) ?? process.cwd());
  }

  start(): Promise<number> {
    return new Promise((resolve) => {
      this.finish = resolve;
      this.dataHandler = (chunk) => this.receive(chunk);
      this.endHandler = () => this.finishOnce(this.shutdownRequested ? 0 : 1);
      this.errorHandler = (error) => {
        process.stderr.write(`${redactDbtSecretValues(error.message)}\n`);
        this.finishOnce(1);
      };
      process.stdin.on("data", this.dataHandler);
      process.stdin.on("end", this.endHandler);
      process.stdin.on("error", this.errorHandler);
      process.stdin.resume();
    });
  }

  private finishOnce(exitCode: number): void {
    if (!this.finish) return;
    const finish = this.finish;
    this.finish = undefined;
    if (this.dataHandler) process.stdin.off("data", this.dataHandler);
    if (this.endHandler) process.stdin.off("end", this.endHandler);
    if (this.errorHandler) process.stdin.off("error", this.errorHandler);
    process.stdin.pause();
    finish(exitCode);
  }

  private receive(chunk: Buffer): void {
    this.traceProtocol(`receive ${chunk.length} bytes`);
    this.inputBuffer = Buffer.concat([this.inputBuffer, chunk]);
    while (true) {
      const headerEnd = this.inputBuffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.inputBuffer.subarray(0, headerEnd).toString("ascii");
      const contentLength = Number(/(?:^|\r\n)Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        this.inputBuffer = this.inputBuffer.subarray(headerEnd + 4);
        continue;
      }
      const bodyStart = headerEnd + 4;
      if (this.inputBuffer.length < bodyStart + contentLength) return;
      const body = this.inputBuffer.subarray(bodyStart, bodyStart + contentLength);
      this.inputBuffer = this.inputBuffer.subarray(bodyStart + contentLength);
      try {
        const message = JSON.parse(body.toString("utf8")) as JsonRpcMessage;
        this.traceProtocol("parsed", message);
        this.queue = this.queue
          .then(() => {
            this.traceProtocol("handle:start", message);
            return this.handle(message);
          })
          .then(() => this.traceProtocol("handle:done", message))
          .catch((error: unknown) => {
            const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
            this.traceProtocol("handle:error", message);
            process.stderr.write(`${redactDbtSecretValues(detail)}\n`);
            if (message.id !== undefined) this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Internal language server error" } });
          });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        process.stderr.write(`${redactDbtSecretValues(detail)}\n`);
      }
    }
  }

  private send(message: JsonRpcMessage): void {
    this.traceProtocol("send", message);
    const safeMessage: JsonRpcMessage = {
      ...message,
      ...(message.params === undefined ? {} : { params: redactLspPayload(message.params) }),
      ...(message.result === undefined ? {} : { result: redactLspPayload(message.result) }),
      ...(message.error === undefined ? {} : { error: redactLspPayload(message.error) as NonNullable<JsonRpcMessage["error"]> }),
    };
    const body = Buffer.from(JSON.stringify(safeMessage), "utf8");
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private respond(id: string | number | null | undefined, result: unknown): void {
    if (id === undefined) return;
    this.send({ jsonrpc: "2.0", id, result });
  }

  private async handle(message: JsonRpcMessage): Promise<void> {
    const params = asRecord(message.params);
    switch (message.method) {
      case "initialize": {
        const folders = Array.isArray(params.workspaceFolders) ? params.workspaceFolders : [];
        const folderUri = asRecord(folders[0]).uri;
        const rootUri = typeof params.rootUri === "string" ? params.rootUri : typeof folderUri === "string" ? folderUri : undefined;
        this.rootDirectory = path.resolve(
          configuredProjectDirectory(this.options.projectDirectory) ?? (rootUri ? (uriPath(rootUri) ?? process.cwd()) : process.cwd()),
        );
        try {
          this.context = await projectContext(this.rootDirectory, this.options);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          this.notify("window/logMessage", { type: 2, message: `Project index is unavailable: ${detail}` });
        }
        this.respond(message.id, {
          capabilities: {
            textDocumentSync: { openClose: true, change: 2 },
            completionProvider: { resolveProvider: false, triggerCharacters: [".", "'", '"', "{", "_"] },
            hoverProvider: true,
            definitionProvider: true,
            referencesProvider: true,
            documentSymbolProvider: true,
            codeLensProvider: { resolveProvider: false },
            executeCommandProvider: { commands: ["dbt-typescript.previewCte"] },
          },
          serverInfo: { name: "dbt-typescript", version: "0.1.0" },
        });
        return;
      }
      case "initialized":
        return;
      case "shutdown":
        this.shutdownRequested = true;
        this.respond(message.id, null);
        return;
      case "exit":
        this.finishOnce(this.shutdownRequested ? 0 : 1);
        return;
      case "textDocument/didOpen":
        this.openDocument(asRecord(params.textDocument));
        return;
      case "textDocument/didChange":
        this.changeDocument(asRecord(params.textDocument), params.contentChanges);
        return;
      case "textDocument/didClose": {
        const textDocument = asRecord(params.textDocument);
        if (typeof textDocument.uri === "string") {
          this.documents.delete(textDocument.uri);
          this.notify("textDocument/publishDiagnostics", { uri: textDocument.uri, diagnostics: [] });
        }
        return;
      }
      case "textDocument/completion":
        this.respond(message.id, this.completion(params));
        return;
      case "textDocument/hover":
        this.respond(message.id, this.hover(params));
        return;
      case "textDocument/definition":
        this.respond(message.id, this.definition(params));
        return;
      case "textDocument/references":
        this.respond(message.id, this.references(params));
        return;
      case "textDocument/documentSymbol":
        this.respond(message.id, this.documentSymbols(params));
        return;
      case "textDocument/codeLens":
        this.respond(message.id, this.cteCodeLenses(params));
        return;
      case "workspace/executeCommand": {
        const command = typeof params.command === "string" ? params.command : "";
        if (command !== "dbt-typescript.previewCte") {
          if (message.id !== undefined) this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `Unsupported command: ${command}` } });
          return;
        }
        try {
          const args = Array.isArray(params.arguments) ? params.arguments : [];
          this.respond(message.id, await this.previewCte(args[0]));
        } catch (error) {
          if (message.id !== undefined)
            this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32001, message: error instanceof Error ? error.message : String(error) } });
        }
        return;
      }
      default:
        if (message.id !== undefined)
          this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method ?? ""}` } });
    }
  }

  private providerFor(node?: DbtNode): DbtTemplateProvider {
    return this.context ? new ProjectTemplateProvider(this.context, node) : new DbtTemplateProvider();
  }

  private openDocument(input: Record<string, unknown>): void {
    const uri = typeof input.uri === "string" ? input.uri : undefined;
    const text = typeof input.text === "string" ? input.text : undefined;
    if (!uri || text === undefined) return;
    const filePath = uriPath(uri);
    if (!filePath) return;
    const ext = path.extname(filePath).toLowerCase();
    const kind = [".yml", ".yaml"].includes(ext) ? "yaml" : ".sql" === ext ? "sql" : undefined;
    if (!kind) return;
    const version = typeof input.version === "number" ? input.version : 0;
    const resources = this.context ? [...this.context.discovered.nodes, ...this.context.discovered.disabledNodes] : [];
    const node =
      kind === "sql"
        ? resources.find((candidate) => candidate.language === "sql" && path.resolve(candidate.rootPath, candidate.originalFilePath) === path.resolve(filePath))
        : undefined;
    const provider = kind === "sql" ? this.providerFor(node) : undefined;
    const sqlDocument =
      kind === "sql"
        ? SqlDocument.create(text, this.context?.dialect ?? "duckdb", {
            uri,
            version,
            templating: minijinja(),
            ...(provider ? { provider } : {}),
          })
        : undefined;
    const open: OpenDocument = {
      uri,
      filePath,
      text,
      version,
      kind,
      ...(sqlDocument ? { sqlDocument } : {}),
      ...(provider ? { provider } : {}),
      ...(node ? { node } : {}),
    };
    this.documents.set(uri, open);
    this.publishDiagnostics(open);
  }

  private changeDocument(input: Record<string, unknown>, changesValue: unknown): void {
    const uri = typeof input.uri === "string" ? input.uri : undefined;
    const open = uri ? this.documents.get(uri) : undefined;
    if (!open || !Array.isArray(changesValue)) return;
    const changes = changesValue.map(asRecord);
    let text = open.text;
    for (const change of changes) {
      if (typeof change.text !== "string") continue;
      const range = asRecord(change.range);
      if (Object.keys(range).length === 0) {
        text = change.text;
        continue;
      }
      const start = asRecord(range.start);
      const end = asRecord(range.end);
      const offset = (position: Record<string, unknown>): number => {
        const line = typeof position.line === "number" ? Math.max(0, position.line) : 0;
        const character = typeof position.character === "number" ? Math.max(0, position.character) : 0;
        let currentLine = 0;
        let lineStart = 0;
        for (let index = 0; index < text.length && currentLine < line; index += 1) {
          if (text[index] === "\n") {
            currentLine += 1;
            lineStart = index + 1;
          }
        }
        if (currentLine < line) return text.length;
        const newline = text.indexOf("\n", lineStart);
        const lineEnd = newline < 0 ? text.length : newline > lineStart && text[newline - 1] === "\r" ? newline - 1 : newline;
        return Math.min(lineEnd, lineStart + character);
      };
      const startOffset = offset(start);
      const endOffset = offset(end);
      text = `${text.slice(0, startOffset)}${change.text}${text.slice(Math.max(startOffset, endOffset))}`;
    }
    const version = typeof input.version === "number" ? input.version : open.version + 1;
    const sqlDocument = open.sqlDocument?.withText(text, version);
    const updated: OpenDocument = { ...open, text, version, ...(sqlDocument ? { sqlDocument } : {}) };
    this.documents.set(open.uri, updated);
    this.publishDiagnostics(updated);
  }

  private publishDiagnostics(open: OpenDocument): void {
    if (open.kind === "yaml") {
      this.notify("textDocument/publishDiagnostics", { uri: open.uri, version: open.version, diagnostics: yamlDiagnostics(open.text) });
      return;
    }
    const document = open.sqlDocument;
    if (!document) return;
    const mode: StaticAnalysisMode = this.options.staticAnalysis ?? open.node?.config.staticAnalysis ?? "baseline";
    if (mode === "off") {
      this.notify("textDocument/publishDiagnostics", { uri: open.uri, version: open.version, diagnostics: [] });
      return;
    }
    const diagnostics = mode === "strict" ? document.unionDiagnostics(open.provider) : document.diagnostics;
    const output = diagnostics.map((diagnostic) => {
      const endLine = "endLine" in diagnostic ? diagnostic.endLine : diagnostic.line;
      const endColumn = "endColumn" in diagnostic ? diagnostic.endColumn : diagnostic.column + Math.max(1, diagnostic.length);
      return {
        range: rangeFromLineColumns(diagnostic.line, diagnostic.column, endLine, endColumn),
        severity: mode === "strict" ? 1 : 2,
        source: "dbt-typescript",
        code: "kind" in diagnostic ? diagnostic.kind : "SQL_SYNTAX",
        message: diagnostic.message,
      };
    });
    this.notify("textDocument/publishDiagnostics", { uri: open.uri, version: open.version, diagnostics: output });
  }

  private requestDocument(params: unknown): { open?: OpenDocument; position?: LspPosition; offset?: number } {
    const input = asRecord(params);
    const textDocument = asRecord(input.textDocument);
    const uri = typeof textDocument.uri === "string" ? textDocument.uri : "";
    const open = this.documents.get(uri);
    const rawPosition = asRecord(input.position);
    const position =
      typeof rawPosition.line === "number" && typeof rawPosition.character === "number"
        ? { line: rawPosition.line, character: rawPosition.character }
        : undefined;
    const offset = open?.sqlDocument && position ? positionOffset(open.sqlDocument, position) : undefined;
    return { ...(open ? { open } : {}), ...(position ? { position } : {}), ...(offset === undefined ? {} : { offset }) };
  }

  private completion(params: unknown): unknown {
    const request = this.requestDocument(params);
    const open = request.open;
    const document = open?.sqlDocument;
    if (!open || !document || request.offset === undefined) return { isIncomplete: false, items: [] };
    const candidates = completeAt(document, request.offset, open.provider);
    const kindMap: Record<string, number> = { keyword: 14, column: 5, table: 7, cte: 7, namespace: 9, function: 3, template: 6 };
    const items = candidates.map((candidate) => ({
      label: candidate.label,
      kind: kindMap[candidate.kind] ?? 1,
      ...(candidate.detail ? { detail: candidate.detail } : {}),
      ...(candidate.documentation ? { documentation: { kind: "markdown", value: candidate.documentation } } : {}),
      ...(candidates.replaceRange
        ? {
            textEdit: {
              range: rangeFromOffsets(document, candidates.replaceRange.start, candidates.replaceRange.end),
              newText: candidate.label,
            },
          }
        : {}),
    }));
    return { isIncomplete: false, items };
  }

  private hover(params: unknown): unknown {
    const request = this.requestDocument(params);
    const open = request.open;
    const document = open?.sqlDocument;
    if (!document || request.offset === undefined || !open?.provider) return null;
    const target = this.templateTargetAt(open, request.offset);
    if (target) return this.relationHover(target);
    const cte = this.cteHover(document, request.offset, open.provider);
    if (cte) return cte;
    const hit = document.nodeAt(request.offset);
    if (!hit) return null;
    const type = formatType(document.analyze(open.provider).types.typeOf(hit.expr, hit.scope));
    if (type.toLowerCase() === "unknown") return null;
    const occurrence = document.referencesAt(request.offset, open.provider);
    const title = occurrence?.symbol ?? "value";
    const lineage = document.lineageAt(request.offset, open.provider);
    const origins = lineage ? lineageOrigins(lineage) : [];
    const lineageDetails = origins.length > 0 ? `\n\nLineage: ${origins.map((origin) => `\`${origin}\``).join(", ")}` : "";
    return { contents: { kind: "markdown", value: `**${title}**: \`${type}\`${lineageDetails}` } };
  }

  private relationHover(resource: DbtNode | DbtSourceNode): Record<string, unknown> {
    const title = resource.resourceType === "source" ? `${resource.sourceName}.${resource.name}` : `${resource.packageName}.${resource.name}`;
    const relation = resourceRelation(resource, this.context?.profile).nameParts.join(".");
    const columns = resourceColumns(resource);
    const schema =
      columns.length > 0
        ? ["| Column | Type |", "| --- | --- |", ...columns.map((column) => `| \`${column.name}\` | \`${column.type ?? "unknown"}\` |`)].join("\n")
        : "Column details appear when project or inferred schema is available.";
    return { contents: { kind: "markdown", value: `**${title}**\n\nRelation: \`${relation}\`\n\n${schema}` } };
  }

  private cteHover(document: SqlDocument, offset: number, provider: DbtTemplateProvider): Record<string, unknown> | undefined {
    const occurrence = document.referencesAt(offset, provider);
    if (occurrence?.kind !== "cte" || !occurrence.declaration) return undefined;
    const cte = cteForDeclaration(document, provider, occurrence.declaration);
    if (!cte) return undefined;
    const name = document.text.slice(cte.declarationSpan.start, cte.declarationSpan.end);
    const columns = cte.columns.length > 0 ? cte.columns.map((column) => `\`${column.name}\``).join(", ") : "Output columns are available after SQL analysis.";
    return { contents: { kind: "markdown", value: `**CTE ${name}**\n\nColumns: ${columns}` } };
  }

  private cteCodeLenses(params: unknown): Array<Record<string, unknown>> {
    const input = asRecord(params);
    const textDocument = asRecord(input.textDocument);
    const uri = typeof textDocument.uri === "string" ? textDocument.uri : "";
    const open = this.documents.get(uri);
    const document = open?.sqlDocument;
    if (
      open?.node?.resourceType !== "model" ||
      open.node.config.enabled === false ||
      !document ||
      this.options.staticAnalysis === "off" ||
      open.node.config.staticAnalysis === "off"
    )
      return [];
    return document.ast.ctes.flatMap((cte) => {
      const start = cte.nameCst?.start?.start;
      const stop = cte.nameCst?.stop?.stop;
      if (start === undefined || stop === undefined || stop < start) return [];
      const name = document.text.slice(start, stop + 1);
      return [
        {
          range: rangeFromOffsets(document, start, stop + 1),
          command: {
            title: `Preview CTE: ${name}`,
            command: "dbt-typescript.previewCte",
            arguments: [{ uri: open.uri, name: cte.name, limit: 100 }],
          },
        },
      ];
    });
  }

  private async previewCte(argument: unknown): Promise<Record<string, unknown>> {
    const input = asRecord(argument);
    const uri = typeof input.uri === "string" ? input.uri : "";
    const name = typeof input.name === "string" ? input.name : "";
    const requestedLimit = input.limit === undefined ? 100 : Number(input.limit);
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 500) {
      throw new Error("CTE preview row limit must be between 1 and 500");
    }
    const open = this.documents.get(uri);
    const node = open?.node;
    const context = this.context;
    if (!open || !node || node.resourceType !== "model" || node.config.enabled === false || !context)
      throw new Error("Open an enabled dbt model before previewing a CTE");
    const profile = context.profile;
    if (!profile) throw new Error("CTE preview requires a configured profile and target");
    const mode = this.options.staticAnalysis ?? node.config.staticAnalysis ?? "baseline";
    if (mode === "off") throw new Error("CTE preview is available when static analysis is enabled");
    const adapter = await createAdapterForProfile(profile, { baseDirectory: context.root });
    if (!adapter) throw new Error(`No adapter is registered for ${profile.adapterType}`);

    const nodes = context.discovered.nodes.map((candidate) => {
      const copy = { ...candidate };
      if (candidate.uniqueId === node.uniqueId) copy.rawCode = open.text;
      delete copy.compiledCode;
      return copy;
    });
    const discovered: DiscoveredProject = { ...context.discovered, nodes };
    try {
      await adapter.connect(profile, context.discovered.catalogs);
      const compilation = await compileProject({
        discovered,
        project: context.project,
        profile,
        adapter,
        selectedIds: new Set([node.uniqueId]),
        ...(this.options.variables ? { variables: this.options.variables } : {}),
        which: "show",
        execute: true,
        skipStaticAnalysis: true,
      });
      const failed = compilation.errors.find((entry) => entry.node.uniqueId === node.uniqueId);
      if (failed) throw failed.error;
      const compiled = compilation.selected.find((candidate) => candidate.uniqueId === node.uniqueId)?.compiledCode;
      if (!compiled) throw new Error(`Model ${node.name} did not produce compiled SQL`);
      const compiledDocument = SqlDocument.create(compiled, context.dialect);
      const requestedName = displayName(name, context.dialect).toLowerCase();
      const cte = compiledDocument.ast.ctes.find((candidate) => displayName(candidate.name, context.dialect).toLowerCase() === requestedName);
      const stop = cte?.cst.stop?.stop;
      if (!cte || stop === undefined || stop < 0) throw new Error(`CTE ${JSON.stringify(name)} was not found in compiled model SQL`);
      const prefix = compiled
        .slice(0, stop + 1)
        .trimEnd()
        .replace(/;+\s*$/, "");
      const nameStart = cte.nameCst?.start?.start;
      const nameStop = cte.nameCst?.stop?.stop;
      const relationName =
        nameStart !== undefined && nameStop !== undefined && nameStop >= nameStart ? compiled.slice(nameStart, nameStop + 1) : adapter.quote(cte.name);
      const query =
        context.dialect === "tsql"
          ? `${prefix}\nSELECT TOP (${requestedLimit}) * FROM ${relationName}`
          : `${prefix}\nSELECT * FROM ${relationName} LIMIT ${requestedLimit}`;
      const result = await adapter.execute(query, { fetch: true });
      return {
        cte: cte.name,
        sql: query,
        columns: result.columns,
        rows: result.rows.map((row) => row.map(lspJsonValue)),
        rowCount: result.rowCount,
      };
    } finally {
      await adapter.close();
    }
  }

  private definition(params: unknown): unknown {
    const request = this.requestDocument(params);
    const open = request.open;
    const document = open?.sqlDocument;
    if (!open || !document || request.offset === undefined) return null;
    const template = this.templateDefinition(open, request.offset);
    if (template) return template;
    const occurrences = document.referencesAt(request.offset, open.provider);
    const cteDeclaration =
      occurrences?.kind === "cte" && occurrences.declaration ? cteForDeclaration(document, open.provider, occurrences.declaration)?.declarationSpan : undefined;
    const declaration = cteDeclaration ?? occurrences?.declaration ?? occurrences?.occurrences.find((occurrence) => occurrence.role === "declaration")?.span;
    if (!declaration) return null;
    return {
      uri: open.uri,
      range: rangeFromOffsets(document, declaration.start, declaration.end),
    };
  }

  private templateDefinition(open: OpenDocument, offset: number): unknown {
    const document = open.sqlDocument;
    const context = this.context;
    if (!document?.templated || !context) return undefined;
    for (const tag of document.templated.tags) {
      if (tag.kind !== "call" || offset < tag.tagSpan.start || offset > tag.tagSpan.end) continue;
      if (tag.name.toLowerCase() === "doc") {
        const call = templateCallFromTag(document, tag);
        const name = literalArgument(call, "name") ?? call.args[0] ?? undefined;
        const requestedPackage = literalArgument(call, "package") ?? call.args[1] ?? undefined;
        if (name) {
          const location = docsBlockLocation(context, name, open.node?.packageName ?? context.project.config.name, requestedPackage ?? undefined);
          if (location) return location;
        }
      }
      if (tag.name === "ref" || tag.name === "source") {
        const target = open.provider instanceof ProjectTemplateProvider ? open.provider.resolveCall(templateCallFromTag(document, tag)) : undefined;
        if (target)
          return {
            uri: pathToFileURL(path.resolve(target.rootPath, target.originalFilePath)).toString(),
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          };
      }
      const macro = macroDefinition(context, tag.name, tag.packageName);
      if (macro) return macro;
    }
    return undefined;
  }

  private references(params: unknown): unknown {
    const request = this.requestDocument(params);
    const open = request.open;
    const document = open?.sqlDocument;
    if (!open || !document || request.offset === undefined) return [];
    const target = this.templateTargetAt(open, request.offset);
    if (target) {
      const context = asRecord(params).context;
      return this.projectReferences(target, asRecord(context).includeDeclaration !== false);
    }
    const occurrences = document.referencesAt(request.offset, open.provider);
    if (!occurrences) return [];
    const includeDeclaration = asRecord(params).context;
    const wantsDeclaration = asRecord(includeDeclaration).includeDeclaration !== false;
    return occurrences.occurrences
      .filter((occurrence) => wantsDeclaration || occurrence.role !== "declaration")
      .map((occurrence) => ({ uri: open.uri, range: rangeFromOffsets(document, occurrence.span.start, occurrence.span.end) }));
  }

  private templateTargetAt(open: OpenDocument, offset: number): DbtNode | DbtSourceNode | undefined {
    const document = open.sqlDocument;
    if (!document?.templated || !(open.provider instanceof ProjectTemplateProvider)) return undefined;
    for (const tag of document.templated.tags) {
      if (tag.kind !== "call" || !["ref", "source"].includes(tag.name.toLowerCase())) continue;
      if (offset < tag.tagSpan.start || offset > tag.tagSpan.end) continue;
      return open.provider.resolveCall(templateCallFromTag(document, tag));
    }
    return undefined;
  }

  private projectReferences(target: DbtNode | DbtSourceNode, includeDeclaration: boolean): Array<Record<string, unknown>> {
    const context = this.context;
    if (!context) return [];
    const locations = new Map<string, Record<string, unknown>>();
    const openDocuments = new Map<string, OpenDocument>();
    for (const document of this.documents.values()) {
      if (document.kind === "sql") openDocuments.set(path.resolve(document.filePath), document);
    }
    for (const node of context.discovered.nodes) {
      if (node.resourceType === "test" && node.testType === "generic") continue;
      if (!["model", "analysis", "snapshot", "test"].includes(node.resourceType) || node.language !== "sql") continue;
      const filePath = path.resolve(node.rootPath, node.originalFilePath);
      const open = openDocuments.get(filePath);
      let indexed = this.projectDocuments.get(node.uniqueId);
      if (!open?.sqlDocument && !indexed) {
        const uri = pathToFileURL(filePath).toString();
        const provider = this.providerFor(node);
        indexed = {
          provider,
          document: SqlDocument.create(node.rawCode, context.dialect, { uri, templating: minijinja(), provider }),
        };
        this.projectDocuments.set(node.uniqueId, indexed);
      }
      const document = open?.sqlDocument ?? indexed?.document;
      const provider = open?.provider ?? indexed?.provider;
      if (!document?.templated || !(provider instanceof ProjectTemplateProvider)) continue;
      for (const tag of document.templated.tags) {
        if (tag.kind !== "call" || !["ref", "source"].includes(tag.name.toLowerCase())) continue;
        const call = templateCallFromTag(document, tag);
        const resolved = provider.resolveCall(call);
        if (resolved?.uniqueId !== target.uniqueId) continue;
        const span = templateReferenceSpan(document, tag, call);
        const uri = document.uri ?? pathToFileURL(filePath).toString();
        const key = `${uri}:${span.start}:${span.end}`;
        locations.set(key, { uri, range: rangeFromOffsets(document, span.start, span.end) });
      }
    }
    if (includeDeclaration) {
      const filePath = path.resolve(target.rootPath, target.originalFilePath);
      const uri = pathToFileURL(filePath).toString();
      locations.set(`${uri}:declaration`, { uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } });
    }
    return [...locations.values()];
  }

  private documentSymbols(params: unknown): unknown {
    const open = this.requestDocument(params).open;
    const document = open?.sqlDocument;
    if (!open || !document || !open.provider) return [];
    return document
      .analyze(open.provider)
      .symbols.filter((symbol) => symbol.modifiers.includes("declaration") || symbol.modifiers.includes("output"))
      .map((symbol) => ({
        name: symbol.name,
        kind: lspKind(symbol.kind),
        range: rangeFromOffsets(document, symbol.span.start, symbol.span.end),
        selectionRange: rangeFromOffsets(document, symbol.span.start, symbol.span.end),
        ...(symbol.type ? { detail: formatType(symbol.type) } : {}),
      }));
  }
}

export async function runDbtLanguageServer(options: DbtLanguageServerOptions = {}): Promise<number> {
  const userSettingsFlags = options.userSettingsFlags ?? (await loadUserSettingsFlags());
  return new DbtLanguageServer({ ...options, userSettingsFlags }).start();
}
