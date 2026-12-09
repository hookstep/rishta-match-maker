// Guards for .github/workflows. This repository is public, so a workflow that reads a
// service-account JSON key, or runs an action by a movable tag, is a way into the whole
// GCP project. The deploy must stay keyless (Workload Identity Federation).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// __dirname, not import.meta.url: under the jsdom environment import.meta.url is not a file: URL.
const REPO_ROOT = path.resolve(__dirname, "../..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const DEPLOY = "deploy-cloudrun.yml";

type Workflow = { name: string; text: string; code: string };

/** Drops whole-line comments and trailing ` # ...` comments, so documentation cannot trip or satisfy a check. */
function stripComments(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s+#.*$/, ""))
    .join("\n");
}

const workflows: Workflow[] = readdirSync(WORKFLOWS_DIR)
  .filter((name) => /\.ya?ml$/.test(name))
  .sort()
  .map((name) => {
    const text = readFileSync(path.join(WORKFLOWS_DIR, name), "utf8");
    return { name, text, code: stripComments(text) };
  });

function workflow(name: string): Workflow {
  const found = workflows.find((w) => w.name === name);
  if (!found) throw new Error(`missing workflow ${name}`);
  return found;
}

function actionRefs(code: string): string[] {
  return [...code.matchAll(/^\s*(?:-\s+)?uses:\s*["']?([^\s"']+)/gm)].map((m) => m[1]);
}

describe("GitHub Actions workflows", () => {
  it("are all checked", () => {
    expect(workflows.map((w) => w.name)).toEqual(expect.arrayContaining(["ci.yml", DEPLOY]));
  });

  it.each(workflows)("$name never reads a service-account JSON key", ({ code }) => {
    expect(code).not.toMatch(/credentials_json\s*:/);
    expect(code).not.toMatch(/secrets\.GCP_SA_(JSON|KEY)\b/);
    expect(code).not.toMatch(/GOOGLE_(APPLICATION_)?CREDENTIALS\s*:/);
  });

  it.each(workflows)("$name pins every third-party action to a full commit SHA", ({ code }) => {
    const refs = actionRefs(code).filter((ref) => !ref.startsWith("./"));
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref, `${ref} must be pinned to a 40-character commit SHA`).toMatch(
        /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/,
      );
    }
  });

  it.each(workflows)("$name keeps a version comment next to each pinned SHA", ({ text }) => {
    for (const line of text.split("\n").filter((l) => /uses:\s*\S+@[0-9a-f]{40}/.test(l))) {
      expect(line, line.trim()).toMatch(/#\s*v\d+(\.\d+)*\s*$/);
    }
  });

  it.each(workflows)("$name sets token permissions and never write-all", ({ code }) => {
    expect(code).toMatch(/^\s*permissions:/m);
    expect(code).not.toMatch(/permissions:\s*write-all/);
  });

  it.each(workflows)("$name checks out without persisting the GitHub token", ({ code }) => {
    const lines = code.split("\n");
    lines.forEach((line, i) => {
      if (!/uses:\s*actions\/checkout@/.test(line)) return;
      const step = lines.slice(i + 1, i + 4).join("\n");
      expect(step, `checkout at line ${i + 1}`).toMatch(/persist-credentials:\s*false/);
    });
  });

  it("only the deploy workflow may mint an OIDC token", () => {
    for (const w of workflows) {
      const count = (w.code.match(/id-token:\s*write/g) ?? []).length;
      expect(count, w.name).toBe(w.name === DEPLOY ? 1 : 0);
    }
  });
});

describe("Cloud Run deploy", () => {
  const { code } = workflow(DEPLOY);

  it("authenticates through Workload Identity Federation", () => {
    expect(code).toMatch(
      /workload_identity_provider:\s*\$\{\{\s*vars\.GCP_WORKLOAD_IDENTITY_PROVIDER\s*\}\}/,
    );
    expect(code).toMatch(/service_account:\s*\$\{\{\s*vars\.GCP_DEPLOY_SERVICE_ACCOUNT\s*\}\}/);
  });

  it("skips the deploy job until the federation variables exist", () => {
    expect(code).toMatch(/needs:\s*preflight/);
    expect(code).toMatch(/if:\s*needs\.preflight\.outputs\.ready\s*==\s*'true'/);
    expect(code).toMatch(/WIF_PROVIDER:\s*\$\{\{\s*vars\.GCP_WORKLOAD_IDENTITY_PROVIDER\s*\}\}/);
    expect(code).toMatch(/DEPLOY_SA:\s*\$\{\{\s*vars\.GCP_DEPLOY_SERVICE_ACCOUNT\s*\}\}/);
  });

  it("does not run for pull requests (forks never reach the deploy identity)", () => {
    expect(code).not.toMatch(/^\s*pull_request(_target)?:/m);
  });
});

describe("Docker build context", () => {
  it("never includes the auth action's credential file", () => {
    const dockerignore = readFileSync(path.join(REPO_ROOT, ".dockerignore"), "utf8");
    expect(dockerignore.split("\n")).toContain("gha-creds-*.json");
  });
});
