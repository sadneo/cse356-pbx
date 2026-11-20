import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { parse } from "yaml";

const hasYq = spawnSync("yq", ["--version"], { encoding: "utf8" }).stdout?.includes("mikefarah/yq");
const directories: string[] = [];
afterEach(() =>
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })),
);

function fixture(original: string) {
  const directory = mkdtempSync(join(tmpdir(), "operator-shell-"));
  directories.push(directory);
  const file = join(directory, "secrets.yaml");
  writeFileSync(file, original);
  writeFileSync(join(directory, "original"), original);
  writeFileSync(join(directory, "hash"), "new-hash");
  const k3s = join(directory, "k3s");
  writeFileSync(
    k3s,
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$WORKSPACE/commands"
case "$*" in
  *--dry-run=server*) [[ $FAIL_STAGE != validation ]] ;;
  *apply*) cp "\${@: -1}" "$WORKSPACE/applied"; [[ $FAIL_STAGE != apply ]] ;;
  *rollout*) [[ $FAIL_STAGE != rollout ]] ;;
esac
`,
  );
  chmodSync(k3s, 0o700);
  const ssh = join(directory, "ssh");
  writeFileSync(
    ssh,
    `#!/usr/bin/env bash
command=$(printf '%s' "$3" | sed "s|/var/lib/pbx-platform/secrets.yaml|$FILE|g")
exec bash -c "$command"
`,
  );
  chmodSync(ssh, 0o700);
  const run = (code: string, stage = "") =>
    spawnSync("bash", ["-c", `set -euo pipefail\nsource scripts/operator-password.sh\n${code}`], {
      encoding: "utf8",
      env: {
        ...process.env,
        WORKSPACE: directory,
        FILE: file,
        FAIL_STAGE: stage,
        PATH: `${directory}:${process.env.PATH}`,
      },
    });
  return { directory, file, run, digest: createHash("sha256").update(original).digest("hex") };
}

const original = `apiVersion: v1
kind: List
items:
- apiVersion: v1
  kind: Secret
  metadata: {name: pbx-operator, namespace: pbx}
  stringData: {passwordHash: &shared old-value}
- apiVersion: v1
  kind: Secret
  metadata: {name: other, namespace: pbx}
  stringData: {token: *shared, password: "on", username: "yes"}
`;

describe.skipIf(!hasYq)("Bash operator password workflow (requires Mike Farah yq v4)", () => {
  test("preserves anchors and string credentials when replacing the operator", () => {
    const { directory, run } = fixture(original);
    const result = run('build_manifest "$WORKSPACE"');
    expect(result.status, result.stderr).toBe(0);
    const manifest = parse(readFileSync(join(directory, "manifest"), "utf8"));
    expect(manifest.items).toHaveLength(2);
    expect(manifest.items[0].stringData).toEqual({
      token: "old-value",
      password: "on",
      username: "yes",
    });
    expect(manifest.items[1].stringData).toEqual({ passwordHash: "new-hash" });
  });

  test("rejects duplicate and malformed input without overwriting the original", () => {
    for (const source of [original + "---\n" + original, "kind: [broken"]) {
      const { run, file } = fixture(source);
      expect(run('build_manifest "$WORKSPACE"').status).not.toBe(0);
      expect(readFileSync(file, "utf8")).toBe(source);
    }
  });

  test("streams the payload to the remote function and applies only the operator", () => {
    const { directory, run } = fixture(original);
    const result = run('build_manifest "$WORKSPACE"\ndeploy root@fixture "$WORKSPACE"');
    expect(result.status, result.stderr).toBe(0);
    expect(parse(readFileSync(join(directory, "applied"), "utf8")).metadata.name).toBe(
      "pbx-operator",
    );
    expect(readFileSync(join(directory, "commands"), "utf8")).toContain("rollout status");
  });

  test("refuses stale input and preserves the correct file state after failures", () => {
    for (const stage of ["stale", "validation", "apply", "rollout"]) {
      const { run, file, digest } = fixture(original);
      const result = run(
        `build_manifest "$WORKSPACE"
        tar -C "$WORKSPACE" -cf - manifest operator | apply_remote "$FILE" '${stage === "stale" ? "0".repeat(64) : digest}'`,
        stage,
      );
      expect(result.status).not.toBe(0);
      const persisted = readFileSync(file, "utf8");
      if (stage === "stale" || stage === "validation") expect(persisted).toBe(original);
      else expect(parse(persisted).items[1].stringData.passwordHash).toBe("new-hash");
    }
  });
});
