{
  perSystem = { pkgs, lib, ... }: {
    checks.freeswitch = pkgs.runCommand "freeswitch-module-check" { } ''
      test -x ${pkgs.freeswitch-custom}/bin/freeswitch
      test -f ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_xml_curl.so
      test -f ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_bcg729.so
      test ! -e ${pkgs.freeswitch-custom}/lib/freeswitch/mod/mod_g729.so

      ${lib.getExe pkgs.python3} - <<'PY'
      import ctypes
      import os

      ctypes.CDLL("${pkgs.freeswitch-custom.core}/lib/libfreeswitch.so", mode=os.RTLD_NOW | os.RTLD_GLOBAL)
      for name in ("mod_xml_curl", "mod_bcg729"):
          ctypes.CDLL("${pkgs.freeswitch-custom}/lib/freeswitch/mod/" + name + ".so", mode=os.RTLD_NOW)
      PY

      touch "$out"
    '';

    checks.freeswitch-vm = pkgs.callPackage ./tests/freeswitch.nix { };
    checks.platform-vm = pkgs.callPackage ./tests/platform.nix { };
  };
}
