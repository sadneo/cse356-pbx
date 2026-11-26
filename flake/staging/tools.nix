# The staging guard, smoke test and load harness. Both staging-load and staging-build import this
# module, so the store paths the smoke test hands to staging-load exist there.
{ pkgs, stagingTools, ... }:

let
  python = pkgs.python3;
  # The Python module `guard` and the `pbx-staging-guard` command, with the baked staging table.
  guard = python.pkgs.toPythonModule (
    pkgs.runCommand "pbx-staging-guard"
      {
        nativeBuildInputs = [ pkgs.makeWrapper ];
        hosts = builtins.toJSON stagingTools.hosts;
        passAsFile = [ "hosts" ];
      }
      ''
        site=$out/${python.sitePackages}
        install -Dm444 ${./guard.py} $site/guard.py
        install -Dm444 $hostsPath $site/staging-hosts.json
        makeWrapper ${python.interpreter} $out/bin/pbx-staging-guard --add-flags "-I $site/guard.py"
      ''
  );
  # The shared test scenarios, addressed to the staging realm.
  scenarios = pkgs.runCommand "pbx-staging-scenarios" { } ''
    mkdir $out
    sed 's/pbx\.test/${stagingTools.realm}/g' ${../tests/sip/register.xml} > $out/register.xml
    sed 's/pbx\.test/${stagingTools.realm}/g' ${../tests/kamailio/calls/caller.xml} > $out/caller.xml
    sed 's/pbx\.test/${stagingTools.realm}/g' ${../tests/kamailio/calls/callee.xml} > $out/callee.xml
  '';
  smoke =
    pkgs.writers.writePython3Bin "pbx-staging-smoke"
      {
        libraries = [ guard ];
        flakeIgnore = [ "E501" ];
      }
      (
        builtins.replaceStrings
          [ "@scenarios@" "@didCaller@" "@register@" "@openssl@" "@target@" ]
          [
            "${scenarios}"
            "${../tests/features/did-caller.xml}"
            "${../tests/sip/register.py}"
            (pkgs.lib.getExe pkgs.openssl)
            stagingTools.target
          ]
          (builtins.readFile ./smoke.py)
      );
  loadScenarios = pkgs.runCommand "pbx-load-scenarios" { } ''
    mkdir $out
    for scenario in ${./load/scenarios}/*.xml; do
      sed 's/pbx\.test/${stagingTools.realm}/g' $scenario > $out/$(basename $scenario)
    done
  '';
  # Runs on staging-load; slot scripts call it through pbx-run-on.
  load =
    pkgs.writers.writePython3Bin "pbx-load"
      {
        libraries = [ guard ];
        flakeIgnore = [ "E501" ];
      }
      (
        builtins.replaceStrings
          [ "@scenarios@" "@phone@" "@sipp@" "@realm@" "@target@" ]
          [
            "${loadScenarios}"
            "${./load/phone.py}"
            (pkgs.lib.getExe pkgs.sipp)
            stagingTools.realm
            stagingTools.target
          ]
          (builtins.readFile ./load/pbx_load.py)
      );
  # Runs on staging-build inside a slot.
  report = pkgs.writers.writePython3Bin "pbx-report" {
    libraries = [ guard ];
    flakeIgnore = [ "E501" ];
  } (builtins.readFile ./load/pbx_report.py);
in
{
  environment.systemPackages = [
    guard
    smoke
    load
    report
    (python.withPackages (ps: [
      ps.websockets
      guard
    ]))
  ];
}
