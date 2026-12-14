import { readFile } from "node:fs/promises";
import path from "node:path";
import ignore from "ignore";

export type DbtIgnoreMatcher = ReturnType<typeof ignore>;

export async function loadDbtIgnore(projectRoot: string): Promise<DbtIgnoreMatcher> {
  const matcher = ignore();
  try {
    matcher.add(await readFile(path.join(projectRoot, ".dbtignore"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return matcher;
}

export function isDbtPathIgnored(
  projectRoot: string,
  absolutePath: string,
  matcher: DbtIgnoreMatcher,
  directory = false
): boolean {
  const relativePath = path.relative(path.resolve(projectRoot), path.resolve(absolutePath));
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) return false;
  const normalized = relativePath.split(path.sep).join("/");
  return matcher.ignores(directory ? `${normalized}/` : normalized);
}
