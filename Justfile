nix := "nix"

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
