nix := "nix"

build-image role:
    {{ nix }} build .#nixosConfigurations.{{ role }}.config.system.build.images.openstack

deploy-frontend vm repository:
    VM="{{ vm }}" IMAGE_REPOSITORY="{{ repository }}" {{ nix }} run path:.#deploy
