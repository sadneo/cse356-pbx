{
  lib,
  callPackage,
  symlinkJoin,

  freeswitch,
  nixpkgs,
}:

let
  withModules = callPackage ../../lib/freeswitch-with-modules.nix {
    inherit freeswitch;
    availableModules = callPackage "${nixpkgs}/pkgs/by-name/fr/freeswitch/modules.nix" { };
  };

  core = withModules {
    modules = m: [
      m.xml_int.curl
      m.event_handlers.json_cdr
    ];
    excludeModules = [ "codecs/mod_g729" ];
  };

  codec = callPackage ../mod-bcg729/package.nix { freeswitch = core; };
in
symlinkJoin {
  name = "freeswitch-custom-${core.version}";
  paths = [
    core
    codec
  ];

  passthru = { inherit core codec; };

  meta = core.meta // {
    license = lib.unique (
      lib.flatten [
        core.meta.license
        codec.meta.license
      ]
    );
  };
}
