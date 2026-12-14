import { execFile as execFileCallback, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export interface ProjectGitMetadata {
  gitSha: string | null;
  gitBranch: string | null;
  gitUncommittedChanges: boolean | null;
}

async function gitOutput(args: string[], directory: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile("git", args, {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  } catch {
    return undefined;
  }
}

function hasGitChanges(directory: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    let settled = false;
    let hasOutput = false;
    const finish = (result: boolean | null): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["status", "--porcelain=v1", "--untracked-files=normal"], {
        cwd: directory,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish(null);
      return;
    }
    if (!child.stdout) {
      child.kill();
      finish(null);
      return;
    }
    child.stdout.on("data", () => {
      hasOutput = true;
      child.kill();
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(hasOutput ? true : code === 0 ? false : null));
  });
}

function withoutLineEnding(value: string): string {
  return value.replace(/\r?\n$/, "");
}

function nonEmptyLine(value: string | undefined): string | null {
  if (value === undefined) return null;
  const line = withoutLineEnding(value).trim();
  return line.length > 0 ? line : null;
}

export async function readProjectGitMetadata(projectRoot: string): Promise<ProjectGitMetadata> {
  const repositoryRootOutput = await gitOutput(["rev-parse", "--show-toplevel"], projectRoot);
  const repositoryRoot = repositoryRootOutput === undefined ? undefined : withoutLineEnding(repositoryRootOutput);
  if (!repositoryRoot) return { gitSha: null, gitBranch: null, gitUncommittedChanges: null };

  const [sha, branch, changes] = await Promise.all([
    gitOutput(["rev-parse", "--verify", "HEAD"], repositoryRoot),
    gitOutput(["symbolic-ref", "--quiet", "--short", "HEAD"], repositoryRoot),
    hasGitChanges(repositoryRoot),
  ]);

  return {
    gitSha: nonEmptyLine(sha),
    gitBranch: nonEmptyLine(branch),
    gitUncommittedChanges: changes,
  };
}
