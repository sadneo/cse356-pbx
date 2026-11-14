{ pkgs }:

let
  rtpengine = pkgs.callPackage ../../packages/rtpengine/package.nix { };
in
pkgs.runCommand "rtpengine-codecs-check" { } ''
  ${rtpengine}/bin/rtpengine --codecs > codecs || true
  cat codecs
  for codec in PCMU PCMA G723 G729 opus; do
    grep -Eq "^ *$codec: fully supported \(audio\)$" codecs
  done
  touch $out
''
