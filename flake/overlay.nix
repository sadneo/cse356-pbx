{ withSystem, inputs, ... }:

{
  flake.overlays.default = (
    final: prev:
    {
      freeswitch-custom = final.callPackage ./packages/freeswitch-custom/package.nix {
        inherit (inputs) nixpkgs;
      };
    }
    // withSystem prev.stdenv.hostPlatform.system (
      { config, ... }: {
        inherit (config.packages)
          identity-image
          configuration-image
          telephony-image
          calls-media-image
          billing-image
          provisioning-image
          web-image
          ;
      }
    )
  );
}
