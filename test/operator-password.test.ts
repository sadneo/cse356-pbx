import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { updateManifest, remoteUpdate, validateDestination } from "../scripts/operator-password.ts";

const other = {
  apiVersion: "v1",
  kind: "Secret",
  metadata: { name: "pbx-internal", namespace: "pbx" },
  stringData: { token: "preserve-me" },
};
const original = stringify({ apiVersion: "v1", kind: "List", items: [other] });

test("adds and replaces the operator secret while preserving other credentials", () => {
  const first = updateManifest(original, "first-hash");
  const second = updateManifest(first.manifest, "second-hash");
  const items = parse(second.manifest).items;
  expect(items).toHaveLength(2);
  expect(items[0]).toEqual(other);
  expect(items[1]).toEqual(parse(second.secret));
  expect(items[1].stringData.passwordHash).toBe("second-hash");
});

test("updates multi-document manifests without retaining an old encoded hash", () => {
  const existing = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-operator", namespace: "pbx" },
    data: { passwordHash: "b2xk" },
  };
  const result = updateManifest(`${stringify(other)}---\n${stringify(existing)}`, "new");
  expect(result.manifest).not.toContain("b2xk");
  expect(result.manifest).toContain("preserve-me");
});

test("preserves string credentials under Kubernetes YAML 1.1 interpretation", () => {
  const source = stringify(
    { ...other, stringData: { password: "on", username: "yes" } },
    { compat: "yaml-1.1" },
  );
  const result = updateManifest(source, "new-hash");
  const resources = result.manifest.split("---\n").map((doc) => parse(doc, { version: "1.1" }));
  expect(resources[0].stringData).toEqual({ password: "on", username: "yes" });
});

test("rejects malformed, empty and duplicate manifests without printing their contents", () => {
  for (const input of [
    "",
    "secret: [sensitive",
    "kind: List\nitems: nope",
    `${original}---\n${original}`,
  ]) {
    expect(() => updateManifest(input, "hash")).toThrow("Invalid secrets manifest");
  }
});

test("accepts root SSH destinations and rejects SSH options and shell syntax", () => {
  expect(() => validateDestination("root@130.245.136.47")).not.toThrow();
  expect(() => validateDestination("root@cluster-1")).not.toThrow();
  for (const value of ["-oProxyCommand=evil", "root@host;id", "root@host\n", "host"]) {
    expect(() => validateDestination(value)).toThrow();
  }
});

const directories: string[] = [];
afterEach(() =>
  directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })),
);

function remoteFixture() {
  const dir = mkdtempSync(join(tmpdir(), "pbx-operator-"));
  directories.push(dir);
  const file = join(dir, "secrets.yaml");
  const log = join(dir, "commands");
  writeFileSync(file, original);
  const k3s = join(dir, "k3s");
  writeFileSync(
    k3s,
    `#!/bin/sh
printf "%s\\n" "$*" >> "$COMMAND_LOG"
case "$*" in
  *--dry-run=server*) test "$FAIL_APPLY" != 1 ;;
  *apply*) cat "$6" > "$COMMAND_LOG.applied"; test "$FAIL_STAGE" != apply ;;
  *rollout\\ restart*) test "$FAIL_STAGE" != restart ;;
esac
`,
  );
  chmodSync(k3s, 0o700);
  const update = updateManifest(original, "new-hash");
  const run = (env = {}) =>
    spawnSync("bash", ["-s"], {
      input: remoteUpdate(file, original, update),
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, COMMAND_LOG: log, ...env },
    });
  return { file, log, run, update };
}

test("persists atomically with private permissions and applies only the operator secret before restarting", () => {
  const { file, log, run, update } = remoteFixture();
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(update.manifest);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(log, "utf8")).toContain("rollout status deployment/identity");
  expect(parse(readFileSync(`${log}.applied`, "utf8"))).toEqual(parse(update.secret));
  expect(result.stdout + result.stderr).not.toContain("new-hash");
});

test("leaves the new persistent hash available for retry after apply or restart failures", () => {
  for (const stage of ["apply", "restart"]) {
    const { file, log, run, update } = remoteFixture();
    const result = run({ FAIL_STAGE: stage });
    expect(result.status).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe(update.manifest);
    expect(readFileSync(log, "utf8")).not.toContain("rollout status");
  }
});

test("CLI rejects missing destinations and noninteractive password input", () => {
  for (const args of [[], ["root@cluster-1"]]) {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/operator-password.ts", ...args],
      {
        encoding: "utf8",
        input: "do-not-read-as-password",
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(args.length ? "interactive terminal" : "Usage:");
    expect(result.stdout + result.stderr).not.toContain("do-not-read-as-password");
  }
});

test("refuses stale updates and leaves the persistent manifest untouched when validation fails", () => {
  const fixture = remoteFixture();
  expect(fixture.run({ FAIL_APPLY: "1" }).status).not.toBe(0);
  expect(readFileSync(fixture.file, "utf8")).toBe(original);
  expect(readFileSync(fixture.log, "utf8")).not.toContain("rollout");
  writeFileSync(fixture.file, original + "# changed\n");
  expect(fixture.run().status).not.toBe(0);
  expect(readFileSync(fixture.file, "utf8")).toBe(original + "# changed\n");
});
