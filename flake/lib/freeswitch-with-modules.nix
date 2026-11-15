{
  lib,
  freeswitch,
  availableModules,
}:

{
  modules ? (_: [ ]),
}:
let
  selected = modules availableModules;
in
freeswitch.overrideAttrs (prev: {
  buildInputs = prev.buildInputs ++ lib.unique (lib.concatMap (m: m.inputs) selected);

  postPatch = prev.postPatch + ''
    # ldns otherwise redefines _Bool before glibc's assert.h is re-included.
    substituteInPlace src/mod/applications/mod_enum/mod_enum.c \
      --replace-fail '#include <ldns/ldns.h>' $'#include <stdbool.h>\n#include <ldns/ldns.h>'
  '';

  preConfigure = prev.preConfigure + ''
    # The nixpkgs-generated modules.conf has no trailing newline.
    printf '\n' >> modules.conf
    for path in ${lib.escapeShellArgs (map (module: module.path) selected)}; do
      grep -qxF -- "$path" modules.conf || printf '%s\n' "$path" >> modules.conf
    done
  '';
})
