import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseAllDocuments, stringify } from "yaml";
import { hashPassword } from "../packages/runtime/src/auth.ts";

type Resource = {
  apiVersion: string;
  kind: string;
  metadata?: { name: string; namespace?: string };
  items?: Resource[];
};

export function updateManifest(source: string, passwordHash: string) {
  const operator = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name: "pbx-operator", namespace: "pbx" },
    stringData: { passwordHash },
  };
  try {
    const documents = parseAllDocuments(source);
    if (!documents.length || documents.some((doc) => doc.errors.length)) throw new Error();
    const resources = documents.map((doc) => doc.toJS() as Resource);
    const seen = new Set<string>();
    let replaced = false;
    function visit(resource: Resource): Resource {
      if (!resource || typeof resource !== "object" || resource.apiVersion !== "v1")
        throw new Error();
      if (resource.kind === "List") {
        if (!Array.isArray(resource.items)) throw new Error();
        resource.items = resource.items.map(visit);
      } else {
        if (resource.kind !== "Secret" || !resource.metadata?.name) throw new Error();
        const key = `${resource.metadata.namespace ?? "default"}/${resource.metadata.name}`;
        if (seen.has(key)) throw new Error();
        seen.add(key);
        if (key === "pbx/pbx-operator") {
          replaced = true;
          return operator;
        }
      }
      return resource;
    }
    const updated = resources.map(visit);
    if (!replaced) {
      const list = updated.find((resource) => resource.kind === "List");
      if (list) list.items!.push(operator);
      else updated.push(operator);
    }
    return {
      manifest: updated
        .map((resource) => stringify(resource, { compat: "yaml-1.1" }))
        .join("---\n"),
      secret: stringify(operator),
    };
  } catch {
    // Parser diagnostics can include secret values.
    throw new Error("Invalid secrets manifest; refusing to change credentials");
  }
}

export function validateDestination(destination: string) {
  if (!/^root@[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(destination))
    throw new Error("Usage: pnpm operator:set-password root@<cluster1-ip>");
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function remoteUpdate(
  file: string,
  original: string,
  update: { manifest: string; secret: string },
) {
  const digest = createHash("sha256").update(original).digest("hex");
  return `set -euo pipefail
umask 077
file=${quote(file)}
exec 9>"$file.operator.lock"
flock -x 9
test -f "$file" && test ! -L "$file" || { echo 'Expected a regular secrets file' >&2; exit 1; }
test "$(sha256sum "$file" | cut -d ' ' -f 1)" = ${quote(digest)} || { echo 'Secrets file changed; rerun the command' >&2; exit 1; }
manifest=$(mktemp "$file.XXXXXX")
secret=$(mktemp "$file.operator.XXXXXX")
trap 'rm -f "$manifest" "$secret"' EXIT
base64 -d > "$manifest" <<'PBX_MANIFEST'
${Buffer.from(update.manifest).toString("base64")}
PBX_MANIFEST
base64 -d > "$secret" <<'PBX_SECRET'
${Buffer.from(update.secret).toString("base64")}
PBX_SECRET
if ! k3s kubectl -n pbx apply --dry-run=server -f "$secret" >/dev/null 2>&1; then
  echo 'Secret validation failed; persistent credentials unchanged' >&2
  exit 1
fi
mv -f "$manifest" "$file"
if ! k3s kubectl -n pbx apply -f "$secret" >/dev/null 2>&1; then
  echo 'Secret saved to disk but apply failed; rerun the command to finish' >&2
  exit 1
fi
k3s kubectl -n pbx rollout restart deployment/identity
k3s kubectl -n pbx rollout status deployment/identity --timeout=5m
`;
}

function ssh(destination: string, command: string, input?: string) {
  const result = spawnSync("ssh", ["-T", destination, command], {
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "inherit"],
  });
  if (result.error || result.status !== 0)
    throw new Error("SSH command failed; see diagnostics above");
  return result.stdout;
}

async function main() {
  const [destination, ...extra] = process.argv.slice(2);
  validateDestination(destination ?? "");
  if (extra.length) throw new Error("Usage: pnpm operator:set-password root@<cluster1-ip>");
  if (!process.stdin.isTTY) throw new Error("Run this command in an interactive terminal");
  const prompt = spawnSync(
    "bash",
    [
      "-c",
      `
set -e
IFS= read -r -s -p 'Operator password: ' password
printf '\\n' >&2
IFS= read -r -s -p 'Confirm password: ' confirmation
printf '\\n' >&2
test "$password" = "$confirmation" || { echo 'Passwords do not match' >&2; exit 1; }
printf '%s' "$password"
`,
    ],
    { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] },
  );
  if (prompt.error || prompt.status !== 0) throw new Error("Password entry cancelled");
  if (!prompt.stdout.length || prompt.stdout.length > 256)
    throw new Error("Password must contain 1 to 256 characters");
  const passwordHash = await hashPassword(prompt.stdout);
  const file = "/var/lib/pbx-platform/secrets.yaml";
  const original = ssh(destination!, `cat ${quote(file)}`);
  const update = updateManifest(original, passwordHash);
  process.stdout.write(ssh(destination!, "bash -s", remoteUpdate(file, original, update)));
  const origin = ssh(
    destination!,
    "k3s kubectl -n pbx exec deploy/identity -- printenv PUBLIC_ORIGIN",
  ).trim();
  const url = new URL(origin);
  if (url.protocol !== "https:")
    throw new Error("Password configured, but PUBLIC_ORIGIN must use HTTPS for secure login");
  console.log(`Operator password configured. Log in as operator at ${url.origin}/login`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
