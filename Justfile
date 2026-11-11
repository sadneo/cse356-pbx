nix := "nix"

build-image role:
    {{ nix }} build .#nixosConfigurations.{{ role }}.config.system.build.images.openstack

# Update the release file for review; deployment remains a separate command.
promote revision:
    bash scripts/promote.sh {{ quote(revision) }}

# Select nodes explicitly; activate one at a time to preserve etcd quorum.
deploy-services nodes:
    colmena apply --on '{{ nodes }}' --parallel 1

test-services nodes:
    colmena apply test --on '{{ nodes }}' --parallel 1

# Activate on a running VM without making it the boot default; a reboot reverts it.
test-image host role="platform": (_rebuild "test" host role)

# Activate on a running VM and make it the boot default.
switch-image host role="platform": (_rebuild "switch" host role)

# Builds locally and copies the closure; nixos-rebuild-ng comes from the flake's nixpkgs, so this
# works from non-NixOS machines too.
_rebuild action host role:
    {{ nix }} run .#nixosConfigurations.{{ role }}.pkgs.nixos-rebuild-ng -- {{ action }} \
        --flake .#{{ role }} --target-host {{ host }} --use-substitutes
