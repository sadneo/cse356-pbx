{ pkgs }:

let
  image = pkgs.callPackage ../images/kamailio { };
  python = pkgs.python3.withPackages (ps: [ ps.websockets ]);
in
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    serverIP = config.nodes.server.networking.primaryIPAddress;
  in
  {
    name = "kamailio-listeners";
    nodes.server = {
      virtualisation = {
        cores = 2;
        memorySize = 1024;
        diskSize = 4096;
      };
      virtualisation.podman.enable = true;
      networking.firewall = {
        allowedUDPPorts = [ 5060 ];
        allowedTCPPorts = [
          5060
          5061
          8443
        ];
      };
      environment.systemPackages = [ pkgs.openssl ];
    };
    nodes.client.environment.systemPackages = [
      pkgs.openssl
      pkgs.sipp
      python
    ];

    testScript = ''
      start_all()
      server.wait_for_unit("multi-user.target")
      client.wait_for_unit("multi-user.target")
      server.succeed("podman load < ${image}")
      server.succeed("mkdir -p /run/test-tls")
      server.succeed(
          "openssl req -x509 -newkey rsa:2048 -nodes -days 1 "
          "-subj /CN=pbx.test -addext subjectAltName=DNS:pbx.test "
          "-keyout /run/test-tls/tls.key -out /run/test-tls/tls.crt"
      )
      # Disposable test key, readable by the unprivileged container.
      server.succeed("chmod 0644 /run/test-tls/tls.key")
      server.succeed("install -d -m 0700 -o 1000 -g 1000 /run/test-kamailio")
      client.succeed("cat > /run/test-ca.crt <<'CERT'\n" + server.succeed("cat /run/test-tls/tls.crt") + "CERT")
      client.succeed(
          "openssl req -x509 -newkey rsa:2048 -nodes -days 1 "
          "-subj /CN=sipp.test -keyout /run/client.key -out /run/client.crt"
      )

      with subtest("missing runtime configuration fails closed"):
          output = server.fail("podman run --rm --network none ${image.imageRef} 2>&1")
          assert "SIP_REALM" in output, output

      try:
          with subtest("unprivileged read-only edge starts on its fixed address"):
              server.succeed(
                  "podman run -d --name kamailio --network host --read-only "
                  "--cap-drop ALL --security-opt no-new-privileges "
                  "-v /run/test-kamailio:/run/kamailio "
                  "-v /run/test-tls:/secrets/tls:ro "
                  "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test "
                  "-e KAM_SIP_IP=${serverIP} -e KAM_PUBLIC_IP=${serverIP} ${image.imageRef}"
              )
              for port in [5060, 5061, 8443]:
                  server.wait_for_open_port(port, addr="${serverIP}", timeout=60)

          with subtest("remote SIPp clients reach UDP, TCP, and TLS listeners"):
              for transport, port in [("u1", 5060), ("t1", 5060), ("l1", 5061)]:
                  tls = " -tls_cert /run/client.crt -tls_key /run/client.key" if transport == "l1" else ""
                  client.succeed(
                      f"sipp ${serverIP}:{port} -sf ${./sip-listeners.xml} "
                      f"-t {transport} -m 1 -l 1 -timeout 10s -nostdin{tls}"
                  )

          with subtest("browser WSS verifies TLS and enforces origins and closed admission"):
              client.succeed("python3 ${./sip-websocket.py} ${serverIP} /run/test-ca.crt")

          with subtest("edge stops cleanly"):
              server.succeed("podman stop --time 30 kamailio")
              assert server.succeed("podman inspect --format '{{.State.ExitCode}}' kamailio").strip() == "0"
      except Exception:
          print(server.execute("podman logs kamailio"))
          print(server.execute("ss -lntup"))
          raise
    '';
  }
)
