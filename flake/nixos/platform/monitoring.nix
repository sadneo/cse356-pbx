# VictoriaMetrics and Grafana from the victoria-metrics-k8s-stack chart. It installs into the pbx
# namespace so Grafana's Ingress can use the site's TLS Secret and the internal-ingress
# NetworkPolicy already lets the scraper reach every pod.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  platform = config.services.pbx.platform;
  node = platform.monitoringNode;
  publicHost = builtins.head (builtins.match "https?://([^/:]+)(:[0-9]+)?" platform.publicOrigin);
  nodeSelector."kubernetes.io/hostname" = node;
  # Pinned to one node anyway, so its local disk is enough.
  storageClassName = "local-path";

  scrape = kind: name: spec: {
    apiVersion = "operator.victoriametrics.com/v1beta1";
    inherit kind spec;
    metadata = {
      inherit name;
      namespace = "pbx";
    };
  };
in
{
  options.services.pbx.platform.monitoringNode = lib.mkOption {
    type = lib.types.nullOr lib.types.str;
    default = null;
    description = "k3s node name that runs Grafana and VictoriaMetrics; null disables monitoring.";
  };

  config = lib.mkIf (node != null) {
    # node-exporter runs on the host network; scrapes from other nodes arrive masqueraded.
    # Restrict this port to cluster peers in the upstream security group.
    networking.firewall.allowedTCPPorts = [ 9100 ];

    services.pbx.platform.helmCharts.monitoring = {
      package = pkgs.fetchurl {
        url = "https://github.com/VictoriaMetrics/helm-charts/releases/download/victoria-metrics-k8s-stack-0.98.1/victoria-metrics-k8s-stack-0.98.1.tgz";
        hash = "sha256-WKnsSsxAbVH8XMpzMgK/vZrnjf+XJrDP0WXthScn9JU=";
      };
      targetNamespace = "pbx";
      values = {
        victoria-metrics-operator = {
          inherit nodeSelector;
          # The internal-ingress NetworkPolicy keeps the API server from reaching the webhook.
          admissionWebhooks.enabled = false;
        };

        defaultRules.enabled = false;
        alertmanager.enabled = false;
        vmalert.enabled = false;

        # k3s runs these inside its own process, so there are no pods to discover.
        kubeEtcd.enabled = false;
        kubeScheduler.enabled = false;
        kubeControllerManager.enabled = false;

        vmsingle.spec = {
          inherit nodeSelector;
          retentionPeriod = "14d";
          storage = {
            inherit storageClassName;
            resources.requests.storage = "10Gi";
          };
        };
        vmagent.spec = { inherit nodeSelector; };
        kube-state-metrics = { inherit nodeSelector; };
        syncJob = { inherit nodeSelector; };

        grafana = {
          inherit nodeSelector;
          persistence = {
            enabled = true;
            inherit storageClassName;
            size = "1Gi";
          };
          "grafana.ini" = {
            server = {
              root_url = "${platform.publicOrigin}/grafana";
              serve_from_sub_path = true;
            };
            security.cookie_secure = true;
          };
          ingress = {
            enabled = true;
            ingressClassName = "traefik";
            path = "/grafana";
            pathType = "Prefix";
            hosts = [ publicHost ];
            tls = [
              (
                {
                  hosts = [ publicHost ];
                }
                // lib.optionalAttrs (platform.tlsSecretName != null) { secretName = platform.tlsSecretName; }
              )
            ];
          };
        };

        defaultDashboards.sources = {
          cnpg.url = "https://raw.githubusercontent.com/cloudnative-pg/grafana-dashboards/main/charts/cluster/grafana-dashboard.json";
          rabbitmq.url = "https://raw.githubusercontent.com/rabbitmq/rabbitmq-server/main/deps/rabbitmq_prometheus/docker/grafana/dashboards/RabbitMQ-Overview.json";
          traefik.url = "https://raw.githubusercontent.com/traefik/traefik/master/contrib/grafana/traefik-kubernetes.json";
          garage.url = "https://git.deuxfleurs.fr/Deuxfleurs/garage/raw/branch/main/script/telemetry/grafana-garage-dashboard-prometheus.json";
        };

        extraObjects = [
          (scrape "VMPodScrape" "postgres" {
            selector.matchLabels."cnpg.io/cluster" = "postgres";
            podMetricsEndpoints = [ { port = "metrics"; } ];
          })
          (scrape "VMServiceScrape" "rabbitmq" {
            selector.matchLabels."app.kubernetes.io/name" = "rabbitmq";
            endpoints = [ { port = "prometheus"; } ];
          })
          (scrape "VMPodScrape" "garage" {
            selector.matchLabels.app = "garage";
            podMetricsEndpoints = [
              {
                port = "admin";
                path = "/metrics";
              }
            ];
          })
          (scrape "VMPodScrape" "traefik" {
            namespaceSelector.matchNames = [ "kube-system" ];
            selector.matchLabels."app.kubernetes.io/name" = "traefik";
            podMetricsEndpoints = [ { port = "metrics"; } ];
          })
        ];
      };
    };
  };
}
