import { DbtError } from "../core/errors.js";
import type { DbtAdapter, DbtNode, RelationParts } from "../core/types.js";

export async function applyResourceLakeFormationTags(options: {
  adapter: DbtAdapter;
  node: DbtNode;
  relation: RelationParts;
}): Promise<void> {
  const { adapter, node, relation } = options;
  if (adapter.type !== "athena") return;
  const config = Object.hasOwn(node.config, "lf_tags_config") ? node.config.lf_tags_config : node.config.lfTagsConfig;
  if (config === undefined) return;
  if (!adapter.applyResourceLakeFormationTags) {
    throw new DbtError(`Athena adapter does not implement Lake Formation tag management for ${node.resourceType} ${node.name}`, {
      code: "UNSUPPORTED_LF_TAGS",
      filePath: node.originalFilePath
    });
  }
  await adapter.applyResourceLakeFormationTags({ relation, config, filePath: node.originalFilePath });
}
