import { AthenaClient, GetWorkGroupCommand } from "@aws-sdk/client-athena";
import {
  DeletePartitionCommand,
  GetPartitionCommand,
  GetTableCommand,
  GlueClient,
  UpdateTableCommand,
  type Table,
  type TableInput,
} from "@aws-sdk/client-glue";
import { LakeFormationClient } from "@aws-sdk/client-lakeformation";
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client, type ListObjectsV2CommandOutput, type PutObjectCommandInput } from "@aws-sdk/client-s3";
import { fromIni } from "@aws-sdk/credential-providers";
import { Upload } from "@aws-sdk/lib-storage";
import { DbtError } from "../../core/errors.js";
import { addLakeFormationDatabaseTags, applyLakeFormationTags } from "./athena-lakeformation.js";

export interface AthenaAwsOptions {
  region?: string;
  profileName?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

export interface AthenaGlueRelation {
  databaseName: string;
  tableName: string;
  catalogId?: string;
}

const allowedSeedUploadArgs = new Set([
  "ACL",
  "BucketKeyEnabled",
  "CacheControl",
  "ChecksumAlgorithm",
  "ChecksumCRC32",
  "ChecksumCRC32C",
  "ChecksumSHA1",
  "ChecksumSHA256",
  "ContentDisposition",
  "ContentEncoding",
  "ContentLanguage",
  "ContentMD5",
  "ContentType",
  "ExpectedBucketOwner",
  "Expires",
  "GrantFullControl",
  "GrantRead",
  "GrantReadACP",
  "GrantWriteACP",
  "Metadata",
  "ObjectLockLegalHoldStatus",
  "ObjectLockMode",
  "ObjectLockRetainUntilDate",
  "RequestPayer",
  "ServerSideEncryption",
  "StorageClass",
  "SSECustomerAlgorithm",
  "SSECustomerKey",
  "SSECustomerKeyMD5",
  "SSEKMSEncryptionContext",
  "SSEKMSKeyId",
  "Tagging",
]);

const glueTableInputFields = new Set([
  "Name",
  "Description",
  "Owner",
  "LastAccessTime",
  "LastAnalyzedTime",
  "Retention",
  "StorageDescriptor",
  "PartitionKeys",
  "ViewOriginalText",
  "ViewExpandedText",
  "TableType",
  "Parameters",
  "TargetTable",
  "FederatedTable",
  "ViewDefinition",
]);

function truncateUtf8(value: string, maxBytes: number): string {
  let result = "";
  let byteLength = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (byteLength + characterBytes > maxBytes) break;
    result += character;
    byteLength += characterBytes;
  }
  return result;
}

function glueComment(value: string, maxBytes: number): string {
  const normalized = value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) return normalized;
  return `${truncateUtf8(normalized, maxBytes - 3)}...`;
}

function glueParameterValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const serialized = typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
    return serialized === undefined ? undefined : truncateUtf8(serialized, 512_000);
  } catch {
    return undefined;
  }
}

function validGlueParameterKey(key: string): boolean {
  return key.length <= 255 && /^[\u0020-\uD7FF\uE000-\uFFFD\t]*$/u.test(key);
}

function syncGlueParameters(parameters: Record<string, string>, values: Record<string, unknown>): boolean {
  let changed = false;
  for (const [key, value] of Object.entries(values)) {
    if (!validGlueParameterKey(key)) continue;
    const serialized = glueParameterValue(value);
    if (serialized === undefined) continue;
    if (parameters[key] !== serialized) {
      parameters[key] = serialized;
      changed = true;
    }
  }
  return changed;
}

function isMissingEntity(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && (error.name === "EntityNotFoundException" || error.name === "ResourceNotFoundException")
  );
}

function awsClientConfig(options: AthenaAwsOptions): {
  region?: string;
  credentials?: ReturnType<typeof fromIni> | { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
} {
  if (options.profileName) {
    return {
      ...(options.region ? { region: options.region } : {}),
      credentials: fromIni({ profile: options.profileName }),
    };
  }
  if (options.accessKeyId !== undefined || options.secretAccessKey !== undefined || options.sessionToken !== undefined) {
    if (!options.accessKeyId || !options.secretAccessKey) {
      throw new DbtError("Athena S3 operations with access_key authentication require aws_access_key_id and aws_secret_access_key", {
        code: "INVALID_PROFILE",
      });
    }
    return {
      ...(options.region ? { region: options.region } : {}),
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
      },
    };
  }
  return options.region ? { region: options.region } : {};
}

function s3Prefix(location: string): { bucket: string; prefix: string } {
  let parsed: URL;
  try {
    parsed = new URL(location);
  } catch (error) {
    throw new DbtError(`Invalid Athena S3 location ${JSON.stringify(location)}`, { code: "INVALID_S3_LOCATION", cause: error });
  }
  if (parsed.protocol !== "s3:" || !parsed.hostname) {
    throw new DbtError(`Invalid Athena S3 location ${JSON.stringify(location)}`, { code: "INVALID_S3_LOCATION" });
  }
  let prefix: string;
  try {
    prefix = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).replace(/\/+$/, "");
  } catch (error) {
    throw new DbtError(`Invalid encoded path in Athena S3 location ${JSON.stringify(location)}`, { code: "INVALID_S3_LOCATION", cause: error });
  }
  if (!prefix) {
    throw new DbtError("Refusing to delete an Athena S3 location that points to the bucket root", { code: "UNSAFE_S3_DELETE" });
  }
  return { bucket: parsed.hostname, prefix: `${prefix}/` };
}

export class AthenaAwsResources {
  private readonly athena: AthenaClient;
  private readonly glue: GlueClient;
  private readonly lakeFormation: LakeFormationClient;
  private readonly s3: S3Client;
  private readonly workGroupChecks = new Map<string, Promise<boolean>>();

  constructor(options: AthenaAwsOptions) {
    const config = awsClientConfig(options);
    this.athena = new AthenaClient(config);
    this.glue = new GlueClient(config);
    this.lakeFormation = new LakeFormationClient(config);
    this.s3 = new S3Client(config);
  }

  async applyLakeFormationTags(relation: AthenaGlueRelation, config: unknown, filePath: string): Promise<void> {
    await applyLakeFormationTags({
      client: this.lakeFormation,
      databaseName: relation.databaseName,
      tableName: relation.tableName,
      ...(relation.catalogId ? { catalogId: relation.catalogId } : {}),
      config,
      filePath,
    });
  }

  async addLakeFormationDatabaseTags(databaseName: string, tags: unknown, catalogId?: string): Promise<void> {
    await addLakeFormationDatabaseTags({
      client: this.lakeFormation,
      databaseName,
      ...(catalogId ? { catalogId } : {}),
      tags,
    });
  }

  async isWorkGroupOutputLocationEnforced(workGroup: string): Promise<boolean> {
    const cached = this.workGroupChecks.get(workGroup);
    if (cached) return cached;
    const check = this.athena
      .send(new GetWorkGroupCommand({ WorkGroup: workGroup }))
      .then((result) => {
        const configuration = result.WorkGroup?.Configuration;
        if (configuration?.EnforceWorkGroupConfiguration !== true) return false;
        const outputLocation = configuration.ResultConfiguration?.OutputLocation;
        return typeof outputLocation === "string" && outputLocation.length > 0;
      })
      .catch((error: unknown) => {
        this.workGroupChecks.delete(workGroup);
        throw new DbtError(`Could not read Athena workgroup configuration for ${workGroup}`, { code: "ATHENA_WORKGROUP_REQUEST_FAILED", cause: error });
      });
    this.workGroupChecks.set(workGroup, check);
    return check;
  }

  async getTableLocation(relation: AthenaGlueRelation): Promise<string | undefined> {
    try {
      const result = await this.glue.send(
        new GetTableCommand({
          DatabaseName: relation.databaseName,
          Name: relation.tableName,
          ...(relation.catalogId ? { CatalogId: relation.catalogId } : {}),
        }),
      );
      const location = result.Table?.StorageDescriptor?.Location;
      return typeof location === "string" && location.length > 0 ? location : undefined;
    } catch (error) {
      if (isMissingEntity(error)) return undefined;
      throw new DbtError(`Could not read Athena table location for ${relation.databaseName}.${relation.tableName}`, {
        code: "ATHENA_GLUE_REQUEST_FAILED",
        cause: error,
      });
    }
  }

  async persistTableDocs(
    relation: AthenaGlueRelation,
    options: {
      description?: string;
      columns: Array<{ name: string; quote?: boolean; description?: string; meta?: Record<string, unknown> }>;
      tableMetadata: Record<string, unknown>;
    },
  ): Promise<string[]> {
    let table: Table | undefined;
    try {
      table = (
        await this.glue.send(
          new GetTableCommand({
            DatabaseName: relation.databaseName,
            Name: relation.tableName,
            ...(relation.catalogId ? { CatalogId: relation.catalogId } : {}),
          }),
        )
      ).Table;
    } catch (error) {
      if (isMissingEntity(error)) {
        throw new DbtError(`Cannot persist documentation for Athena relation ${relation.databaseName}.${relation.tableName}: the Glue table does not exist`, {
          code: "PERSIST_DOCS_RELATION_NOT_FOUND",
          cause: error,
        });
      }
      throw new DbtError(`Could not read Athena table metadata for ${relation.databaseName}.${relation.tableName}`, {
        code: "ATHENA_GLUE_REQUEST_FAILED",
        cause: error,
      });
    }
    if (!table) {
      throw new DbtError(`Cannot persist documentation for Athena relation ${relation.databaseName}.${relation.tableName}: the Glue table does not exist`, {
        code: "PERSIST_DOCS_RELATION_NOT_FOUND",
      });
    }

    const tableInput = Object.fromEntries(Object.entries(table).filter(([key]) => glueTableInputFields.has(key))) as unknown as TableInput;
    tableInput.Name = table.Name ?? relation.tableName;
    const tableParameters = { ...(table.Parameters ?? {}) };
    tableInput.Parameters = tableParameters;
    let changed = false;

    if (options.description !== undefined) {
      const description = glueComment(options.description, 2048);
      if (table.Description !== description || tableParameters.comment !== description) changed = true;
      tableInput.Description = description;
      tableParameters.comment = description;
    }
    changed = syncGlueParameters(tableParameters, options.tableMetadata) || changed;

    const tableColumns = tableInput.StorageDescriptor?.Columns ?? [];
    const missingColumns: string[] = [];
    for (const definition of options.columns) {
      const column = tableColumns.find(
        (candidate) =>
          candidate.Name !== undefined &&
          (definition.quote ? candidate.Name === definition.name : candidate.Name.toLowerCase() === definition.name.toLowerCase()),
      );
      if (!column) {
        missingColumns.push(definition.name);
        continue;
      }
      if (definition.description !== undefined) {
        const description = glueComment(definition.description, 255);
        if (column.Comment !== description) changed = true;
        column.Comment = description;
      }
      if (definition.meta && Object.keys(definition.meta).length > 0) {
        const columnParameters = { ...(column.Parameters ?? {}) };
        if (syncGlueParameters(columnParameters, definition.meta)) changed = true;
        column.Parameters = columnParameters;
      }
    }

    if (changed) {
      try {
        await this.glue.send(
          new UpdateTableCommand({
            DatabaseName: relation.databaseName,
            TableInput: tableInput,
            ...(relation.catalogId ? { CatalogId: relation.catalogId } : {}),
          }),
        );
      } catch (error) {
        throw new DbtError(`Could not persist Athena documentation for ${relation.databaseName}.${relation.tableName}`, {
          code: "ATHENA_GLUE_REQUEST_FAILED",
          cause: error,
        });
      }
    }
    return missingColumns;
  }

  async uploadSeedCsv(location: string, fileName: string, body: Uint8Array, uploadArgs: Record<string, unknown> = {}): Promise<void> {
    const { bucket, prefix } = s3Prefix(location);
    const invalidArgs = Object.keys(uploadArgs).filter((name) => !allowedSeedUploadArgs.has(name));
    if (invalidArgs.length > 0) {
      throw new DbtError(`Unsupported Athena seed_s3_upload_args: ${invalidArgs.join(", ")}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const key = `${prefix}${fileName.replace(/^\/+/, "")}`;
    const params = {
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: "text/csv",
      ...uploadArgs,
    } as PutObjectCommandInput;
    try {
      await new Upload({ client: this.s3, params, leavePartsOnError: false }).done();
    } catch (error) {
      throw new DbtError(`Could not upload Athena seed data to ${location}`, { code: "ATHENA_S3_UPLOAD_FAILED", cause: error });
    }
  }

  async deletePartition(relation: AthenaGlueRelation, values: string[]): Promise<void> {
    let location: string | undefined;
    try {
      const partition = await this.glue.send(
        new GetPartitionCommand({
          DatabaseName: relation.databaseName,
          TableName: relation.tableName,
          PartitionValues: values,
          ...(relation.catalogId ? { CatalogId: relation.catalogId } : {}),
        }),
      );
      const candidate = partition.Partition?.StorageDescriptor?.Location;
      if (typeof candidate === "string" && candidate.length > 0) location = candidate;
    } catch (error) {
      if (isMissingEntity(error)) return;
      throw new DbtError(`Could not read Athena partition ${JSON.stringify(values)} for ${relation.databaseName}.${relation.tableName}`, {
        code: "ATHENA_GLUE_REQUEST_FAILED",
        cause: error,
      });
    }
    if (location) await this.deleteS3Prefix(location);
    try {
      await this.glue.send(
        new DeletePartitionCommand({
          DatabaseName: relation.databaseName,
          TableName: relation.tableName,
          PartitionValues: values,
          ...(relation.catalogId ? { CatalogId: relation.catalogId } : {}),
        }),
      );
    } catch (error) {
      if (isMissingEntity(error)) return;
      throw new DbtError(`Could not remove Athena partition ${JSON.stringify(values)} from ${relation.databaseName}.${relation.tableName}`, {
        code: "ATHENA_GLUE_REQUEST_FAILED",
        cause: error,
      });
    }
  }

  async deleteS3Prefix(location: string): Promise<void> {
    const { bucket, prefix } = s3Prefix(location);
    let continuationToken: string | undefined;
    do {
      let page: ListObjectsV2CommandOutput;
      try {
        page = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
          }),
        );
      } catch (error) {
        throw new DbtError(`Could not list Athena table data at ${location}`, { code: "ATHENA_S3_REQUEST_FAILED", cause: error });
      }
      const keys = (page.Contents ?? []).flatMap((object) => (object.Key ? [{ Key: object.Key }] : []));
      for (let start = 0; start < keys.length; start += 1000) {
        try {
          const result = await this.s3.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: keys.slice(start, start + 1000), Quiet: true },
            }),
          );
          const failures = result.Errors ?? [];
          if (failures.length > 0) {
            const first = failures[0];
            throw new DbtError(`Could not delete Athena S3 object ${JSON.stringify(first?.Key)}: ${first?.Code ?? "unknown error"}`, {
              code: "ATHENA_S3_DELETE_FAILED",
            });
          }
        } catch (error) {
          if (error instanceof DbtError) throw error;
          throw new DbtError(`Could not delete Athena table data at ${location}`, { code: "ATHENA_S3_DELETE_FAILED", cause: error });
        }
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  close(): void {
    this.athena.destroy();
    this.glue.destroy();
    this.lakeFormation.destroy();
    this.s3.destroy();
  }
}
