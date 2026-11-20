{ config, lib, ... }:
let
  platform = config.services.pbx.platform;
  server = config.services.k3s.role == "server";
in
{
  options.services.pbx.platform.helmCharts = lib.mkOption {
    type = lib.types.attrsOf (
      lib.types.submodule {
        options = {
          package = lib.mkOption {
            type = lib.types.package;
            description = "Packaged Helm chart (`.tgz`).";
          };
          targetNamespace = lib.mkOption {
            type = lib.types.nonEmptyStr;
            description = "Namespace the chart is installed into.";
          };
          createNamespace = lib.mkOption {
            type = lib.types.bool;
            default = false;
            description = "Whether to create the target namespace.";
          };
          values = lib.mkOption {
            type = lib.types.attrs;
            default = { };
            description = "Chart values.";
          };
        };
      }
    );
    default = { };
    description = ''
      Helm charts the deploy node installs through k3s. k3s' Helm jobs fetch charts through the API
      service, which can route to any server, so every server serves them.
    '';
  };

  config.services.k3s = lib.mkMerge [
    (lib.mkIf platform.deploy { autoDeployCharts = platform.helmCharts; })
    (lib.mkIf (server && !platform.deploy) {
      charts = lib.mapAttrs (lib.const (chart: chart.package)) platform.helmCharts;
    })
  ];
}
