import { DbtError } from "../core/errors.js";
import type {
  DbtAdapter,
  DbtCatalogDefinition,
  DbtNode,
  DbtProfile,
  DbtProject,
  UnitTestDefinition,
} from "../core/types.js";
import { configureAdapterProjectFlags, createAdapterForProfile } from "../adapter/registry.js";
import { adapterTypeForNode, profileForAdapterType } from "../config/profile.js";
import { projectQuotingPolicyForAdapter } from "../config/project.js";
import type { discoverProject } from "../project/discover.js";

export type AdapterRoutedResource = DbtNode | UnitTestDefinition;

export function adapterTypeForResource(resource: AdapterRoutedResource, profile: DbtProfile, discovered: Awaited<ReturnType<typeof discoverProject>>): string {
  if (resource.config.adapter === undefined && resource.resourceType === "unit_test") {
    const model = discovered.nodes.find((candidate) => candidate.uniqueId === resource.modelUniqueId);
    if (model) return adapterTypeForNode(model, profile);
  }
  if (resource.config.adapter === undefined && resource.resourceType === "test" && resource.testMetadata?.attachedNode) {
    const attachedNodeId = resource.testMetadata.attachedNode;
    const model = discovered.nodes.find((candidate) => candidate.uniqueId === attachedNodeId);
    if (model) return adapterTypeForNode(model, profile);
    const source = discovered.sources.find((candidate) => candidate.uniqueId === attachedNodeId);
    if (source) return adapterTypeForNode(source, profile);
  }
  return adapterTypeForNode(resource, profile);
}

export function adapterContextForResource(
  resource: AdapterRoutedResource,
  profile: DbtProfile,
  adapters: ReadonlyMap<string, DbtAdapter>,
  discovered: Awaited<ReturnType<typeof discoverProject>>,
): { adapterType: string; profile: DbtProfile; adapter: DbtAdapter } {
  const adapterType = adapterTypeForResource(resource, profile, discovered);
  const nodeProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
  const nodeAdapter = adapters.get(adapterType);
  if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not available for ${resource.uniqueId}`, { code: "ADAPTER_NOT_FOUND" });
  return { adapterType, profile: nodeProfile, adapter: nodeAdapter };
}

export async function createAdaptersForTypes(
  profile: DbtProfile,
  defaultAdapter: DbtAdapter,
  adapterTypes: Iterable<string>,
  project: DbtProject,
  userSettingsFlags?: Readonly<Record<string, unknown>>,
): Promise<Map<string, DbtAdapter>> {
  const adapters = new Map<string, DbtAdapter>([[profile.adapterType, defaultAdapter]]);
  try {
    for (const adapterType of adapterTypes) {
      if (adapterType === profile.adapterType || adapters.has(adapterType)) continue;
      const nodeProfile = profileForAdapterType(profile, adapterType);
      const nodeAdapter = await createAdapterForProfile(nodeProfile, {
        baseDirectory: project.root,
        project,
        ...(userSettingsFlags ? { userSettingsFlags } : {}),
      });
      if (!nodeAdapter) throw new DbtError(`The ${JSON.stringify(adapterType)} adapter is not installed`, { code: "ADAPTER_NOT_FOUND" });
      adapters.set(adapterType, nodeAdapter);
    }
    const defaultAdapterType = profile.defaultAdapterType ?? profile.adapterType;
    for (const [adapterType, adapter] of adapters) {
      adapter.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(project.config, adapterType, defaultAdapterType));
      configureAdapterProjectFlags(adapter, project, userSettingsFlags);
    }
  } catch (error) {
    await Promise.allSettled([...adapters.entries()].filter(([type]) => type !== profile.adapterType).map(([, adapter]) => adapter.close()));
    throw error;
  }
  return adapters;
}

export async function connectAdapterMap(
  profile: DbtProfile,
  adapters: ReadonlyMap<string, DbtAdapter>,
  catalogs: readonly DbtCatalogDefinition[] = [],
): Promise<() => Promise<void>> {
  const connected: DbtAdapter[] = [];
  try {
    for (const [adapterType, adapter] of adapters) {
      const adapterProfile = adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
      connected.push(adapter);
      await adapter.connect(adapterProfile, catalogs);
    }
  } catch (error) {
    await Promise.allSettled([...connected].reverse().map((adapter) => adapter.close()));
    throw error;
  }
  return async () => {
    const results = await Promise.allSettled([...connected].reverse().map((adapter) => adapter.close()));
    const failedClose = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failedClose) throw failedClose.reason;
  };
}
