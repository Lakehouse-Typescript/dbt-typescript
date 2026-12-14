import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DbtProject } from "../core/types.js";
import type { ProjectParsePerformance } from "./discover.js";

export interface ParsePerformanceArtifact extends ProjectParsePerformance {
  process_manifest_elapsed: number;
  load_all_elapsed: number;
}

export async function writeParsePerformanceArtifact(project: DbtProject, artifact: ParsePerformanceArtifact): Promise<string> {
  const filePath = path.resolve(project.root, project.config.targetPath, "perf_info.json");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  return filePath;
}
