# Values for the victoria-metrics-k8s-stack chart, installed into the pbx namespace so Grafana's
# Ingress can use the site's TLS Secret and the scraper is already allowed by internal-ingress.
{
  lib,
  node,
  publicHost,
  publicOrigin,
  tlsSecretName,
  storageClass,
}:
let
  nodeSelector."kubernetes.io/hostname" = node;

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
      storageClassName = storageClass;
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
      storageClassName = storageClass;
      size = "1Gi";
    };
    "grafana.ini" = {
      server = {
        root_url = "${publicOrigin}/grafana";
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
          // lib.optionalAttrs (tlsSecretName != null) { secretName = tlsSecretName; }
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
}
