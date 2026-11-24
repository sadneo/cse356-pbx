{ pkgs, firewall }:
let
  tcp = [
    80
    443
    5060
    5061
    8443
  ];
  udp = [
    443
    5060
    20000
    25000
    29999
  ];
  echoServer = pkgs.writeText "echo.py" ''
    import selectors
    import socket
    selector = selectors.DefaultSelector()
    for kind, ports in [(socket.SOCK_STREAM, ${builtins.toJSON tcp}), (socket.SOCK_DGRAM, ${builtins.toJSON udp})]:
        for port in ports:
            sock = socket.socket(socket.AF_INET, kind)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("0.0.0.0", port))
            if kind == socket.SOCK_STREAM:
                sock.listen()
            selector.register(sock, selectors.EVENT_READ)
    while True:
        for key, _ in selector.select():
            sock = key.fileobj
            if sock.type == socket.SOCK_STREAM:
                conn, _ = sock.accept()
                conn.sendall(b"ok")
                conn.close()
            else:
                data, peer = sock.recvfrom(32)
                sock.sendto(data, peer)
  '';
  probe = pkgs.writeText "probe.py" ''
    import socket
    import sys
    proto, port, allowed, address = sys.argv[1:]
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM if proto == "tcp" else socket.SOCK_DGRAM)
    sock.settimeout(1)
    try:
        sock.connect((address, int(port)))
        if proto == "udp":
            sock.send(b"ok")
        success = sock.recv(32) == b"ok"
    except (TimeoutError, ConnectionError, OSError):
        success = False
    assert success == (allowed == "yes"), (proto, port, allowed, address, success)
  '';
in
pkgs.testers.runNixOSTest {
  name = "pbx-staging-firewall";
  nodes.machine = {
    networking.firewall = {
      inherit (firewall) extraCommands extraStopCommands;
      allowedTCPPorts = tcp;
      allowedUDPPorts = udp;
      checkReversePath = false;
    };
    boot.kernel.sysctl."net.ipv4.ip_forward" = 1;
    environment.systemPackages = [
      pkgs.python3
      pkgs.iproute2
      pkgs.iptables
    ];
    systemd.services.echo = {
      wantedBy = [ "multi-user.target" ];
      serviceConfig.ExecStart = "${pkgs.python3}/bin/python ${echoServer}";
    };
  };
  testScript = ''
    start_all()
    machine.wait_for_unit("echo.service")
    machine.wait_for_unit("firewall.service")
    for ns, address in [("internal", "10.0.9.2"), ("pod", "10.42.1.2"), ("external", "192.0.2.2"), ("backend", "198.51.100.2")]:
        gateway = address.rsplit(".", 1)[0] + ".1"
        machine.succeed(f"ip netns add {ns}")
        machine.succeed(f"ip link add v-{ns} type veth peer name peer netns {ns}")
        machine.succeed(f"ip addr add {gateway}/24 dev v-{ns}")
        machine.succeed(f"ip link set v-{ns} up")
        machine.succeed(f"ip netns exec {ns} ip addr add {address}/24 dev peer")
        machine.succeed(f"ip netns exec {ns} ip link set peer up")
        machine.succeed(f"ip netns exec {ns} ip route add default via {gateway}")
    machine.succeed("ip netns exec backend python ${echoServer} > /dev/null 2>&1 &")
    machine.wait_until_succeeds("ip netns exec backend ss -lnt | grep ':8443 '")
    # Model Kubernetes DNAT to a pod, including a translated web container port.
    machine.succeed("ip netns exec backend python -m http.server 3000 > /dev/null 2>&1 &")
    machine.wait_until_succeeds("ip netns exec backend ss -lnt | grep ':3000 '")
    machine.succeed("iptables -t nat -A PREROUTING -d 203.0.113.1 -p tcp --dport 443 -j DNAT --to-destination 198.51.100.2:3000")
    # Model a ClusterIP Service translated by kube-proxy after mangle PREROUTING.
    machine.succeed("iptables -t nat -A PREROUTING -d 10.43.0.10 -p tcp --dport 443 -j DNAT --to-destination 198.51.100.2:443")
    machine.succeed("iptables -A FORWARD -j ACCEPT")
    for action in ["initial", "reload", "restart"]:
        if action != "initial":
            machine.succeed(f"systemctl {action} firewall")
        with subtest(f"allowed control and refused external traffic after {action}"):
            for proto, ports in [("tcp", ${builtins.toJSON tcp}), ("udp", ${builtins.toJSON udp})]:
                for port in ports:
                    machine.succeed(f"ip netns exec internal python ${probe} {proto} {port} yes 10.0.9.1")
                    machine.succeed(f"ip netns exec external python ${probe} {proto} {port} no 192.0.2.1")
                    machine.succeed(f"ip netns exec pod python ${probe} {proto} {port} yes 10.42.1.1")
                    machine.succeed(f"python ${probe} {proto} {port} yes 127.0.0.1")
            machine.succeed("ip netns exec pod python ${probe} tcp 443 yes 10.43.0.10")
            machine.succeed("ip netns exec internal curl --max-time 3 -fsS http://203.0.113.1:443")
            machine.fail("ip netns exec external curl --max-time 2 -fsS http://203.0.113.1:443")
  '';
}
