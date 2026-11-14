{ pkgs, lib }:

let
  python = pkgs.python3.withPackages (ps: [ ps.numpy ]);
  # Encodes, decodes, and inspects test tones for every phone codec.
  audio = pkgs.writeShellScriptBin "codec-audio" ''
    export PATH=${lib.makeBinPath [ pkgs.ffmpeg-headless ]}:$PATH
    export LD_LIBRARY_PATH=${
      lib.makeLibraryPath [
        pkgs.bcg729
        pkgs.libopus
      ]
    }
    export PYTHONPATH=${./.}
    exec ${python}/bin/python3 ${./audio.py} "$@"
  '';
in
{
  inherit audio;
  check = pkgs.runCommand "codec-audio-check" { } ''
    ${audio}/bin/codec-audio selftest
    touch $out
  '';
}
