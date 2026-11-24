nix := "nix"

[positional-arguments]
build *cmd:
    bash scripts/remote-build.sh "$@"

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
