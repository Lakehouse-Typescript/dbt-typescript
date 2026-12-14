import { databricksMlflowCodeSections, databricksMlflowTags, type DatabricksMlflowConfig } from "./databricks-mlflow.js";
import type { PythonModelOptions } from "../../core/types.js";

export function buildDatabricksPythonModelCode(
  options: PythonModelOptions,
  relationName: string,
  outputRelationName: string,
  mlflowConfig?: DatabricksMlflowConfig
): string {
  const pythonString = (value: string): string => JSON.stringify(value);
  const configJson = JSON.stringify(options.config) ?? "{}";
  const refsJson = JSON.stringify(options.refs) ?? "{}";
  const sourcesJson = JSON.stringify(options.sources) ?? "{}";
  const mlflowTags = mlflowConfig ? databricksMlflowTags(mlflowConfig, {
    database: options.relation.database,
    schema: options.relation.schema ?? "default",
    identifier: options.relation.identifier,
    relation: relationName,
    sourcePath: options.modelSourcePath ?? options.modelPath?.split(/[\\/]/).at(-1) ?? options.relation.identifier,
    isIncremental: options.isIncremental,
    ...(options.modelUniqueId ? { uniqueId: options.modelUniqueId } : {}),
    ...(options.modelPackageName ? { packageName: options.modelPackageName } : {}),
    ...(options.modelInvocationId ? { invocationId: options.modelInvocationId } : {})
  }) : undefined;
  const modelExecution = [
    "df = model(dbt, session)",
    "if hasattr(df, 'to_spark'):",
    "    df = df.to_spark()",
    "elif importlib.util.find_spec('pandas'):",
    "    import pandas",
    "    if isinstance(df, pandas.DataFrame):",
    "        df = session.createDataFrame(df)",
    "if df is None or not hasattr(df, 'write'):",
    "    raise TypeError('Python model must return a Spark or pandas DataFrame')",
    `df.write.mode('overwrite').saveAsTable(${pythonString(outputRelationName)})`
  ];
  const mlflowSections = mlflowConfig
    ? databricksMlflowCodeSections(
      mlflowConfig,
      mlflowTags ?? {},
      modelExecution,
      relationName,
      options.modelPath ?? options.relation.identifier
    )
    : undefined;
  return [
    "import importlib.util",
    "import json",
    "from pyspark.sql import SparkSession",
    "session = SparkSession.builder.getOrCreate()",
    `config_dict = json.loads(${pythonString(configJson)})`,
    `refs = json.loads(${pythonString(refsJson)})`,
    `sources = json.loads(${pythonString(sourcesJson)})`,
    "def ref(*args, **kwargs):",
    "    key = '.'.join(str(arg) for arg in args)",
    "    version = kwargs.get('v') or kwargs.get('version')",
    "    if version is not None:",
    "        key += '.v' + str(version)",
    "    return session.table(refs[key])",
    "def source(*args):",
    "    return session.table(sources['.'.join(str(arg) for arg in args)])",
    "class config:",
    "    def __init__(self, *args, **kwargs):",
    "        pass",
    "    @staticmethod",
    "    def get(key, default=None):",
    "        return config_dict.get(key, default)",
    "    @staticmethod",
    "    def meta_get(key, default=None):",
    "        return config_dict.get('meta', {}).get(key, default)",
    "class this:",
    `    database = ${options.relation.database === null || options.relation.database === undefined ? "None" : pythonString(options.relation.database)}`,
    `    schema = ${pythonString(options.relation.schema ?? "default")}`,
    `    identifier = ${pythonString(options.relation.identifier)}`,
    `    def __repr__(self): return ${pythonString(relationName)}`,
    "class dbtObj:",
    "    def __init__(self):",
    "        self.ref = lambda *args, **kwargs: ref(*args, **kwargs)",
    "        self.source = lambda *args: source(*args)",
    "        self.config = config",
    "        self.this = this()",
    `        self.is_incremental = ${options.isIncremental ? "True" : "False"}`,
    ...(mlflowSections
      ? [
        "dbt = dbtObj()",
        ...mlflowSections.beforeModelSource,
        options.code,
        ...mlflowSections.afterModelSource,
        ...mlflowSections.activeRun
      ]
      : [options.code, "dbt = dbtObj()", ...modelExecution])
  ].join("\n");
}
