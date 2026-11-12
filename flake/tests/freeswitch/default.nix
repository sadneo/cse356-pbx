{ pkgs }:

let
  image = pkgs.callPackage ../../images/freeswitch { };
in
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
  in
  {
    name = "freeswitch-container";

    nodes.server = {
      virtualisation = {
        cores = 2;
        memorySize = 2048;
        diskSize = 8192;
      };
      virtualisation.podman.enable = true;
      networking.firewall.allowedUDPPorts = [ 5060 ];
      systemd.tmpfiles.rules = [
        "d /var/lib/freeswitch-test/run 0700 1000 1000 -"
        "d /var/lib/freeswitch-test/state 0700 1000 1000 -"
        "d /var/lib/freeswitch-test/log 0700 1000 1000 -"
      ];
      # Public, disposable fixture; exercises XML escaping through the preprocessor.
      environment.etc."freeswitch-test-password".text = ''
        vm-test<&"password
      '';
    };

    testScript = ''
      from datetime import timedelta
      import shlex

      start_all()
      server.wait_for_unit("multi-user.target")
      server.succeed("podman load < ${image}")
      startup_timeout = timedelta(seconds=60)
      cli = "podman exec freeswitch fs_cli -p " + shlex.quote('vm-test<&"password')

      with subtest("Missing secrets fail closed"):
          output = server.fail(
              "podman run --rm --network none "
              "-e SIP_REALM=sip.example.test -e FS_SIP_IP=${serverIP} "
              "-e FS_XML_CURL_URL=http://127.0.0.1:8080/fs/xml ${image.imageRef} 2>&1"
          )
          assert "FS_EVENT_SOCKET_PASSWORD" in output, output

      with subtest("FreeSWITCH starts unprivileged with a read-only image"):
          try:
              server.succeed(
                  "podman run -d --name freeswitch --network host --read-only "
                  "--cap-drop ALL --security-opt no-new-privileges "
                  "--tmpfs /tmp:mode=1777 "
                  "-v /var/lib/freeswitch-test/run:/run/freeswitch "
                  "-v /var/lib/freeswitch-test/state:/var/lib/freeswitch "
                  "-v /var/lib/freeswitch-test/log:/var/log/freeswitch "
                  "-v /etc/freeswitch-test-password:/secrets/esl-password:ro "
                  "-e FS_EVENT_SOCKET_PASSWORD_FILE=/secrets/esl-password "
                  "-e SIP_REALM=sip.example.test -e FS_SIP_IP=${serverIP} "
                  "-e FS_XML_CURL_URL=http://127.0.0.1:8080/fs/xml "
                  "${image.imageRef}"
              )
              server.wait_for_open_port(8021, timeout=startup_timeout)
              server.wait_for_open_port(5060, addr="${serverIP}", timeout=startup_timeout)
              server.wait_until_succeeds(cli + " -x 'module_exists mod_bcg729' | grep -qx true", timeout=startup_timeout)
              server.succeed(cli + " -x 'module_exists mod_xml_curl' | grep -qx true")
              server.succeed(cli + " -x 'global_getvar domain' | grep -qx sip.example.test")
              server.succeed(cli + " -x 'global_getvar fs_sip_ip' | grep -qx ${serverIP}")
              assert server.succeed("podman inspect --format '{{.Config.User}}' freeswitch").strip() == "1000:1000"
              assert server.succeed("podman inspect --format '{{.HostConfig.ReadonlyRootfs}}' freeswitch").strip() == "true"
          except Exception:
              print(server.succeed("ss -lntup"))
              print(server.execute("podman logs freeswitch"))
              raise

      with subtest("Container stops cleanly"):
          server.succeed("podman stop --time 30 freeswitch")
          assert server.succeed("podman inspect --format '{{.State.ExitCode}}' freeswitch").strip() == "0"
    '';
  }
)
