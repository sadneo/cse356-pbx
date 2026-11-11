{
  perSystem =
    {
      config,
      pkgs,
      lib,
      ...
    }:
    let
      applications = {
        identity = ../services/identity/package.nix;
        configuration = ../services/pbx/package.nix;
        telephony = ../services/telephony/package.nix;
        calls-media = ../services/calls-media/package.nix;
        billing = ../services/billing/package.nix;
        provisioning = ../services/provisioning/package.nix;
        web = ../apps/web/package.nix;
      };
    in
    {
      packages =
        lib.mapAttrs (_: file: pkgs.callPackage file { }) applications
        // lib.mapAttrs' (
          name: _:
          lib.nameValuePair "${name}-image" (
            pkgs.callPackage ./packages/node-image.nix { application = config.packages.${name}; }
          )
        ) applications;
      checks.workspace = pkgs.callPackage ./packages/workspace-check.nix { };
    };
}
