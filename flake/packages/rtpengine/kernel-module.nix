# RTPEngine's nftables expression, which forwards media streams that need no transcoding inside the
# kernel. Build it with the host's kernel packages: `kernelPackages.callPackage`.
{
  lib,
  stdenv,
  kernel,
  kernelModuleMakeFlags,
  rtpengine,
}:

let
  kernelBuild = "${kernel.dev}/lib/modules/${kernel.modDirVersion}/build";
in
stdenv.mkDerivation {
  pname = "nft-rtpengine";
  inherit (rtpengine) version src;
  sourceRoot = "source/kernel-module";
  nativeBuildInputs = kernel.moduleBuildDependencies;
  postPatch = "patchShebangs gen-rtpengine-kmod-flags";
  makeFlags = kernelModuleMakeFlags ++ [
    "KSRC=${kernelBuild}"
    "RTPENGINE_VERSION=${rtpengine.version}"
    "INSTALL_MOD_PATH=${placeholder "out"}"
    "INSTALL_MOD_DIR=updates"
  ];
  # gen-rtpengine-kmod-flags compile-tests against the kernel tree and needs KSRC in its environment.
  preBuild = "export KSRC=${kernelBuild}";
  buildFlags = [ "modules" ];
  # The module's own install target runs depmod on the build host. Kbuild's signs the module and
  # writes the nft_rtpengine.ko.cer certificate that NixOS's module aggregation expects.
  installFlags = [
    "-C"
    kernelBuild
    "M=$(PWD)"
  ];
  installTargets = [ "modules_install" ];
  meta = {
    description = "In-kernel packet forwarding for RTPEngine";
    homepage = "https://github.com/sipwise/rtpengine";
    license = lib.licenses.gpl2Only;
    platforms = lib.platforms.linux;
  };
}
