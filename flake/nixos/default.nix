{ inputs, ... }:

let
  mkConfig =
    { role }:
    inputs.nixpkgs.lib.nixosSystem {
      modules = [
        ({ modulesPath, ... }: {
          imports = [ "${modulesPath}/virtualisation/openstack-config.nix" ];

          nixpkgs.hostPlatform.system = "x86_64-linux";
        })

        ./roles/${role}
      ];
    };
in
{
  flake.nixosConfigurations = {
    telephony = mkConfig { role = "telephony"; };
  };

}
