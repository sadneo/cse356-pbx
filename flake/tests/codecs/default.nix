{ pkgs, lib }:

let
  # Encodes, decodes, and inspects test tones for every phone codec.
  python = pkgs.python3.withPackages (ps: [ ps.numpy ]);
  environment = ''
    export PATH=${lib.makeBinPath [ pkgs.ffmpeg-headless ]}:$PATH
    export LD_LIBRARY_PATH=${
      lib.makeLibraryPath [
        pkgs.bcg729
        pkgs.libopus
      ]
    }
    export PYTHONPATH=${./.}
  '';
  audio = pkgs.symlinkJoin {
    name = "codec-audio";
    paths = [
      (pkgs.writeShellScriptBin "codec-audio" ''
        ${environment}
        exec ${python}/bin/python3 ${./audio.py} "$@"
      '')
      # Runs test scripts that import audio.py.
      (pkgs.writeShellScriptBin "codec-python" ''
        ${environment}
        exec ${python}/bin/python3 "$@"
      '')
    ];
  };
in
{
  inherit audio;
  check = pkgs.runCommand "codec-audio-check" { } ''
    ${audio}/bin/codec-audio selftest
    touch $out
  '';
}
