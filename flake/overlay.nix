{ inputs, ... }:

{
  flake.overlays.default = (
    final: _prev: {
      freeswitch-custom = final.callPackage ./packages/freeswitch-custom/package.nix {
        inherit (inputs) nixpkgs;
      };
    }
  );

}
