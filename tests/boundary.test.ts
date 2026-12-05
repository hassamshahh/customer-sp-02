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

  it("treats ENGINE_REPO=1 as the engine even with an upstream remote", () => {
    const { client } = engineAndClient("forced");
    expect(checkBoundary(client, { ENGINE_REPO: "1" }).kind).toBe("engine");
  });
});
