import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DbtError } from "../core/errors.js";
import { DBT_VERSION } from "../core/version.js";
import type { StateServiceConfig } from "./state-service-config.js";
import { StateTokenProvider } from "./state-auth.js";
import type { StateSelectorNodeData } from "./state-hash.js";

export interface StateServiceClientOptions extends StateServiceConfig {
  invocationId?: string;
}

export interface StateClientVersionResult {
  supported: boolean;
  warnings: string[];
}

interface ValidateClientVersionReply {
  is_supported: boolean;
  warnings: string[];
}

interface ResolveDeferredRelationsReply {
  fqn_by_unique_id: Record<string, string>;
}

interface GetStateSelectionReply {
  node_unique_ids: string[];
}

export interface SubmitEnrichedSQLRequest {
  target_table?: string;
  dialect: string;
  default_catalog: string;
  execution_type: string;
  sql: string;
  tables: Array<{ name: string; last_modified_epoch?: string; kind: string }>;
  query_dependencies?: Array<{ name: string; query: string; default_catalog: string; default_schema: string }>;
  semantic_extras?: Record<string, string>;
  freshness_tolerance_seconds: string;
  lenient_dependencies?: string[];
  tolerate_nondeterminism?: boolean;
  labels?: Record<string, string>;
  clone_time_travel_limit?: string;
  clone_table_properties?: { hours_to_expiration?: number; partition_expiration_days?: number };
  stale_upstream_policy?: string;
  clone_chain_depth_limit?: string;
  dbt_node_state?: {
    node_unique_id: string;
    target_name: string;
    project_name: string;
    resource_type: string;
    node_hash: string;
    node_body_hash?: string;
    node_configs_hash?: string;
    node_persisted_descriptions_hash?: string;
    node_macros_hash?: string;
    node_contract_hash?: string;
    profile_name: string;
    project_id?: string;
    node_database_representation?: string;
  };
  default_schema?: string;
  compare_unrendered_code?: boolean;
  table_namespace?: string;
  ignore_external_modifications?: boolean;
  allow_clones?: boolean;
  is_defer_to_profile?: boolean;
  defer_enabled?: boolean;
  table_schemas?: Array<{ name: string; columns: Array<{ name: string; type: string }> }>;
  compare_selected_columns?: boolean;
  target_table_missing?: boolean;
}

export interface SubmitValuesRequest {
  target_table: string;
  dialect: string;
  default_catalog: string;
  values_hash: string;
  semantic_extras?: Record<string, string>;
  last_modified_epoch?: string;
  labels?: Record<string, string>;
  clone_time_travel_limit?: string;
  clone_table_properties?: { hours_to_expiration?: number; partition_expiration_days?: number };
  clone_chain_depth_limit?: string;
  dbt_node_state?: SubmitEnrichedSQLRequest["dbt_node_state"];
  table_namespace?: string;
  allow_clones?: boolean;
  is_defer_to_profile?: boolean;
  defer_enabled?: boolean;
}

export interface SubmitSQLResponse {
  response?: "ready_to_execute" | "skip_execution" | "ready_to_clone";
  ready_to_execute?: { request_id: string; last_modified_query?: string; execution_decision_id?: string };
  skip_execution?: { explained_decision?: unknown; execution_results?: unknown; execution_runtime_ms?: string; execution_id?: string };
  ready_to_clone?: {
    request_id: string;
    clone_sqls: string[];
    clone_source: string;
    clone_target: string;
    clone_required_last_modified_epoch?: string;
    clone_execution_results?: unknown;
    execution_runtime_ms?: string;
    execution_decision_id?: string;
  };
}

interface ClientValidationRpc extends grpc.Client {
  validateClientVersion(
    request: { dbt_run_cache_version: string },
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: ValidateClientVersionReply) => void,
  ): grpc.ClientUnaryCall;
}

interface ExecutionRpc extends grpc.Client {
  resolveDeferredRelations(
    request: {
      profile_name: string;
      target_name: string;
      project_name: string;
      project_id?: string;
      node_unique_ids: string[];
    },
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: ResolveDeferredRelationsReply) => void,
  ): grpc.ClientUnaryCall;
  confirmExecution(
    request: {
      request_id: string;
      last_modified_epoch?: string;
      failed_to_clone: boolean;
      table_type?: string;
      execution_results?: unknown;
      execution_runtime_ms?: string;
      labels?: Record<string, string>;
    },
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: { success: boolean; execution_id: string }) => void,
  ): grpc.ClientUnaryCall;
  recordExecutions(
    request: { records: Array<Record<string, unknown>> },
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: { records_stored: number }) => void,
  ): grpc.ClientUnaryCall;
}

interface SelectorRpc extends grpc.Client {
  getStateSelection(
    request: {
      target: string;
      selector_criteria: string;
      project_id: string;
      nodes: readonly StateSelectorNodeData[];
    },
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: GetStateSelectionReply) => void,
  ): grpc.ClientUnaryCall;
}

interface SqlRpc extends grpc.Client {
  submitEnrichedSql(
    request: SubmitEnrichedSQLRequest,
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: SubmitSQLResponse) => void,
  ): grpc.ClientUnaryCall;
  submitValues(
    request: SubmitValuesRequest,
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: SubmitSQLResponse) => void,
  ): grpc.ClientUnaryCall;
}

interface CloneRpc extends grpc.Client {
  registerClone(
    request: Record<string, unknown>,
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: Record<string, unknown>) => void,
  ): grpc.ClientUnaryCall;
}

type ClientConstructor = new (address: string, credentials: grpc.ChannelCredentials, options?: grpc.ChannelOptions) => grpc.Client;

function createRpcService<T extends grpc.Client>(address: string, secure: boolean, protoFile: string, serviceName: string): T {
  const stateProtoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "state-proto");
  const protoPath = path.join(stateProtoRoot, "query_cache_protobuf", "query_cache", "services", protoFile);
  const definition = protoLoader.loadSync(protoPath, {
    includeDirs: [stateProtoRoot],
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const packageObject = grpc.loadPackageDefinition(definition) as unknown as {
    com: { fivetran: { query_cache: Record<string, ClientConstructor> } };
  };
  const Rpc = packageObject.com.fivetran.query_cache[serviceName];
  if (!Rpc) throw new DbtError(`dbt State protocol does not define ${serviceName}`, { code: "STATE_SERVICE_PROTO_INVALID" });
  return new Rpc(address, secure ? grpc.credentials.createSsl() : grpc.credentials.createInsecure()) as T;
}

export class StateServiceClient {
  private readonly client: ClientValidationRpc;
  private readonly executionClient: ExecutionRpc;
  private readonly selectorClient: SelectorRpc;
  private readonly sqlClient: SqlRpc;
  private readonly cloneClient: CloneRpc;
  private readonly tokenProvider?: StateTokenProvider;
  private readonly sessionId = randomUUID();

  constructor(private readonly options: StateServiceClientOptions) {
    if (!options.address.trim()) {
      throw new DbtError("dbt State API address cannot be empty", { code: "INVALID_STATE_CONFIG" });
    }
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new DbtError("dbt State API timeout must be a positive integer", { code: "INVALID_STATE_CONFIG" });
    }
    if (options.secure) this.tokenProvider = new StateTokenProvider(options);
    this.client = createRpcService<ClientValidationRpc>(options.address, options.secure, "client_validation_service.proto", "ClientValidation");
    this.executionClient = createRpcService<ExecutionRpc>(options.address, options.secure, "execution_service.proto", "Execution");
    this.selectorClient = createRpcService<SelectorRpc>(options.address, options.secure, "selector_service.proto", "SelectorService");
    this.sqlClient = createRpcService<SqlRpc>(options.address, options.secure, "sql_service.proto", "SQL");
    this.cloneClient = createRpcService<CloneRpc>(options.address, options.secure, "clone_service.proto", "Clone");
  }

  async submitEnrichedSQL(request: SubmitEnrichedSQLRequest): Promise<SubmitSQLResponse> {
    const metadata = await this.requestMetadata();
    return new Promise((resolve, reject) => {
      this.sqlClient.submitEnrichedSql(request, metadata, { deadline: new Date(Date.now() + this.options.timeoutMs) }, (error, response) =>
        error ? reject(this.rpcError("SQL submission", error)) : resolve(response),
      );
    });
  }

  async submitValues(request: SubmitValuesRequest): Promise<SubmitSQLResponse> {
    const metadata = await this.requestMetadata();
    return new Promise((resolve, reject) => {
      this.sqlClient.submitValues(request, metadata, { deadline: new Date(Date.now() + this.options.timeoutMs) }, (error, response) =>
        error ? reject(this.rpcError("seed submission", error)) : resolve(response),
      );
    });
  }

  async confirmExecution(request: {
    request_id: string;
    last_modified_epoch?: string;
    failed_to_clone: boolean;
    table_type?: string;
    execution_results?: unknown;
    execution_runtime_ms?: string;
    labels?: Record<string, string>;
  }): Promise<{ success: boolean; execution_id: string }> {
    const metadata = await this.requestMetadata();
    return new Promise((resolve, reject) => {
      this.executionClient.confirmExecution(request, metadata, { deadline: new Date(Date.now() + this.options.timeoutMs) }, (error, response) =>
        error ? reject(this.rpcError("execution confirmation", error)) : resolve(response),
      );
    });
  }

  async recordExecutions(request: { records: Array<Record<string, unknown>> }): Promise<{ records_stored: number }> {
    const metadata = await this.requestMetadata();
    return new Promise((resolve, reject) => {
      this.executionClient.recordExecutions(request, metadata, { deadline: new Date(Date.now() + this.options.timeoutMs) }, (error, response) =>
        error ? reject(this.rpcError("execution recording", error)) : resolve(response),
      );
    });
  }

  async registerClone(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const metadata = await this.requestMetadata();
    return new Promise((resolve, reject) => {
      this.cloneClient.registerClone(request, metadata, { deadline: new Date(Date.now() + this.options.timeoutMs) }, (error, response) =>
        error ? reject(this.rpcError("clone registration", error)) : resolve(response),
      );
    });
  }

  async getStateSelection(request: {
    target: string;
    selectorCriteria: string;
    projectId: string;
    nodes: readonly StateSelectorNodeData[];
  }): Promise<ReadonlySet<string>> {
    const selected = new Set<string>();
    const batchSize = 10_000;
    for (let offset = 0; offset < request.nodes.length; offset += batchSize) {
      const metadata = await this.requestMetadata();
      const response = await new Promise<GetStateSelectionReply>((resolve, reject) => {
        this.selectorClient.getStateSelection(
          {
            target: request.target,
            selector_criteria: request.selectorCriteria,
            project_id: request.projectId,
            nodes: request.nodes.slice(offset, offset + batchSize),
          },
          metadata,
          { deadline: new Date(Date.now() + this.options.timeoutMs) },
          (error, result) => {
            if (error) {
              reject(
                new DbtError(`dbt State selector lookup failed: ${error.details || error.message}`, {
                  code:
                    error.code === grpc.status.UNAUTHENTICATED || error.code === grpc.status.PERMISSION_DENIED
                      ? "STATE_SERVICE_AUTH_REJECTED"
                      : "STATE_SERVICE_RPC_FAILED",
                  cause: error,
                }),
              );
              return;
            }
            resolve(result);
          },
        );
      });
      for (const uniqueId of response.node_unique_ids ?? []) {
        if (typeof uniqueId === "string") selected.add(uniqueId);
      }
    }
    return selected;
  }

  async resolveDeferredRelations(request: {
    profileName: string;
    targetName: string;
    projectName: string;
    projectId?: string;
    nodeUniqueIds: readonly string[];
  }): Promise<ReadonlyMap<string, string>> {
    if (request.nodeUniqueIds.length === 0) return new Map();
    const metadata = await this.requestMetadata();
    return new Promise((resolve, reject) => {
      this.executionClient.resolveDeferredRelations(
        {
          profile_name: request.profileName,
          target_name: request.targetName,
          project_name: request.projectName,
          ...(request.projectId === undefined ? {} : { project_id: request.projectId }),
          node_unique_ids: [...request.nodeUniqueIds],
        },
        metadata,
        { deadline: new Date(Date.now() + this.options.timeoutMs) },
        (error, response) => {
          if (error) {
            reject(
              new DbtError(`dbt State deferred relation lookup failed: ${error.details || error.message}`, {
                code:
                  error.code === grpc.status.UNAUTHENTICATED || error.code === grpc.status.PERMISSION_DENIED
                    ? "STATE_SERVICE_AUTH_REJECTED"
                    : "STATE_SERVICE_RPC_FAILED",
                cause: error,
              }),
            );
            return;
          }
          resolve(new Map(Object.entries(response.fqn_by_unique_id ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string")));
        },
      );
    });
  }

  async validateClientVersion(): Promise<StateClientVersionResult> {
    const metadata = await this.requestMetadata();
    return new Promise((resolve, reject) => {
      this.client.validateClientVersion(
        { dbt_run_cache_version: DBT_VERSION },
        metadata,
        { deadline: new Date(Date.now() + this.options.timeoutMs) },
        (error, response) => {
          if (error) {
            reject(
              new DbtError(`dbt State version validation failed: ${error.details || error.message}`, {
                code:
                  error.code === grpc.status.UNAUTHENTICATED || error.code === grpc.status.PERMISSION_DENIED
                    ? "STATE_SERVICE_AUTH_REJECTED"
                    : "STATE_SERVICE_RPC_FAILED",
                cause: error,
              }),
            );
            return;
          }
          resolve({ supported: response.is_supported, warnings: response.warnings });
        },
      );
    });
  }

  private rpcError(operation: string, error: grpc.ServiceError): DbtError {
    return new DbtError(`dbt State ${operation} failed: ${error.details || error.message}`, {
      code:
        error.code === grpc.status.UNAUTHENTICATED || error.code === grpc.status.PERMISSION_DENIED ? "STATE_SERVICE_AUTH_REJECTED" : "STATE_SERVICE_RPC_FAILED",
      cause: error,
    });
  }

  private async requestMetadata(): Promise<grpc.Metadata> {
    const metadata = new grpc.Metadata();
    metadata.set("x-request-id", randomUUID());
    metadata.set("x-session-id", this.sessionId);
    metadata.set("x-submitted-at-epoch", String(Date.now()));
    metadata.set("x-system-user-id", process.env.DBT_CLOUD_USER_ID ?? "");
    metadata.set("x-os-name", process.platform);
    metadata.set("x-client-type", "v2");
    if (this.options.invocationId) metadata.set("x-dbt-invocation-id", this.options.invocationId);
    if (process.env.DBT_CLOUD_RUN_ID) metadata.set("x-dbt-cloud-run-id", process.env.DBT_CLOUD_RUN_ID);
    if (this.tokenProvider) {
      const authorization = await this.tokenProvider.authorization();
      metadata.set("authorization", `Bearer ${authorization.idToken}`);
      metadata.set("x-organization-id", authorization.organizationId);
    }
    return metadata;
  }

  close(): void {
    this.client.close();
    this.executionClient.close();
    this.selectorClient.close();
    this.sqlClient.close();
    this.cloneClient.close();
  }
}
