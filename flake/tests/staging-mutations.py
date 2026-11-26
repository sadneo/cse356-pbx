"""Run assertion-targeted mutations on the builder, without editing its worktree."""
import json
import pathlib
import subprocess

sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
logs = pathlib.Path("/tmp/opencode/staging-task2-mutations") / sha
logs.mkdir(parents=True, exist_ok=True)
base = f'''
let
  f = builtins.getFlake "git+file:///srv/pbx.git?rev={sha}&allRefs=1";
  pkgs = import f.inputs.nixpkgs {{ system = "x86_64-linux"; }};
  lib = pkgs.lib;
  original = f.colmenaHive.nodes;
  mutation = NODE: original.${{NODE}}.extendModules {{
    modules = [ ({{ lib, ... }}: {{ OVERRIDE }}) ];
  }};
  nodes = original // {{ NODE = mutation "NODE"; }};
in (import (f.outPath + "/flake/tests/staging-isolation.nix") {{ inherit pkgs lib nodes; }}).drvPath
'''

cases = [
    ("target", "staging-1", 'deployment.targetHost = lib.mkForce "10.0.2.160";', "deployment targets"),
    ("ssh-identity", "staging-1", 'deployment.sshOptions = lib.mkForce [ ];', "SSH identity"),
    ("tags", "staging-1", 'deployment.tags = lib.mkForce [ "cluster" ];', "tags"),
    ("prod-tag", "cluster-1", 'deployment.tags = lib.mkForce [ "staging" ];', "tags"),
    ("prod-key", "cluster-1", 'users.users.root.openssh.authorizedKeys.keys = lib.mkForce [ "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeFmN6z0Qbo6ek7pfbKkUaTEz739f8d3Mjaaz7aoXqy pbx-staging-deploy" ];', "deploy key"),
    ("stage-key", "staging-1", 'users.users.root.openssh.authorizedKeys.keys = lib.mkForce [ ];', "deploy key"),
    ("plain-k3s", "staging-load", 'services.k3s.enable = lib.mkForce true;', "plain roles"),
    ("tools", "staging-load", 'environment.systemPackages = lib.mkForce [ ];', "packet tools"),
    ("secret-host", "staging-1", 'deployment.keys."secrets.yaml".keyCommand = lib.mkForce [ "ssh" "cluster-1" "cat /var/lib/pbx-platform/secrets.yaml" ];', "secret commands"),
    ("secret-source", "staging-1", 'deployment.keys."secrets.yaml".keyCommand = lib.mkForce [ "ssh" "staging-build" "cat /root/wrong.yaml" ];', "bootstrap secrets"),
    ("ip", "staging-1", 'services.k3s.nodeIP = lib.mkForce "10.0.2.160";', "staging-1 node IP"),
    ("role", "staging-4", 'services.k3s.role = lib.mkForce "server";', "staging-4 role"),
    ("bootstrap", "staging-1", 'services.k3s.clusterInit = lib.mkForce false;', "staging-1 role"),
    ("join", "staging-2", 'services.k3s.serverAddr = lib.mkForce "https://10.0.2.160:6443";', "staging-2 join"),
    ("token", "staging-2", 'services.k3s.tokenFile = lib.mkForce "/var/lib/wrong-token";', "staging-2 token"),
    ("edge", "staging-1", 'services.pbx.platform.sipEdge.nodes = lib.mkForce { cluster-4 = "10.0.0.78"; };', "staging-1 edge"),
    ("freeswitch-node", "staging-1", 'services.pbx.platform.sipEdge.freeswitchNodes = lib.mkForce { cluster-4 = "10.0.0.78"; };', "staging-1 edge"),
    ("public-ip", "staging-1", 'services.pbx.platform.sipEdge.publicAddress = lib.mkForce "130.245.136.47";', "staging-1 edge"),
    ("vip", "staging-1", 'services.pbx.platform.sipEdge.virtualAddress = lib.mkForce "10.0.0.100";', "staging-1 edge"),
    ("interface", "staging-1", 'services.pbx.platform.sipEdge.interface = lib.mkForce "ens3";', "staging-1 edge"),
    ("did", "staging-1", 'services.pbx.platform.sipEdge.didAddresses = lib.mkForce [ "130.245.136.142" ];', "staging-1 DID"),
    ("us-pstn", "staging-1", 'services.pbx.platform.sipEdge.pstnUsHost = lib.mkForce "us-vendor.cse356.compas.cs.stonybrook.edu:5060";', "staging-1 US PSTN"),
    ("intl-pstn", "staging-1", 'services.pbx.platform.sipEdge.pstnIntlHost = lib.mkForce "intl-vendor.cse356.compas.cs.stonybrook.edu:5060";', "staging-1 international PSTN"),
    ("stripe-api", "staging-1", 'services.pbx.platform.stripeApiUrl = lib.mkForce "https://stripe.cse356.compas.cs.stonybrook.edu";', "staging-1 Stripe API"),
    ("stripe-js", "staging-1", 'services.pbx.platform.stripeJsUrl = lib.mkForce "https://stripe.cse356.compas.cs.stonybrook.edu/v3/";', "staging-1 Stripe JS"),
    ("didww", "staging-1", 'services.pbx.platform.didwwUrl = lib.mkForce "https://didww.cse356.compas.cs.stonybrook.edu/v3";', "staging-1 DIDWW"),
    ("trunk", "staging-1", 'services.pbx.platform.didwwTrunkId = lib.mkForce "8f5a7bf5-4135-4b2d-9d0e-9622fc73985b";', "staging-1 DIDWW"),
    ("realm", "staging-1", 'services.pbx.platform.sipRealm = lib.mkForce "cattle-not-pets.cse356.compas.cs.stonybrook.edu";', "staging-1 identity"),
    ("origin", "staging-1", 'services.pbx.platform.publicOrigin = lib.mkForce "https://cattle-not-pets.cse356.compas.cs.stonybrook.edu";', "staging-1 identity"),
    ("wss", "staging-1", 'services.pbx.platform.sipWebSocketUrl = lib.mkForce "wss://cattle-not-pets.cse356.compas.cs.stonybrook.edu:8443";', "staging-1 identity"),
    ("tls-secret", "staging-1", 'services.pbx.platform.tlsSecretName = lib.mkForce "pbx-tls";', "staging-1 identity"),
    ("preload", "staging-1", 'services.pbx.platform.preloadImages = lib.mkForce false;', "staging-1 source images"),
    ("garage-disk", "staging-1", 'services.pbx.platform.garageDisk = lib.mkForce "/dev/vdb";', "staging-1 storage"),
    ("garage-nodes", "staging-1", 'services.pbx.platform.garageNodes = lib.mkForce [ "cluster-1" "cluster-2" "cluster-3" ];', "staging-1 storage"),
    ("postgres-instances", "staging-1", 'services.pbx.platform.postgresInstances = lib.mkForce 1;', "staging-1 storage"),
    ("rabbit-replicas", "staging-1", 'services.pbx.platform.rabbitmqReplicas = lib.mkForce 1;', "staging-1 storage"),
    ("postgres-storage", "staging-1", 'services.pbx.platform.postgresStorageClass = lib.mkForce "csi-cinder-sc-delete";', "staging-1 storage"),
    ("rabbit-storage", "staging-1", 'services.pbx.platform.rabbitmqStorageClass = lib.mkForce "csi-cinder-sc-delete";', "staging-1 storage"),
    ("cinder", "staging-1", 'services.pbx.platform.cinderCsiSecretsFile = lib.mkForce "/var/lib/pbx-platform/cinder-csi-secret.yaml";', "staging-1 storage"),
    ("monitor-storage", "staging-1", 'services.pbx.platform.monitoring.storageClass = lib.mkForce "csi-cinder-sc-delete";', "staging-1 storage"),
    ("monitor-disabled", "staging-1", 'services.pbx.platform.monitoring.enable = lib.mkForce false;', "staging-1 storage"),
    ("acme", "staging-1", 'services.k3s.manifests."mutation".content = { issuer = "letsencrypt"; };', "staging-1 TLS isolation"),
    ("prod-hostname", "staging-1", 'services.k3s.manifests."mutation".content = { host = "cattle-not-pets.cse356.compas.cs.stonybrook.edu"; };', "staging-1 TLS isolation"),
    ("host-freeswitch", "staging-1", 'services.freeswitch.enable = lib.mkForce true;', "staging-1 host FreeSWITCH"),
    ("render-api", "staging-1", 'services.k3s.manifests."30-pbx-config".content = lib.mkForce (lib.recursiveUpdate original.staging-1.config.services.k3s.manifests."30-pbx-config".content { data.STRIPE_API_URL = "https://stripe.cse356.compas.cs.stonybrook.edu"; });', "rendered endpoints"),
    ("render-image", "staging-1", 'services.k3s.manifests."40-pbx-services".content = lib.mkForce (map (resource: if resource.kind == "Deployment" && resource.metadata.name == "billing" then lib.recursiveUpdate resource { spec.template.spec.containers = map (container: container // { image = "ghcr.io/sadneo/cse356-pbx-billing:wrong"; }) resource.spec.template.spec.containers; } else resource) original.staging-1.config.services.k3s.manifests."40-pbx-services".content);', "rendered images"),
    ("render-tls", "staging-1", 'services.k3s.manifests."50-pbx-certificate".content = lib.mkForce (map (resource: if resource.metadata.name == "pbx-staging-tls" then lib.recursiveUpdate resource { spec.secretName = "pbx-tls"; } else resource) original.staging-1.config.services.k3s.manifests."50-pbx-certificate".content);', "rendered TLS"),
    ("render-storage", "staging-1", 'services.pbx.platform.helmCharts.monitoring.values = lib.mkForce (lib.recursiveUpdate original.staging-1.config.services.pbx.platform.helmCharts.monitoring.values { grafana.persistence.storageClassName = "csi-cinder-sc-delete"; });', "rendered storage"),
    ("runtime-source", "staging-1", 'services.k3s.manifests."02-pbx-pstn-secret".source = lib.mkForce "/var/lib/wrong-secret.yaml";', "runtime secret sources"),
]

def run(label, expression):
    path = logs / f"{label}.nix"
    path.write_text(expression)
    command = ["nix", "eval", "--raw", "--file", str(path)]
    result = subprocess.run(command, text=True, capture_output=True)
    (logs / f"{label}.log").write_text(
        json.dumps(command) + "\n" + result.stdout + result.stderr
    )
    return result

positive = f'''
let f = builtins.getFlake "git+file:///srv/pbx.git?rev={sha}&allRefs=1";
in f.checks.x86_64-linux.staging-isolation.drvPath
'''
assert run("positive-initial", positive).returncode == 0
result = run("membership", base.replace(
    'nodes = original // { NODE = mutation "NODE"; };',
    'nodes = builtins.removeAttrs original [ "staging-load" ];',
).replace("NODE", "node").replace("OVERRIDE", ""))
assert result.returncode != 0 and "error: staging-isolation: node membership" in result.stderr
assert run("membership-restored", positive).returncode == 0
print("PASS membership: intended assertion; restored positive", flush=True)
for label, node, override, assertion in cases:
    expression = base.replace("NODE", node).replace("OVERRIDE", override)
    result = run(label, expression)
    assert result.returncode != 0, (label, "mutation passed")
    assert f"error: staging-isolation: {assertion}" in result.stderr, (
        label, "wrong failure", result.stderr
    )
    assert run(label + "-restored", positive).returncode == 0, label
    print(f"PASS {label}: intended assertion; restored positive", flush=True)
print(f"PASS {len(cases) + 1} valid mutations at {sha}; logs {logs}", flush=True)
