nix := "nix"

build-image role:
    {{ nix }} build .#nixosConfigurations.{{ role }}.config.system.build.images.openstack

ghcr-login:
    gh auth token | skopeo login --username sadneo --password-stdin ghcr.io

deploy-frontend vm repository: ghcr-login
    VM="{{ vm }}" IMAGE_REPOSITORY="{{ repository }}" {{ nix }} run path:.#deploy

# Activate on a running VM without making it the boot default; a reboot reverts it.
test-image host: (_rebuild "test" host)

# Activate on a running VM and make it the boot default.
switch-image host: (_rebuild "switch" host)

# ponytail: hardcoded to telephony, the only nixosConfiguration; add a role arg when there's a second.
# Builds locally and copies the closure; nixos-rebuild-ng comes from the flake's nixpkgs, so this
# works from non-NixOS machines too.
_rebuild action host:
    {{ nix }} run .#nixosConfigurations.telephony.pkgs.nixos-rebuild-ng -- {{ action }} \
        --flake .#telephony --target-host {{ host }} --use-substitutes
