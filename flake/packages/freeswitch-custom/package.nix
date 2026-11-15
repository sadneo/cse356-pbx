{
  callPackage,
  freeswitch,
  nixpkgs,
}:

let
  withModules = callPackage ../../lib/freeswitch-with-modules.nix {
    inherit freeswitch;
    availableModules = callPackage "${nixpkgs}/pkgs/by-name/fr/freeswitch/modules.nix" { };
  };
in
# RTPEngine converts every leg FreeSWITCH sees to G.711, so FreeSWITCH needs no extra codecs.
withModules {
  modules = m: [
    m.xml_int.curl
    m.event_handlers.json_cdr
  ];
}
