{
  config,
  lib,
  pkgs,
  ...
}:
let
  platform = config.services.pbx.platform;
  secretsFile = platform.cinderCsiSecretsFile;
  chart = pkgs.fetchurl {
    url = "https://github.com/kubernetes/cloud-provider-openstack/releases/download/openstack-cinder-csi-2.37.1/openstack-cinder-csi-2.37.1.tgz";
    hash = "sha256-ShdvtbUCTYz2CSJez1olYkr7AmwBq5wFhG+OmYc23Lo=";
  };
in
{
  options.services.pbx.platform.cinderCsiSecretsFile = lib.mkOption {
    type = lib.types.nullOr lib.types.str;
    default = null;
    description = "Runtime manifest for the cinder-csi-cloud-config Secret in kube-system, supplied outside the Nix store; null leaves the Cinder CSI driver uninstalled.";
  };

  config = lib.mkIf (secretsFile != null) {
    services.k3s.manifests."03-cinder-csi-secret" = lib.mkIf platform.deploy { source = secretsFile; };
    # Provides the csi-cinder-sc-delete and csi-cinder-sc-retain storage classes.
    services.pbx.platform.helmCharts.openstack-cinder-csi = {
      package = chart;
      targetNamespace = "kube-system";
      values = {
        secret = {
          enabled = true;
          hostMount = false;
          name = "cinder-csi-cloud-config";
        };
        # StorageClass parameters are immutable; delete both classes before changing these.
        # The course cloud's Cinder only has the "nova" zone, so the node's compute zone can't be used.
        storageClass = lib.genAttrs [ "delete" "retain" ] (
          lib.const {
            parameters = {
              type = "ssd_volume";
              availability = "nova";
            };
          }
        );
      };
    };
  };
}
