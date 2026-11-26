nix := "nix"

[positional-arguments]
build *cmd:
    bash scripts/remote-build.sh "$@"

# One staging run under the staging lock on staging-build; PBX_SLOT_MAX overrides the 90m limit.
[positional-arguments]
slot job *cmd:
    BUILD_HOST=staging-build BUILD_SLOTS=3 bash scripts/remote-build.sh bash flake/staging/slot.sh "${PBX_SLOT_MAX:-90m}" "$@"

# Dummy Stripe, DIDWW and PSTN secrets for staging; refuses to overwrite existing files.
staging-secrets:
    BUILD_HOST=staging-build BUILD_SLOTS=3 bash scripts/remote-build.sh bash scripts/staging-secrets.sh

results-pull:
    mkdir -p ~/.local/state/pbx-staging/results
    rsync -a -e 'ssh -F ssh_config' staging-build:/srv/pbx-results/ ~/.local/state/pbx-staging/results/

build-image node="cluster-1":
    {{ nix }} build .#nixosConfigurations.{{ node }}.config.system.build.images.openstack

# Update the release file for review; deployment remains a separate command.
promote revision:
    bash scripts/promote.sh {{ quote(revision) }}

# Select nodes explicitly; activate one at a time to preserve etcd quorum.
deploy-services nodes:
    colmena apply --on '{{ nodes }}' --parallel 1

test-services nodes:
    colmena apply test --on '{{ nodes }}' --parallel 1

# Homer's UI at http://localhost:<port>, tunneled over SSH to cluster-1 (the public jump host).
homer port="8080":
    ssh -tt -o ExitOnForwardFailure=yes -L {{ port }}:127.0.0.1:{{ port }} cluster-1 k3s kubectl port-forward -n pbx svc/homer {{ port }}:8080
