{
  withSystem,
  inputs,
  lib,
  ...
}:

let
  catalog = lib.importJSON ../services/catalog.json;
in
{
  flake.overlays.default = (
    final: prev:
    {
      freeswitch-custom = final.callPackage ./packages/freeswitch-custom/package.nix {
        inherit (inputs) nixpkgs;
      };
    }
    // withSystem prev.stdenv.hostPlatform.system (
      { config, ... }:
      lib.mapAttrs' (lib.const (
        service:
        prev.lib.nameValuePair "${service.package}-image" config.packages."${service.package}-image"
      )) catalog
    )
  );
}
