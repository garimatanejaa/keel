import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What `keel init` can tell about a repo from the files in it: how to install, test and lint it. */
export interface RepoCommands {
  setupCommand?: string;
  testCommand?: string;
  lintCommand?: string;
}

/** npm init's placeholder always fails, so no build could ever pass with it. */
const PLACEHOLDER = /no test specified/;

export function detectCommands(root: string): RepoCommands {
  const has = (file: string) => existsSync(join(root, file));
  const read = (file: string) => (has(file) ? readFileSync(join(root, file), "utf8") : "");

  if (has("package.json")) {
    const pkg = JSON.parse(read("package.json"));
    const scripts: Record<string, string> = pkg.scripts ?? {};
    const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lock") || has("bun.lockb") ? "bun" : "npm";
    const locked = pm !== "npm" || has("package-lock.json");
    const hasDependencies = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
    const install = pm === "npm" ? (locked ? "npm ci" : "npm install --no-package-lock") : `${pm} install --frozen-lockfile`;
    return {
      ...(hasDependencies && { setupCommand: install }),
      ...(scripts.test && !PLACEHOLDER.test(scripts.test) && { testCommand: pm === "bun" ? "bun run test" : `${pm} test` }),
      ...(scripts.lint && { lintCommand: `${pm} run lint` }),
    };
  }
  if (has("go.mod")) return { testCommand: "go test ./...", lintCommand: "go vet ./..." };
  if (has("Cargo.toml")) return { testCommand: "cargo test" };
  if (has("uv.lock")) return { setupCommand: "uv sync", testCommand: "uv run pytest" };
  if (/pytest/.test(read("pyproject.toml") + read("requirements.txt") + read("requirements-dev.txt")) || has("pytest.ini")) return { testCommand: "python3 -m pytest" };
  if (/^test:/m.test(read("Makefile"))) return { testCommand: "make test" };
  return {};
}
