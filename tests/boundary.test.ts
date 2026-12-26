import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { boundaryViolations, checkBoundary } from "../src/setup/boundary.ts";

const root = mkdtempSync(join(tmpdir(), "boundary-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
const write = (dir: string, file: string, text: string) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};

// An engine repo with a v1.0.0 tag, and a client repo made from it with `upstream` pointing back.
function engineAndClient(name: string) {
  const engine = join(root, `${name}-engine`);
  mkdirSync(engine);
  git(engine, "init", "-q", "-b", "main");
  write(engine, "src/core/pipeline.ts", "export const x = 1;\n");
  write(engine, "client/config.ts", "export const name = 'Example Shop';\n");
  write(engine, "README.md", "engine\n");
  write(engine, ".engine-version", "v1.0.0\n");
  git(engine, "add", "-A");
  git(engine, "commit", "-q", "-m", "v1");
  git(engine, "tag", "v1.0.0");

  const client = join(root, `${name}-client`);
  git(root, "clone", "-q", engine, client);
  git(client, "remote", "rename", "origin", "upstream");
  return { engine, client };
}

describe("boundaryViolations", () => {
  it("allows client/, env files, .engine-version and README.md only", () => {
    expect(
      boundaryViolations(["client/config.ts", "client/knowledge/a.md", ".env", ".env.local", ".engine-version", "README.md", "src/x.ts", "migrations\\9.sql"]),
    ).toEqual(["migrations/9.sql", "src/x.ts"]);
  });
});

describe("checkBoundary", () => {
  it("passes in the engine repo (no upstream remote)", () => {
    const { engine } = engineAndClient("engine");
    expect(checkBoundary(engine, {}).kind).toBe("engine");
  });

  it("passes a client repo that changed only client/ and README.md", () => {
    const { client } = engineAndClient("clean");
    write(client, "client/config.ts", "export const name = 'Zari Threads';\n");
    write(client, "README.md", "Zari Threads support\n");
    git(client, "commit", "-qam", "client config");
    expect(checkBoundary(client, {})).toMatchObject({ kind: "ok", tag: "v1.0.0" });
  });

  it("fails a client repo with an edited src/ file, committed or not, and lists it", () => {
    const { client } = engineAndClient("dirty");
    write(client, "src/core/pipeline.ts", "export const x = 2;\n");
    write(client, "src/new-file.ts", "export {};\n");
    const r = checkBoundary(client, {});
    expect(r.kind).toBe("violations");
    if (r.kind !== "violations") return;
    expect(r.files).toEqual(["src/core/pipeline.ts", "src/new-file.ts"]);
    expect(r.message).toContain("UPGRADING.md");
  });

  it("fails clearly when .engine-version is missing or not a tag", () => {
    const { client } = engineAndClient("noversion");
    write(client, ".engine-version", "latest\n");
    expect(checkBoundary(client, {})).toMatchObject({ kind: "error" });
  });

  describe("in GitHub Actions (only `origin`, no `upstream`)", () => {
    const ci = (repository: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: repository,
      ENGINE_REPOSITORY: "owner/engine",
      ...extra,
    });
    // CI's view of a client repo: its own history and tags from origin, and no upstream remote.
    const ciClient = (name: string) => {
      const { client } = engineAndClient(name);
      git(client, "remote", "remove", "upstream");
      return client;
    };

    it("recognises the engine by its repository name", () => {
      const { engine } = engineAndClient("ci-engine");
      expect(checkBoundary(engine, ci("Owner/Engine")).kind).toBe("engine");
    });

    it("checks a client repo even though it has no upstream remote", () => {
      const client = ciClient("ci-dirty");
      write(client, "src/core/pipeline.ts", "export const x = 2;\n");
      git(client, "commit", "-qam", "engine edit in a client repo");
      expect(checkBoundary(client, ci("client-org/shop-support"))).toMatchObject({ kind: "violations", files: ["src/core/pipeline.ts"] });
    });

    it("passes a clean client repo", () => {
      const client = ciClient("ci-clean");
      write(client, "client/config.ts", "export const name = 'Zari Threads';\n");
      git(client, "commit", "-qam", "client config");
      expect(checkBoundary(client, ci("client-org/shop-support"))).toMatchObject({ kind: "ok", tag: "v1.0.0" });
    });

    it("fails, saying how to fix it, when the engine tag was never pushed to the client repo", () => {
      const client = ciClient("ci-notag");
      git(client, "tag", "-d", "v1.0.0");
      const r = checkBoundary(client, ci("client-org/shop-support"));
      expect(r.kind).toBe("error");
      expect(r.message).toContain("git push origin v1.0.0");
    });

    it("checks rather than waves through when ENGINE_REPOSITORY is not set", () => {
      const { engine } = engineAndClient("ci-unset");
      write(engine, "src/core/pipeline.ts", "export const x = 3;\n");
      git(engine, "commit", "-qam", "unreleased engine work");
      expect(checkBoundary(engine, ci("owner/engine", { ENGINE_REPOSITORY: "" })).kind).toBe("violations");
    });
  });

  it("treats ENGINE_REPO=1 as the engine even with an upstream remote", () => {
    const { client } = engineAndClient("forced");
    expect(checkBoundary(client, { ENGINE_REPO: "1" }).kind).toBe("engine");
  });
});
