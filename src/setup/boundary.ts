import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The one rule of a client repo: it differs from the engine release it was made from (the tag in
// .engine-version, on the `upstream` remote) only in client/, its env files, .engine-version and
// README.md. Everything else is engine code, changed in the engine and merged in by an upgrade.

const ALLOWED = [/^client\//, /^\.engine-version$/, /^\.env(\..*)?$/, /^README\.md$/];

export function boundaryViolations(changedFiles: readonly string[]): string[] {
  return [...new Set(changedFiles.map((f) => f.replaceAll("\\", "/").trim()).filter(Boolean))]
    .filter((f) => !ALLOWED.some((re) => re.test(f)))
    .sort();
}

export type BoundaryResult =
  | { kind: "engine"; message: string }
  | { kind: "ok"; tag: string; message: string }
  | { kind: "violations"; tag: string; files: string[]; message: string }
  | { kind: "error"; message: string };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// Engine or client? On a developer machine a client repo has the `upstream` remote (the engine) and
// the engine has none. In GitHub Actions the checkout only has `origin`, so the remote says nothing
// there: CI compares the repository it runs in with the engine's own (ENGINE_REPOSITORY, set in
// .github/workflows/ci.yml). Anything else in CI is a client repo and is checked, never waved through.
function isEngine(remotes: string[], env: NodeJS.ProcessEnv): boolean {
  if (env.ENGINE_REPO === "1") return true;
  if (env.GITHUB_ACTIONS === "true") {
    const engine = (env.ENGINE_REPOSITORY ?? "").trim().toLowerCase();
    return engine !== "" && (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase() === engine;
  }
  return !remotes.includes("upstream");
}

export function checkBoundary(cwd: string, env: NodeJS.ProcessEnv = process.env): BoundaryResult {
  const remotes = git(cwd, ["remote"]).split(/\s+/).filter(Boolean);
  if (isEngine(remotes, env)) {
    return { kind: "engine", message: "Engine repo: the client boundary does not apply here." };
  }
  const versionFile = join(cwd, ".engine-version");
  if (!existsSync(versionFile)) return { kind: "error", message: "This is a client repo but it has no .engine-version file." };
  const tag = readFileSync(versionFile, "utf8").trim();
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) return { kind: "error", message: `.engine-version must hold a release tag like v1.0.0 (found "${tag}").` };
  let fetchError: string | null = null;
  if (remotes.includes("upstream")) {
    try {
      git(cwd, ["fetch", "--quiet", "upstream", "tag", tag, "--no-tags"]);
    } catch (error) {
      fetchError = (error as Error).message.split("\n")[0] ?? "unknown error";
    }
  }
  // Already present locally is fine: fetched before (offline machines), or in CI pushed to origin
  // with the client repo and checked out with its tags.
  try {
    git(cwd, ["rev-parse", "--verify", "--quiet", `${tag}^{commit}`]);
  } catch {
    return {
      kind: "error",
      message: fetchError
        ? `Could not fetch tag ${tag} from upstream: ${fetchError}`
        : `Tag ${tag} (from .engine-version) is not in this repo. Push it to the client repo: git push origin ${tag}`,
    };
  }
  const changed = [
    ...git(cwd, ["diff", "--name-only", tag]).split("\n"),
    ...git(cwd, ["ls-files", "--others", "--exclude-standard"]).split("\n"),
  ];
  const files = boundaryViolations(changed);
  if (!files.length) return { kind: "ok", tag, message: `Client repo matches engine ${tag} outside client/.` };
  return {
    kind: "violations",
    tag,
    files,
    message: `These files differ from engine ${tag} but may only change in the engine:\n${files.map((f) => `  ${f}`).join("\n")}\nMake the change in the engine, release it, and merge the release here (see UPGRADING.md).`,
  };
}
