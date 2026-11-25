{ config, lib, ... }:
let
  server = config.services.k3s.role == "server";
in
{
  boot.kernel.sysctl."net.ipv4.ip_forward" = 1;
  # Flannel and the CNI create these interfaces. Left to dhcpcd, flannel.1 can gain a link-local
  # address before its pod-network one, and the node then sends pod traffic from 169.254.0.0/16.
  networking.dhcpcd.denyInterfaces = [
    "flannel*"
    "cni*"
    "veth*"
  ];

  networking.firewall = {
    # Restrict these ports to cluster peers in the upstream security group.
    allowedTCPPorts = [
      10250
    ]
    ++ lib.optionals server [
      2379
      2380
      6443
    ];
    allowedUDPPorts = [ 8472 ];
    trustedInterfaces = [
      "cni0"
      "flannel.1"
    ];
    checkReversePath = "loose";
  };

  # Let k3s skip unchanged image archives on subsequent starts.
  systemd.tmpfiles.rules = [ "f /var/lib/rancher/k3s/agent/images/.cache.json 0600 root root -" ];

  services.k3s = {
    enable = true;
    # Avoid cancelling cold image unpacking on the slow course volumes.
    extraKubeletConfig.runtimeRequestTimeout = "10m";
    extraFlags = lib.optionals server (
      [ "--secrets-encryption" ]
      # Image imports on the course volumes can stall API writes beyond the default lease window.
      ++
        lib.concatMap
          (component: [
            "--${component}-arg=leader-elect-lease-duration=60s"
            "--${component}-arg=leader-elect-renew-deadline=40s"
            "--${component}-arg=leader-elect-retry-period=5s"
          ])
          [
            "kube-controller-manager"
            "kube-scheduler"
            "kube-cloud-controller-manager"
          ]
    );
  };
}
