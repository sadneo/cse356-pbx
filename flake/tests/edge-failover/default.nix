{ pkgs, lib }:

let
  kamailio = pkgs.callPackage ../../images/kamailio { };
  media = pkgs.callPackage ../../images/rtpengine { };
  telephony = pkgs.callPackage ../../../services/telephony/package.nix { };
  virtualAddress = "192.168.1.100";
  # Phones reach the edge through this address, which the client maps to the virtual address
  # without connection tracking, as production's floating IP does.
  publicAddress = "192.168.1.200";
  edge = { nodes, ... }: {
    imports = [ ../../nixos/platform ];
    virtualisation = {
      cores = 2;
      memorySize = 1536;
      diskSize = 4096;
    };
    virtualisation.podman.enable = true;
    # The platform's edge settings without a cluster: the test runs the edge containers itself.
    services.k3s.enable = lib.mkForce false;
    services.pbx.platform = {
      tlsSecretName = "pbx-tls";
      sipEdge = {
        enable = true;
        nodes = lib.genAttrs [ "edge1" "edge2" ] (name: nodes.${name}.networking.primaryIPAddress);
        inherit virtualAddress publicAddress;
        interface = "eth1";
        freeswitchNode = "edge1";
      };
    };
    environment.systemPackages = [
      pkgs.netcat
      pkgs.openssl
    ];
  };
in
pkgs.testers.runNixOSTest (
  { config, ... }:
  let
    address = name: config.nodes.${name}.networking.primaryIPAddress;
    dbIP = address "db";
    pod =
      (lib.findFirst (
        resource: resource.kind == "DaemonSet"
      ) null config.nodes.edge1.services.k3s.manifests."45-pbx-sip-edge".content).spec.template.spec;
    # RTPEngine runs with the edge pod's own arguments; Kubernetes expands $(HOST_IP).
    rtpengineArgs = (lib.findFirst (container: container.name == "rtpengine") null pod.containers).args;
  in
  {
    name = "edge-failover";

    nodes.edge1 = edge;
    nodes.edge2 = edge;
    nodes.db = {
      virtualisation.memorySize = 1024;
      networking.firewall.allowedTCPPorts = [ 5432 ];
      services.postgresql = {
        enable = true;
        package = pkgs.postgresql_18;
        enableTCPIP = true;
        authentication = lib.mkForce ''
          local all all peer
          host all all 127.0.0.1/32 scram-sha-256
          host all all 192.168.1.0/24 scram-sha-256
        '';
        ensureDatabases = [ "pbx" ];
      };
    };
    nodes.client = {
      virtualisation.memorySize = 1024;
      environment.systemPackages = [
        pkgs.sipp
        pkgs.python3
        pkgs.nftables
      ];
      # Stateless mapping leaves no conntrack state for the firewall to match replies against.
      networking.firewall.enable = false;
    };

    testScript = ''
      import shlex
      import time
      from datetime import timedelta

      edges = {"edge1": edge1, "edge2": edge2}
      ips = {"edge1": "${address "edge1"}", "edge2": "${address "edge2"}"}

      start_all()
      db.wait_for_unit("postgresql.service")
      db.succeed(
          "sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -c \""
          "CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'vm-telephony-password'; "
          "CREATE ROLE pbx_kamailio LOGIN NOINHERIT PASSWORD 'vm-test-database-password'; "
          "CREATE SCHEMA telephony AUTHORIZATION pbx_telephony; "
          "CREATE SCHEMA kamailio AUTHORIZATION pbx_kamailio\""
      )
      for step in ["--migrate", "--configure-kamailio"]:
          db.succeed(
              "DATABASE_URL=postgres://pbx_telephony:vm-telephony-password@127.0.0.1/pbx "
              f"${lib.getExe telephony} {step}"
          )
      db.succeed("sudo -u postgres psql -d pbx -v ON_ERROR_STOP=1 -f ${../kamailio/database.sql}")

      client.succeed(
          "nft -f - <<'EOF'\n"
          "table ip floating {\n"
          "  chain output { type route hook output priority raw; ip daddr ${publicAddress} notrack ip daddr set ${virtualAddress}; }\n"
          "  chain prerouting { type filter hook prerouting priority raw; ip saddr ${virtualAddress} notrack ip saddr set ${publicAddress}; }\n"
          "}\n"
          "EOF"
      )

      database = (
          "-e KAM_DATABASE_URL=postgres://pbx_kamailio@${dbIP}:5432/pbx -e PGPASSWORD=vm-test-database-password "
      )
      for name, machine in edges.items():
          machine.wait_for_unit("keepalived.service")
          machine.succeed("${kamailio.stream} | podman load")
          machine.succeed("${media.stream} | podman load")
          machine.succeed("install -d -m 0700 -o 1000 -g 1000 /run/test-kamailio /run/test-spool /run/test-tls")
          machine.succeed(
              "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=pbx.test "
              "-keyout /run/test-tls/tls.key -out /run/test-tls/tls.crt && chmod 0644 /run/test-tls/tls.key"
          )
      edge1.succeed(f"podman run --rm --network host {database}${kamailio.imageRef} --migrate")

      def start(name):
          machine = edges[name]
          ip = ips[name]
          arguments = " ".join(shlex.quote(argument.replace("$(HOST_IP)", ip)) for argument in ${builtins.toJSON rtpengineArgs})
          machine.succeed(
              "podman run -d --replace --name rtpengine --network host --read-only --cap-drop ALL "
              f"--security-opt no-new-privileges ${media.imageRef} {arguments}"
          )
          # The other edge's DMQ listener; a lone first edge notifies itself.
          peer = ips["edge2" if name == "edge1" else "edge1"]
          machine.succeed(
              "podman run -d --replace --name kamailio --network host --read-only "
              "--cap-drop ALL --security-opt no-new-privileges "
              "-v /run/test-kamailio:/run/kamailio -v /run/test-spool:/var/spool/pbx "
              "-v /run/test-tls:/secrets/tls:ro " + database +
              "-e TELEPHONY_URL=http://127.0.0.1:3000 -e INTERNAL_TOKEN=vm-internal-token "
              "-e PSTN_US_HOST=192.0.2.2:5060 -e PSTN_INTL_HOST=192.0.2.3:5060 "
              "-e KAM_FREESWITCH_IP=${address "edge1"} -e KAM_TRUNK_TOKEN=vm-trunk-token "
              "-e SIP_REALM=pbx.test -e PUBLIC_ORIGIN=https://pbx.test "
              f"-e KAM_SIP_IP=${virtualAddress} -e KAM_PUBLIC_IP=${publicAddress} -e KAM_NODE_IP={ip} "
              f"-e KAM_DMQ_NOTIFY=sip:{peer}:5090 -e KAM_DID_IP=192.0.2.1 ${kamailio.imageRef}"
          )
          machine.wait_for_open_port(9900, addr="127.0.0.1")
          machine.wait_for_open_port(5065, addr=ip, timeout=timedelta(seconds=60))

      def holds(name):
          return edges[name].execute("ip -4 addr show dev eth1 | grep -q 'inet ${virtualAddress}/'")[0] == 0

      def holder():
          holders = [name for name in edges if holds(name)]
          assert len(holders) == 1, holders
          return holders[0]

      def fail_over(stop):
          """Stops the holder's services with `stop`, and returns the edge that takes the address."""
          old = holder()
          new = "edge2" if old == "edge1" else "edge1"
          edges[old].succeed(stop)
          started = time.monotonic()
          edges[new].wait_until_succeeds("ip -4 addr show dev eth1 | grep -q 'inet ${virtualAddress}/'", timeout=10)
          elapsed = time.monotonic() - started
          print(f"virtual address moved from {old} to {new} in {elapsed:.1f} s")
          assert elapsed <= 5, elapsed
          assert holder() == new
          return new

      register = "python3 ${../sip/register.py} ${publicAddress} ${../sip/register.xml} "

      try:
          start("edge1")
          # The first healthy edge takes the address; the second then finds it taken.
          edge1.wait_until_succeeds("ip -4 addr show dev eth1 | grep -q 'inet ${virtualAddress}/'", timeout=30)
          start("edge2")

          with subtest("a UDP phone registers again after its edge's Kamailio stops"):
              client.succeed(register + "phone_a vm-phone-password --local-port 6000")
              assert holder() == "edge1"
              fail_over("podman stop --time 0 kamailio")
              client.succeed(register + "phone_a vm-phone-password --local-port 6000")
              start("edge1")
      except Exception:
          for name, machine in edges.items():
              for container in ["kamailio", "rtpengine"]:
                  print(f"{name} {container}:", machine.execute(f"podman logs --tail 80 {container}")[1])
              print(f"{name} keepalived:", machine.execute("journalctl -u keepalived --no-pager -n 40")[1])
          raise
    '';
  }
)
