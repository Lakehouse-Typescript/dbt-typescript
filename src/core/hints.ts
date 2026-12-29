import { dbtConsole } from "./logging.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type DbtHintType = "reuse_relations_on_too_many_models";

export const DBT_HINT_MESSAGES: Readonly<Record<DbtHintType, string>> = {
  reuse_relations_on_too_many_models:
    "You're rebuilding a lot from scratch. You can use state to skip models that haven't changed: https://docs.getdbt.com/docs/optimize-builds?utm_source=dbt-cli",
};

const HINT_COOLDOWN_SECONDS = 7 * 24 * 60 * 60;
const HINT_TIMESTAMP_FILE = "hint_ts.json";

type HintTimestampMap = Record<string, number>;

async function readHintTimestamps(filePath: string): Promise<HintTimestampMap> {
  try {
    const value: unknown = JSON.parse(await readFile(filePath, "utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1])));
  } catch {
    return {};
  }
}

export async function showDbtHint(hintType: DbtHintType, options: { enabled?: boolean; homeDirectory?: string; now?: number } = {}): Promise<boolean> {
  if (options.enabled === false) return false;
  const homeDirectory = options.homeDirectory ?? os.homedir();
  const filePath = path.join(homeDirectory, ".dbt", HINT_TIMESTAMP_FILE);
  const timestamps = await readHintTimestamps(filePath);
  const now = options.now ?? Date.now();
  const nowSeconds = Math.floor(now / 1_000);
  const lastShown = timestamps[hintType] ?? 0;
  if (nowSeconds - lastShown < HINT_COOLDOWN_SECONDS) return false;

  dbtConsole.info(`[HINT] ${DBT_HINT_MESSAGES[hintType]}`);
  timestamps[hintType] = nowSeconds;
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify(timestamps), "utf8");
  } catch {
    // A local hint timestamp is optional and never changes command success.
  }
  return true;
}
