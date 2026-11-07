nix := "nix"

build-image role:
    {{ nix }} build .#nixosConfigurations.{{ role }}.config.system.build.images.openstack

ghcr-login:
    gh auth token | skopeo login --username sadneo --password-stdin ghcr.io

deploy-frontend vm repository: ghcr-login
    VM="{{ vm }}" IMAGE_REPOSITORY="{{ repository }}" {{ nix }} run path:.#deploy
