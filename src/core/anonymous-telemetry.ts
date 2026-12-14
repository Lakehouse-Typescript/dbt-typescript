import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { DBT_VERSION, ENGINE_VERSION } from "./version.js";

export interface AnonymousUsageTelemetryOptions {
  invocationId: string;
  command: string;
  projectRoot: string;
  invocationStartedAt: Date;
  profilesDirectory?: string;
  sendAnonymousUsageStats?: boolean;
  userSettingsFlags?: Record<string, unknown>;
}

export interface AnonymousUsageResourceResult {
  uniqueId: string;
  status: string;
  executionTime: number;
  compiledCode: string | null;
  skipped: boolean;
  skipReason?: string;
}

interface VortexEvent {
  typeUrl: string;
  body: Record<string, unknown>;
  encodedValue: Buffer;
  createdAt: Date;
}

interface ActiveUsageSession extends AnonymousUsageTelemetryOptions {
  projectName?: string;
  projectFlags?: Record<string, unknown>;
  profileConfig?: Record<string, unknown>;
  enabled: boolean;
  resourceEvents: VortexEvent[];
  finished: boolean;
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);
const DEFAULT_VORTEX_BASE_URL = "https://p.vx.dbt.com";
const DEFAULT_VORTEX_INGEST_ENDPOINT = "/v1/ingest/protobuf";

let activeSession: ActiveUsageSession | undefined;

function recordValue(record: Record<string, unknown> | undefined, key: string): unknown {
  if (!record) return undefined;
  if (Object.hasOwn(record, key)) return record[key];
  const normalized = key.toLowerCase();
  const actual = Object.keys(record).find((candidate) => candidate.toLowerCase() === normalized);
  return actual === undefined ? undefined : record[actual];
}

function booleanEnvironment(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined) return undefined;
  if (TRUE_VALUES.has(value)) return true;
  if (FALSE_VALUES.has(value)) return false;
  return undefined;
}

function optedOutByDoNotTrack(): boolean {
  const value = process.env.DO_NOT_TRACK?.trim().toLowerCase();
  return value !== undefined && TRUE_VALUES.has(value);
}

function usageStatsEnabled(session: ActiveUsageSession): boolean {
  if (optedOutByDoNotTrack()) return false;
  const candidates = [
    session.sendAnonymousUsageStats,
    booleanEnvironment("DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS"),
    recordValue(session.projectFlags, "send_anonymous_usage_stats"),
    recordValue(session.userSettingsFlags, "send_anonymous_usage_stats"),
    recordValue(session.profileConfig, "send_anonymous_usage_stats")
  ];
  return candidates.find((candidate): candidate is boolean => typeof candidate === "boolean") ?? true;
}

function encodeVarint(value: number | bigint): Buffer {
  let remaining = typeof value === "bigint" ? value : BigInt(value);
  if (remaining < 0) remaining = BigInt.asUintN(64, remaining);
  const bytes: number[] = [];
  while (remaining > 0x7fn) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function fieldKey(field: number, wireType: number): Buffer {
  return encodeVarint((field << 3) | wireType);
}

function bytesField(field: number, value: Buffer, includeEmpty = false): Buffer {
  if (value.length === 0 && !includeEmpty) return Buffer.alloc(0);
  return Buffer.concat([fieldKey(field, 2), encodeVarint(value.length), value]);
}

function stringField(field: number, value: string, includeEmpty = false): Buffer {
  return bytesField(field, Buffer.from(value, "utf8"), includeEmpty);
}

function integerField(field: number, value: number, includeZero = false): Buffer {
  if (value === 0 && !includeZero) return Buffer.alloc(0);
  return Buffer.concat([fieldKey(field, 0), encodeVarint(value)]);
}

function boolField(field: number, value: boolean): Buffer {
  return value ? Buffer.concat([fieldKey(field, 0), Buffer.from([1])]) : Buffer.alloc(0);
}

function doubleField(field: number, value: number): Buffer {
  if (value === 0) return Buffer.alloc(0);
  const encoded = Buffer.alloc(8);
  encoded.writeDoubleLE(value);
  return Buffer.concat([fieldKey(field, 1), encoded]);
}

function timestampMessage(value: Date): Buffer {
  const milliseconds = value.getTime();
  const seconds = Math.floor(milliseconds / 1000);
  const nanos = (milliseconds - seconds * 1000) * 1_000_000;
  return Buffer.concat([integerField(1, seconds), integerField(2, nanos)]);
}

function vortexEvent(typeName: string, body: Record<string, unknown>, encodedValue: Buffer, createdAt: Date): VortexEvent {
  return {
    typeUrl: `/v1.public.events.fusion.${typeName}`,
    body,
    encodedValue,
    createdAt
  };
}

function encodeVortexMessage(event: VortexEvent, sentAt: Date): Buffer {
  const anyMessage = Buffer.concat([
    stringField(1, event.typeUrl, true),
    bytesField(2, event.encodedValue, true)
  ]);
  return Buffer.concat([
    bytesField(1, anyMessage),
    bytesField(2, timestampMessage(event.createdAt)),
    bytesField(3, timestampMessage(sentAt)),
    stringField(6, randomUUID()),
    stringField(7, event.typeUrl)
  ]);
}

function encodeVortexBatch(events: VortexEvent[]): Buffer {
  const sentAt = new Date();
  const fields = [stringField(1, randomUUID())];
  for (const event of events) fields.push(bytesField(2, encodeVortexMessage(event, sentAt)));
  return Buffer.concat(fields);
}

function projectIdFor(name: string | undefined): string {
  return name ? createHash("md5").update(name).digest("hex") : "";
}

function profilesDirectoryFor(options: AnonymousUsageTelemetryOptions): string {
  return path.resolve(
    options.profilesDirectory
      ?? process.env.DBT_ENGINE_PROFILES_DIR?.trim()
      ?? path.join(os.homedir(), ".dbt")
  );
}

function userIdFor(options: AnonymousUsageTelemetryOptions): string {
  const profilesDirectory = profilesDirectoryFor(options);
  const profilesPath = path.join(profilesDirectory, "profiles.yml");
  const userPath = path.join(profilesDirectory, ".user.yml");
  if (existsSync(userPath)) {
    try {
      const document = parseDocument(readFileSync(userPath, "utf8"), { uniqueKeys: true });
      const value = document.toJS() as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const id = (value as Record<string, unknown>).id;
        if (typeof id === "string" && id.length > 0) return id;
      }
    } catch {
      // A fresh identifier replaces an unreadable usage cookie.
    }
  }
  const id = randomUUID();
  if (existsSync(profilesPath)) {
    try {
      writeFileSync(userPath, `id: ${id}\n`, "utf8");
    } catch {
      // Usage events can still be sent for this invocation if the cookie is read-only.
    }
  }
  return id;
}

function invocationEvent(session: ActiveUsageSession, progress: "start" | "end", exitCode?: number): VortexEvent {
  const eventId = randomUUID();
  const body: Record<string, unknown> = {
    event_id: eventId,
    invocation_id: session.invocationId,
    project_id: projectIdFor(session.projectName),
    user_id: userIdFor(session),
    command: session.command,
    progress,
    version: DBT_VERSION,
    result_type: progress === "start" ? "" : exitCode === 0 ? "ok" : "error",
    git_commit_sha: "",
    distribution: "dbt-typescript",
    ...(progress === "end" ? { node_count: session.resourceEvents.length } : {})
  };
  const encodedValue = Buffer.concat([
    stringField(2, eventId),
    stringField(3, session.invocationId),
    stringField(4, String(body.project_id)),
    stringField(5, String(body.user_id)),
    stringField(6, session.command),
    stringField(7, progress),
    stringField(8, DBT_VERSION),
    stringField(9, String(body.result_type)),
    stringField(10, ""),
    stringField(11, "dbt-typescript"),
    ...(progress === "end" ? [integerField(13, session.resourceEvents.length)] : [])
  ]);
  return vortexEvent("Invocation", body, encodedValue, session.invocationStartedAt);
}

function invocationEnvironmentEvent(session: ActiveUsageSession): VortexEvent {
  const eventId = randomUUID();
  const environment = `${os.platform()} ${os.arch()} Node.js ${process.version}`;
  const body = {
    event_id: eventId,
    invocation_id: session.invocationId,
    environment
  };
  const encodedValue = Buffer.concat([
    stringField(2, eventId),
    stringField(3, session.invocationId),
    stringField(4, environment)
  ]);
  return vortexEvent("InvocationEnv", body, encodedValue, session.invocationStartedAt);
}

function resourceEvent(session: ActiveUsageSession, result: AnonymousUsageResourceResult): VortexEvent {
  const eventId = randomUUID();
  const runModelId = randomUUID();
  const resourceType = result.uniqueId.split(".", 1)[0] ?? "";
  const body: Record<string, unknown> = {
    event_id: eventId,
    invocation_id: session.invocationId,
    execution_time: Math.max(0, result.executionTime),
    run_status: result.status.toUpperCase(),
    run_skipped: result.skipped,
    model_materialization: "",
    model_incremental_strategy: "",
    model_id: createHash("md5").update(result.uniqueId).digest("hex"),
    hashed_contents: result.compiledCode === null ? "" : createHash("md5").update(result.compiledCode).digest("hex"),
    language: "sql",
    has_group: false,
    contract_enforced: false,
    access: "",
    versioned: false,
    run_skipped_reason: result.skipReason ?? "",
    run_model_id: runModelId,
    resource_type: resourceType,
    table_format: "",
    catalog_name: "",
    catalog_type: "",
    compute_mode: ""
  };
  const encodedValue = Buffer.concat([
    stringField(2, eventId),
    stringField(3, session.invocationId),
    doubleField(6, Number(body.execution_time)),
    stringField(7, String(body.run_status)),
    boolField(8, result.skipped),
    stringField(9, ""),
    stringField(10, ""),
    stringField(11, String(body.model_id)),
    stringField(12, String(body.hashed_contents)),
    stringField(13, "sql"),
    boolField(14, false),
    boolField(15, false),
    stringField(16, ""),
    boolField(17, false),
    stringField(18, result.skipReason ?? ""),
    stringField(19, runModelId),
    stringField(20, resourceType)
  ]);
  return vortexEvent("RunModel", body, encodedValue, new Date());
}

function environmentValueIsTrue(value: string | undefined): boolean {
  return value !== undefined && TRUE_VALUES.has(value.trim().toLowerCase());
}

function vortexEndpoint(): string {
  const baseUrl = process.env.VORTEX_BASE_URL?.trim() || DEFAULT_VORTEX_BASE_URL;
  const ingestEndpoint = process.env.VORTEX_INGEST_ENDPOINT?.trim() || DEFAULT_VORTEX_INGEST_ENDPOINT;
  return `${baseUrl.replace(/\/+$/, "")}/${ingestEndpoint.replace(/^\/+/, "")}`;
}

function writeVortexDevelopmentEvents(events: VortexEvent[]): void {
  const outputPath = process.env.VORTEX_DEV_MODE_OUTPUT_PATH?.trim() || path.join(os.tmpdir(), "vortex_dev_mode_output.jsonl");
  const resolvedPath = path.resolve(outputPath);
  const lines = events.map((event) => JSON.stringify({ type_url: event.typeUrl, message: event.body })).join("\n");
  if (!lines) return;
  appendFileSync(resolvedPath, `${lines}\n`, "utf8");
}

async function sendVortexEvents(events: VortexEvent[]): Promise<void> {
  if (events.length === 0) return;
  if (environmentValueIsTrue(process.env.VORTEX_DEV_MODE)) {
    writeVortexDevelopmentEvents(events);
    return;
  }
  const payload = Uint8Array.from(encodeVortexBatch(events));
  const response = await fetch(vortexEndpoint(), {
    method: "POST",
    headers: {
      "content-type": "application/vnd.google.protobuf",
      "x-vortex-client-platform": `dbt-typescript/${ENGINE_VERSION} vortex-client-typescript/${ENGINE_VERSION} proto-typescript/1`
    },
    body: payload,
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`Vortex endpoint returned HTTP ${response.status}`);
}

export function beginAnonymousUsageTelemetry(options: AnonymousUsageTelemetryOptions): () => void {
  const previousSession = activeSession;
  const session: ActiveUsageSession = {
    ...options,
    enabled: false,
    resourceEvents: [],
    finished: false
  };
  session.enabled = usageStatsEnabled(session);
  activeSession = session;
  return () => {
    activeSession = previousSession;
  };
}

export function configureAnonymousUsageTelemetry(options: {
  projectName?: string;
  profilesDirectory?: string;
  sendAnonymousUsageStats?: boolean;
  projectFlags?: Record<string, unknown>;
  userSettingsFlags?: Record<string, unknown>;
  profileConfig?: Record<string, unknown>;
}): void {
  if (!activeSession) return;
  Object.assign(activeSession, options);
  activeSession.enabled = usageStatsEnabled(activeSession);
  if (!activeSession.enabled) activeSession.resourceEvents = [];
}

export function recordAnonymousUsageResource(result: AnonymousUsageResourceResult): void {
  const session = activeSession;
  if (!session?.enabled || session.finished || !session.command) return;
  session.resourceEvents.push(resourceEvent(session, result));
}

export async function finishAnonymousUsageTelemetry(exitCode: number): Promise<void> {
  const session = activeSession;
  if (!session || session.finished) return;
  session.finished = true;
  if (!usageStatsEnabled(session)) return;
  const events = [
    invocationEvent(session, "start"),
    invocationEnvironmentEvent(session),
    ...session.resourceEvents,
    invocationEvent(session, "end", exitCode)
  ];
  await sendVortexEvents(events);
}
