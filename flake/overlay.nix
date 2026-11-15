{ withSystem, lib, ... }:

let
  catalog = lib.importJSON ../services/catalog.json;
in
{
  flake.overlays.default = (
    final: prev:
    {
      freeswitch-custom = final.callPackage ./packages/freeswitch-custom/package.nix { };
    }
    // withSystem prev.stdenv.hostPlatform.system (
      { config, ... }:
      lib.mapAttrs' (lib.const (
        svc: lib.nameValuePair "${svc.package}-image" config.packages."${svc.package}-image"
      )) catalog
    )
  );
}
