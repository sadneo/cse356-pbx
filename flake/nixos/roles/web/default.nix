{
  imports = [ ./storage.nix ];

  networking.firewall = {
    allowedTCPPorts = [ 80 ];
    # Allow pod-to-host traffic, including access to the Kubernetes API.
    trustedInterfaces = [
      "cni0"
      "flannel.1"
    ];
    checkReversePath = "loose";
  };
  boot.kernel.sysctl."net.ipv4.ip_forward" = 1;

  services.k3s = {
    enable = true;
    role = "server";
  };
}
