{ inputs, ... }:

let
  mkConfig =
    { role }:
    inputs.nixpkgs.lib.nixosSystem {
      modules = [
        ({ modulesPath, ... }: {
          imports = [ "${modulesPath}/virtualisation/openstack-config.nix" ];

          nixpkgs.hostPlatform.system = "x86_64-linux";
          system.stateVersion = "26.11";
          nixpkgs.overlays = [ inputs.self.overlays.default ];

          services.openssh = {
            enable = true;
            openFirewall = true;
            settings.PasswordAuthentication = false;
          };

          users.users.root.openssh.authorizedKeys.keys = [
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL15f9SCYfaJkL/lhPTB5ckvM149HV4UPH2tMpOit/bo aidan@waka"
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGvEj3dnG0JBsnkj88Q78cO/gitN5z8y+SXbJqe1/rao aidan@babel"
          ];
        })

        ./roles/${role}
      ];
    };
in
{
  flake.nixosConfigurations = {
    telephony = mkConfig { role = "telephony"; };
    platform = mkConfig { role = "platform"; };
  };
}
