# NodeLocal DNSCache: a DNS cache on every node, so lookups don't cross the cluster network, where
# lost packets stall them. It answers on the cluster DNS address itself, so pods and host-network
# workloads use it without kubelet changes; if it stops, its iptables rules go with it and queries
# reach CoreDNS directly again.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  platform = config.services.pbx.platform;
  # The chart is published only as an OCI artifact, so package it from its source.
  source = pkgs.fetchFromGitHub {
    owner = "deliveryhero";
    repo = "helm-charts";
    rev = "c8a9880becd50ca176ac0d0962b234af6e87a7d4"; # node-local-dns 2.9.4
    sparseCheckout = [ "stable/node-local-dns" ];
    hash = "sha256-TlB5iW7IQdrLcUt1aFpoTXigNpIHcgt3mabpSrui2OY=";
  };
  chart =
    pkgs.runCommand "node-local-dns-2.9.4.tgz" { nativeBuildInputs = [ pkgs.kubernetes-helm ]; }
      ''
        helm package ${source}/stable/node-local-dns --destination .
        mv node-local-dns-2.9.4.tgz $out
      '';
in
{
  config.services.k3s = lib.mkMerge [
    (lib.mkIf platform.deploy {
      autoDeployCharts.node-local-dns = {
        package = chart;
        targetNamespace = "kube-system";
        values.config = {
          # k3s' default cluster DNS service address.
          dnsServer = "10.43.0.10";
          localDns = "169.254.20.10";
          # Listen only on those addresses, never on the node's own.
          bindIp = true;
          # Every zone goes to CoreDNS, which also serves k3s' node host names, so answers match
          # CoreDNS's and only gain a local cache.
          upstreamServers = "__PILLAR__CLUSTER__DNS__";
          upstreamForwardConfig.protocol = "force_tcp";
        };
      };
    })
    # Other servers also serve the chart; see the cloudnative-pg chart in default.nix.
    (lib.mkIf (config.services.k3s.role == "server" && !platform.deploy) {
      charts.node-local-dns = chart;
    })
  ];
}
