{ pkgs, ... }:

{
  config.services.pbx.platform.helmCharts.node-local-dns = {
    package = (pkgs.callPackages ../../packages/charts { }).node-local-dns;
    targetNamespace = "kube-system";
    values.config = {
      # k3s' default cluster DNS service address.
      dnsServer = "10.43.0.10";
      localDns = "169.254.20.10";
      # Listen only on those addresses, never on the node's own.
      bindIp = true;
      upstreamServers = "__PILLAR__CLUSTER__DNS__";
      upstreamForwardConfig.protocol = "force_tcp";
      # Keep answering from expired entries when the upstream resolver is
      # down. "immediate" answers from the stale entry at once and refreshes in the background.
      serveStale = {
        enabled = true;
        duration = "24h";
        mode = "immediate";
      };
    };
  };
}
