{
  lib,
  freeswitch,
  availableModules,
}:

{
  modules ? (_: [ ]),
  excludeModules ? [ ],
}:
let
  selected = modules availableModules;
in
freeswitch.overrideAttrs (prev: {
  buildInputs = prev.buildInputs ++ lib.unique (lib.concatMap (module: module.inputs) selected);

  postPatch = prev.postPatch + ''
    # ldns otherwise redefines _Bool before glibc's assert.h is re-included.
    substituteInPlace src/mod/applications/mod_enum/mod_enum.c \
      --replace-fail '#include <ldns/ldns.h>' $'#include <stdbool.h>\n#include <ldns/ldns.h>'
  '';

  preConfigure = prev.preConfigure + ''
    # The nixpkgs-generated modules.conf has no trailing newline.
    printf '\n' >> modules.conf
    for path in ${lib.escapeShellArgs excludeModules}; do
      grep -vxF -- "$path" modules.conf > modules.conf.tmp || [ "$?" -eq 1 ]
      mv modules.conf.tmp modules.conf
    done
    for path in ${lib.escapeShellArgs (map (module: module.path) selected)}; do
      grep -qxF -- "$path" modules.conf || printf '%s\n' "$path" >> modules.conf
    done
  '';
})
