import { DbtError } from "../core/errors.js";
import { emitDbtWarning } from "../core/warnings.js";
import type { DbtFunctionMetadata, ModelConfig } from "../core/types.js";

function functionArguments(metadata: DbtFunctionMetadata, quote: (identifier: string) => string, supportsDefaults: boolean): string {
  return metadata.arguments
    .map((argument) => {
      if (argument.defaultValue !== undefined && !supportsDefaults) {
        throw new DbtError(`The selected warehouse does not support default values for function argument ${argument.name}`, {
          code: "UNSUPPORTED_FUNCTION_CONFIG",
        });
      }
      const defaultValue = argument.defaultValue === undefined ? "" : ` DEFAULT ${String(argument.defaultValue)}`;
      return `${quote(argument.name)} ${argument.dataType}${defaultValue}`;
    })
    .join(", ");
}

function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function stringList(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.trim())) {
    throw new DbtError(`Function config ${name} must be a list of non-empty strings`, { code: "INVALID_FUNCTION_CONFIG" });
  }
  return value.map((entry) => (entry as string).trim());
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function rawTripleQuotedBody(body: string): string {
  for (const delimiter of ["'''", '"""']) {
    if (!body.includes(delimiter)) return `r${delimiter}\n${body}\n${delimiter}`;
  }
  throw new DbtError("BigQuery Python and JavaScript UDF bodies cannot contain both triple quote delimiters", { code: "INVALID_FUNCTION_BODY" });
}

function snowflakeVolatility(metadata: DbtFunctionMetadata): string {
  return metadata.volatility === "deterministic"
    ? "\nIMMUTABLE"
    : metadata.volatility === "stable"
      ? "\nSTABLE"
      : metadata.volatility === "non-deterministic"
        ? "\nVOLATILE"
        : "";
}

function isTrinoAdapter(adapterType: string): boolean {
  return adapterType === "trino" || adapterType === "starburst";
}

function renderedLanguageFunction(options: {
  adapterType: string;
  relation: string;
  body: string;
  metadata: DbtFunctionMetadata;
  config: ModelConfig;
  quote: (identifier: string) => string;
}): string {
  const { adapterType, relation, body, metadata, config, quote } = options;
  const language = metadata.language;
  const snowflakeConfig = mapping(config.snowflake);
  const quoteSnowflakeJsArgs = snowflakeConfig.quote_args !== false;
  const quoteArgument = adapterType === "snowflake" && language === "javascript" && quoteSnowflakeJsArgs ? quote : (name: string): string => name;
  const supportsDefaults = adapterType === "snowflake";
  const args = functionArguments(metadata, quoteArgument, supportsDefaults);
  const returnType = metadata.returns.dataType;
  const packages = stringList(config.packages, "packages");

  if (language === "python") {
    if (!["bigquery", "snowflake", "databricks"].includes(adapterType)) {
      throw new DbtError(`Python UDFs are not supported on ${adapterType}`, { code: "UNSUPPORTED_FUNCTION_LANGUAGE" });
    }
    if (metadata.type === "aggregate" && adapterType !== "snowflake") {
      throw new DbtError(`Python aggregate UDFs are not supported on ${adapterType}`, { code: "UNSUPPORTED_FUNCTION_TYPE" });
    }
    if (adapterType === "databricks") {
      return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${returnType}\nLANGUAGE PYTHON\nAS $$\n${body}\n$$`;
    }
    const runtimeVersion = stringValue(config.runtime_version ?? config.runtimeVersion);
    const entryPoint = stringValue(config.entry_point ?? config.entryPoint);
    if (!runtimeVersion) throw new DbtError(`Python UDF ${relation} requires config.runtime_version on ${adapterType}`, { code: "INVALID_FUNCTION_CONFIG" });
    if (!entryPoint) throw new DbtError(`Python UDF ${relation} requires config.entry_point on ${adapterType}`, { code: "INVALID_FUNCTION_CONFIG" });
    if (adapterType === "snowflake") {
      if (metadata.type === "aggregate" && metadata.volatility && metadata.volatility !== "non-deterministic") {
        throw new DbtError("Snowflake Python aggregate UDFs only support non-deterministic volatility", { code: "UNSUPPORTED_FUNCTION_CONFIG" });
      }
      const packagesClause = packages.length ? `\nPACKAGES = (${packages.map(sqlString).join(", ")})` : "";
      const functionKeyword = metadata.type === "aggregate" ? "AGGREGATE FUNCTION" : "FUNCTION";
      const volatility = metadata.type === "aggregate" ? "" : snowflakeVolatility(metadata);
      return `CREATE OR REPLACE ${functionKeyword} ${relation}(${args})\nRETURNS ${returnType}\nLANGUAGE PYTHON${volatility}\nRUNTIME_VERSION = ${sqlString(runtimeVersion)}\nHANDLER = ${sqlString(entryPoint)}${packagesClause}\nAS $$\n${body}\n$$`;
    }
    const normalizedRuntime = runtimeVersion.startsWith("python-") ? runtimeVersion : `python-${runtimeVersion}`;
    const packagesOption = packages.length ? `,\n  packages = [${packages.map(sqlString).join(", ")}]` : "";
    return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${returnType}\nLANGUAGE python\nOPTIONS(\n  runtime_version = ${sqlString(normalizedRuntime)},\n  entry_point = ${sqlString(entryPoint)}${packagesOption}\n)\nAS ${rawTripleQuotedBody(body)}`;
  }

  if (language === "javascript") {
    if (metadata.type === "aggregate") throw new DbtError("JavaScript aggregate UDFs are not supported by dbt", { code: "UNSUPPORTED_FUNCTION_TYPE" });
    if (!["bigquery", "snowflake"].includes(adapterType)) {
      throw new DbtError(`JavaScript UDFs are not supported on ${adapterType}`, { code: "UNSUPPORTED_FUNCTION_LANGUAGE" });
    }
    if (packages.length) throw new DbtError("Function config packages is only supported for Python UDFs", { code: "INVALID_FUNCTION_CONFIG" });
    if (adapterType === "snowflake") {
      return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${returnType}\nLANGUAGE JAVASCRIPT${snowflakeVolatility(metadata)}\nAS $$\n${body}\n$$`;
    }
    if (metadata.volatility === "stable")
      throw new DbtError("BigQuery JavaScript UDFs do not support stable volatility", { code: "UNSUPPORTED_FUNCTION_CONFIG" });
    const determinism = metadata.volatility === "deterministic" ? "\nDETERMINISTIC" : metadata.volatility === "non-deterministic" ? "\nNOT DETERMINISTIC" : "";
    return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${returnType}${determinism}\nLANGUAGE js\nAS ${rawTripleQuotedBody(body)}`;
  }

  throw new DbtError(`Function language ${JSON.stringify(language)} is not supported`, { code: "UNSUPPORTED_FUNCTION_LANGUAGE" });
}

export function renderCreateFunctionSql(options: {
  adapterType: string;
  relation: string;
  body: string;
  metadata: DbtFunctionMetadata;
  config?: ModelConfig;
  description?: string;
  quote: (identifier: string) => string;
}): string {
  const { adapterType, relation, metadata, quote } = options;
  const language = metadata.language ?? "sql";
  const body = language === "sql" ? options.body.trim().replace(/;+\s*$/, "") : options.body.trim();
  if (!body) throw new DbtError(`Function ${relation} has an empty ${language} body`, { code: "EMPTY_FUNCTION" });
  if (metadata.type !== "scalar" && metadata.type !== "aggregate")
    throw new DbtError(`Function type ${JSON.stringify(metadata.type)} is not supported`, { code: "UNSUPPORTED_FUNCTION_TYPE" });
  if (metadata.type === "aggregate") {
    if (language === "sql" && adapterType === "bigquery") {
      if (metadata.arguments.some((argument) => argument.defaultValue !== undefined)) {
        throw new DbtError("BigQuery SQL aggregate functions do not support default argument values", { code: "UNSUPPORTED_FUNCTION_CONFIG" });
      }
      const args = metadata.arguments.map((argument) => `${argument.name} ${argument.dataType}`).join(", ");
      return `CREATE OR REPLACE AGGREGATE FUNCTION ${relation}(${args})\nRETURNS ${metadata.returns.dataType}\nAS (\n${body}\n)`;
    }
    if (language === "python" && adapterType === "snowflake") {
      if (body.includes("$$")) throw new DbtError("Snowflake UDF bodies cannot contain the $$ delimiter", { code: "INVALID_FUNCTION_BODY" });
      return renderedLanguageFunction({ adapterType, relation, body, metadata, config: options.config ?? {}, quote });
    }
    throw new DbtError(`Aggregate ${language} functions are not supported on ${adapterType}`, { code: "UNSUPPORTED_FUNCTION_TYPE" });
  }
  if (language !== "sql") {
    if (body.includes("$$") && adapterType === "snowflake")
      throw new DbtError("Snowflake UDF bodies cannot contain the $$ delimiter", { code: "INVALID_FUNCTION_BODY" });
    return renderedLanguageFunction({ adapterType, relation, body, metadata, config: options.config ?? {}, quote });
  }

  if (isTrinoAdapter(adapterType)) {
    const args = functionArguments(metadata, quote, false);
    if (metadata.volatility === "stable") {
      emitDbtWarning(
        "TrinoFunctionStableVolatilityIgnored",
        `Trino ignores stable volatility for ${relation}; the function will use deterministic volatility.`,
      );
    }
    const determinism = metadata.volatility === "non-deterministic" ? "NOT DETERMINISTIC" : "DETERMINISTIC";
    const comment = options.description ? `\nCOMMENT ${sqlString(options.description)}` : "";
    return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${metadata.returns.dataType}\n${determinism}${comment}\nRETURN ${body}`;
  }

  const quoteArgument = adapterType === "bigquery" ? (identifier: string): string => identifier : quote;
  const argsWithDefaults = functionArguments(metadata, quoteArgument, adapterType === "postgres" || adapterType === "snowflake");
  const args = metadata.arguments.map((argument) => `${quoteArgument(argument.name)} ${argument.dataType}`).join(", ");
  const returnType = metadata.returns.dataType;
  const volatility = metadata.volatility;

  if (adapterType === "postgres") {
    const volatilityClause = volatility === "deterministic" ? " IMMUTABLE" : volatility === "stable" ? " STABLE" : " VOLATILE";
    return `CREATE OR REPLACE FUNCTION ${relation}(${argsWithDefaults})\nRETURNS ${returnType}\nLANGUAGE SQL${volatilityClause}\nAS $$\n${body}\n$$`;
  }
  if (adapterType === "snowflake") {
    const volatilityClause = snowflakeVolatility(metadata);
    return `CREATE OR REPLACE FUNCTION ${relation}(${argsWithDefaults})\nRETURNS ${returnType}\nLANGUAGE SQL${volatilityClause}\nAS $$\n${body}\n$$`;
  }
  if (adapterType === "redshift") {
    if (volatility === "stable")
      throw new DbtError("Redshift SQL functions support deterministic or non-deterministic volatility", { code: "UNSUPPORTED_FUNCTION_CONFIG" });
    const volatilityClause = volatility === "deterministic" ? " IMMUTABLE" : "";
    return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${returnType}${volatilityClause}\nAS $$\n${body}\n$$ LANGUAGE SQL`;
  }
  if (adapterType === "bigquery") {
    if (metadata.arguments.some((argument) => argument.defaultValue !== undefined)) {
      throw new DbtError("BigQuery SQL functions do not support default argument values", { code: "UNSUPPORTED_FUNCTION_CONFIG" });
    }
    return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${returnType}\nAS (\n${body}\n)`;
  }
  if (adapterType === "databricks") {
    if (metadata.arguments.some((argument) => argument.defaultValue !== undefined)) {
      throw new DbtError("Databricks SQL functions do not support default argument values", { code: "UNSUPPORTED_FUNCTION_CONFIG" });
    }
    const deterministic = volatility === "deterministic" ? " DETERMINISTIC" : "";
    return `CREATE OR REPLACE FUNCTION ${relation}(${args})\nRETURNS ${returnType}${deterministic}\nRETURN ${body}`;
  }
  if (adapterType === "duckdb") {
    const macroArgs = metadata.arguments.map((argument) => quote(argument.name)).join(", ");
    return `CREATE OR REPLACE MACRO ${relation}(${macroArgs}) AS (${body})`;
  }
  throw new DbtError(`${adapterType} does not support SQL functions through this adapter`, { code: "UNSUPPORTED_FUNCTION" });
}
