{
  perSystem =
    {
      config,
      pkgs,
      lib,
      ...
    }:
    let
      catalog = lib.importJSON ../services/catalog.json;
      applications = lib.mapAttrs' (lib.const (
        service: lib.nameValuePair service.package (../. + "/${service.path}/package.nix")
      )) catalog;
    in
    {
      packages =
        lib.mapAttrs (_: file: pkgs.callPackage file { }) applications
        // lib.mapAttrs' (
          name: _:
          lib.nameValuePair "${name}-image" (
            pkgs.callPackage ./images/node.nix { application = config.packages.${name}; }
          )
        ) applications
        // {
          freeswitch-image = pkgs.callPackage ./images/freeswitch { };
          kamailio-image = pkgs.callPackage ./images/kamailio { };
          rtpengine = pkgs.callPackage ./packages/rtpengine/package.nix { };
          rtpengine-image = pkgs.callPackage ./images/rtpengine { };
          release-images = pkgs.linkFarm "pbx-release-images" (
            lib.mapAttrsToList (name: service: {
              inherit name;
              path = config.packages."${service.package}-image".stream;
            }) catalog
          );
        };
      checks.workspace = pkgs.callPackage ./packages/workspace-check.nix { };
    };
}
