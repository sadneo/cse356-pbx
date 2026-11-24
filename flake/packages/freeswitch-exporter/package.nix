{
  lib,
  buildGoModule,
  fetchFromGitHub,
  strace,
}:

buildGoModule (finalAttrs: {
  pname = "freeswitch-exporter";
  version = "1.1.0-rc1";

  src = fetchFromGitHub {
    owner = "florentchauveau";
    repo = "freeswitch_exporter";
    tag = "v${finalAttrs.version}";
    # shortcut: unverified source hash, replace using the approved remote builder.
    hash = lib.fakeHash;
  };

  # shortcut: unverified vendor hash, replace using the approved remote builder.
  vendorHash = lib.fakeHash;

  subPackages = [ "." ];
  env.CGO_ENABLED = 0;
  ldflags = [
    "-s"
    "-w"
    "-X github.com/prometheus/common/version.Version=${finalAttrs.version}"
  ];

  doInstallCheck = true;
  nativeInstallCheckInputs = [ strace ];
  installCheckPhase = ''
    runHook preInstallCheck

    timeout 10 strace -f -qq -e trace=network -e signal=none -o help.network \
      "$out/bin/freeswitch_exporter" --help > help.txt 2>&1
    test ! -s help.network
    grep -F -- '--web.listen-address' help.txt
    grep -F -- '--freeswitch.scrape-uri' help.txt
    timeout 10 "$out/bin/freeswitch_exporter" --version > version.txt 2>&1
    grep -F -- '${finalAttrs.version}' version.txt

    runHook postInstallCheck
  '';

  meta = {
    description = "Prometheus exporter for FreeSWITCH";
    homepage = "https://github.com/florentchauveau/freeswitch_exporter";
    license = lib.licenses.mit;
    mainProgram = "freeswitch_exporter";
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
  };
})
