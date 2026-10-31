nix := "nix"

build-image role:
    {{ nix }} build .#nixosConfigurations.{{ role }}.config.system.build.images.openstack