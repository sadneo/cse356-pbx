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
  publicHost = builtins.head (builtins.match "https?://([^/:]+)(:[0-9]+)?" platform.publicOrigin);
  # Network volumes let the pods reschedule onto any node.
  storageClassName = "csi-cinder-sc-delete";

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
  options.services.pbx.platform.monitoring.enable = lib.mkEnableOption "Grafana and VictoriaMetrics";

  config = lib.mkIf platform.monitoring.enable {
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
          # The internal-ingress NetworkPolicy keeps the API server from reaching the webhook.
          admissionWebhooks.enabled = false;
        };

        # The bundled Kubernetes and node dashboards query series that only the default recording
        # rules produce, and vmalert evaluates them. The rule sources also carry alerting rules;
        # with no Alertmanager, their alerts go to the blackhole notifier.
        alertmanager.enabled = false;
        vmalert = {
          enabled = true;
          spec.extraArgs."notifier.blackhole" = "true";
        };

        # k3s runs these inside its own process, so there are no pods to discover.
        kubeEtcd.enabled = false;
        kubeScheduler.enabled = false;
        kubeControllerManager.enabled = false;

        vmsingle.spec = {
          retentionPeriod = "14d";
          storage = {
            inherit storageClassName;
            resources.requests.storage = "10Gi";
          };
        };

        grafana = {
          # The volume is ReadWriteOnce, so the old pod must release it before the new one starts.
          deploymentStrategy.type = "Recreate";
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
          # The CloudNativePG dashboard's operator panels read the operator's own metrics.
          (scrape "VMPodScrape" "cnpg-operator" {
            namespaceSelector.matchNames = [ "cnpg-system" ];
            selector.matchLabels."app.kubernetes.io/name" = "cloudnative-pg";
            podMetricsEndpoints = [ { port = "metrics"; } ];
          })
          (scrape "VMServiceScrape" "rabbitmq" {
            selector.matchLabels."app.kubernetes.io/name" = "rabbitmq";
            endpoints = [ { port = "prometheus"; } ];
          })
          (scrape "VMPodScrape" "garage" {
            # The upstream dashboard filters on job="garage"; the default job name is "pbx/garage".
            jobLabel = "app";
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
