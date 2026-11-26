# VictoriaMetrics, VictoriaLogs, and Grafana from the victoria-metrics-k8s-stack chart.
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
  dashboard = file: builtins.toJSON (import file { inherit lib; });

  discordSecretsFile = platform.monitoring.discordSecretsFile;
  discordSecret = "pbx-alertmanager-discord";
  # Alerts go to Discord when its webhook is configured; otherwise nowhere.
  receiver = if discordSecretsFile == null then "blackhole" else "discord";

  # Alerting rules for PBX components, beside the chart's bundled Kubernetes rules.
  ruleGroups = [
    {
      name = "pbx-rabbitmq";
      rules = [
        {
          alert = "RabbitMQDeadLetters";
          # Each queue reports from its leader; max drops duplicates during leader changes.
          expr = ''max by (vhost, queue) (rabbitmq_detailed_queue_messages{queue="pbx.dead"}) > 0'';
          labels.severity = "warning";
          annotations = {
            summary = "Messages are waiting in the pbx.dead queue";
            description = "{{ $value }} messages in pbx.dead were rejected 20 times by a consumer, usually one that crashes on them. Find the cause in the consumer's logs, then republish or purge them.";
          };
        }
      ];
    }
  ]
  ++ lib.optional (platform.postgresBackup.secretsFile != null) {
    name = "pbx-postgres-backup";
    rules = [
      {
        alert = "PostgresWALArchivingFailing";
        # Both are -1 until the first attempt of their kind.
        expr = "cnpg_pg_stat_archiver_last_failed_time > cnpg_pg_stat_archiver_last_archived_time";
        "for" = "15m";
        labels.severity = "warning";
        annotations = {
          summary = "PostgreSQL cannot archive WAL to Garage";
          description = "{{ $labels.pod }} has failed to archive WAL since its last success. Unarchived WAL stays on the volume until it fills; check the plugin-barman-cloud sidecar logs.";
        };
      }
    ];
  };
in
{
  options.services.pbx.platform.monitoring = {
    enable = lib.mkEnableOption "Grafana, VictoriaMetrics, and VictoriaLogs";
    discordSecretsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Runtime manifest for the ${discordSecret} Secret (Discord webhook URL for alerts), supplied outside the Nix store; null keeps alerts in Alertmanager without notifying anyone.";
    };
  };

  config = lib.mkIf platform.monitoring.enable {
    # node-exporter runs on the host network; scrapes from other nodes arrive masqueraded.
    networking.firewall.allowedTCPPorts = [ 9100 ];

    # Grafana's sidecar loads ConfigMaps with this label. The chart's extraObjects would run the
    # dashboards' {{label}} legends through Helm templating, so they ship as a plain manifest.
    services.k3s.manifests."60-pbx-dashboards" = lib.mkIf platform.deploy {
      content = {
        apiVersion = "v1";
        kind = "ConfigMap";
        metadata = {
          name = "pbx-dashboards";
          namespace = "pbx";
          labels.grafana_dashboard = "1";
        };
        data = {
          "pbx-operations.json" = dashboard ./dashboards/operations.nix;
        }
        // lib.optionalAttrs platform.sipEdge.enable {
          "kamailio.json" = dashboard ./dashboards/kamailio.nix;
        };
      };
    };

    services.k3s.manifests."07-pbx-alertmanager-discord" = lib.mkIf (
      platform.deploy && discordSecretsFile != null
    ) { source = discordSecretsFile; };

    # A plain manifest, like the dashboards, so Helm leaves the {{ $labels }} templates alone.
    services.k3s.manifests."61-pbx-alert-rules" = lib.mkIf (platform.deploy && ruleGroups != [ ]) {
      content = {
        apiVersion = "operator.victoriametrics.com/v1beta1";
        kind = "VMRule";
        metadata = {
          name = "pbx";
          namespace = "pbx";
        };
        spec.groups = ruleGroups;
      };
    };

    services.pbx.platform.helmCharts.monitoring = {
      package = (pkgs.callPackages ../../packages/charts { }).victoria-metrics-k8s-stack;
      targetNamespace = "pbx";
      values = {
        victoria-metrics-operator = {
          # The internal-ingress NetworkPolicy keeps the API server from reaching the webhook.
          admissionWebhooks.enabled = false;
        };

        # The bundled Kubernetes and node dashboards query series that only the default recording
        # rules produce, and vmalert evaluates them. The rule sources also carry alerting rules,
        # such as KubePodCrashLooping and KubePersistentVolumeFillingUp, which vmalert sends to
        # Alertmanager.
        vmalert.enabled = true;
        alertmanager = {
          enabled = true;
          spec = lib.optionalAttrs (discordSecretsFile != null) { secrets = [ discordSecret ]; };
          config = {
            route = {
              inherit receiver;
              group_by = [
                "alertname"
                "namespace"
              ];
              group_wait = "30s";
              group_interval = "5m";
              repeat_interval = "12h";
              routes = [
                # Watchdog always fires to prove the pipeline works, and InfoInhibitor exists only
                # to inhibit; info alerts are for dashboards, not notifications.
                {
                  matchers = [ ''alertname=~"Watchdog|InfoInhibitor"'' ];
                  receiver = "blackhole";
                }
                {
                  matchers = [ ''severity="info"'' ];
                  receiver = "blackhole";
                }
              ];
            };
            inhibit_rules = [
              {
                source_matchers = [ ''severity="critical"'' ];
                target_matchers = [ ''severity="warning"'' ];
                equal = [
                  "alertname"
                  "namespace"
                ];
              }
            ];
            receivers = [
              { name = "blackhole"; }
            ]
            ++ lib.optional (discordSecretsFile != null) {
              name = "discord";
              discord_configs = [
                {
                  webhook_url_file = "/etc/vm/secrets/${discordSecret}/webhookUrl";
                  send_resolved = true;
                }
              ];
            };
          };
        };

        # k3s runs these inside its own process, so there are no pods to discover.
        kubeEtcd.enabled = false;
        kubeScheduler.enabled = false;
        kubeControllerManager.enabled = false;

        # Lists replace the chart defaults, so this repeats them (victoria-metrics-k8s-stack
        # values.yaml, kubelet.vmScrape) and adds the control-plane drop.
        kubelet.vmScrapes.kubelet.spec.metricRelabelConfigs = [
          {
            action = "labeldrop";
            regex = "(uid)";
          }
          {
            action = "labeldrop";
            regex = "(id|name)";
          }
          {
            action = "drop";
            source_labels = [ "__name__" ];
            regex = "(rest_client_request_duration_seconds_bucket|rest_client_request_duration_seconds_sum|rest_client_request_duration_seconds_count)";
          }
          {
            action = "drop";
            source_labels = [ "__name__" ];
            # k3s serves the API server, etcd and scheduler metrics from the kubelet's process, so
            # this scrape repeats everything the apiserver scrape collects.
            regex = "(apiserver|etcd|scheduler)_.*";
          }
        ];

        kubeApiServer.vmScrape.spec.endpoints = [
          {
            bearerTokenFile = "/var/run/secrets/kubernetes.io/serviceaccount/token";
            port = "https";
            scheme = "https";
            tlsConfig = {
              caFile = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
              serverName = "kubernetes";
            };
            metricRelabelConfigs = [
              {
                action = "drop";
                source_labels = [ "__name__" ];
                # Histogram families that no bundled dashboard or rule queries; each is tens of
                # thousands of series.
                regex = lib.concatStringsSep "|" [
                  "etcd_request_duration_seconds_bucket"
                  "apiserver_request_body_size_bytes_bucket"
                  "apiserver_watch_list_duration_seconds_bucket"
                  "apiserver_watch_cache_read_wait_seconds_bucket"
                  "apiserver_response_sizes_bucket"
                  "apiserver_watch_events_sizes_bucket"
                  "scheduler_plugin_execution_duration_seconds_bucket"
                ];
              }
            ];
          }
        ];

        vmagent.spec.resources = {
          requests = {
            cpu = "100m";
            memory = "200Mi";
          };
          limits = {
            cpu = "500m";
            memory = "500Mi";
          };
        };

        global.versions.logs = "v1.54.0";

        # VictoriaLogs stores every container's stdout and stderr, which vlagent collects from
        # /var/log/pods on each node.
        vlsingle = {
          enabled = true;
          spec = {
            retentionPeriod = "14d";
            resources = {
              requests = {
                cpu = "100m";
                memory = "256Mi";
              };
              limits.memory = "1Gi";
            };
            storage = {
              inherit storageClassName;
              resources.requests.storage = "10Gi";
            };
          };
        };
        vlagent = {
          enabled = true;
          spec = {
            k8sCollector.enabled = true;
            resources = {
              requests = {
                cpu = "50m";
                memory = "64Mi";
              };
              limits.memory = "256Mi";
            };
          };
        };

        vmsingle.spec = {
          resources = {
            requests = {
              cpu = "200m";
              memory = "1Gi";
            };
            limits = {
              cpu = "1200m";
              memory = "2Gi";
            };
          };
          retentionPeriod = "14d";
          storage = {
            inherit storageClassName;
            resources.requests.storage = "10Gi";
          };
        };

        grafana = {
          # The VictoriaLogs datasource is a plugin, installed from grafana.com at startup.
          plugins = [ "victoriametrics-logs-datasource@0.34.0" ];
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
          (scrape "VMPodScrape" "cnpg-operator" {
            namespaceSelector.matchNames = [ "cnpg-system" ];
            selector.matchLabels."app.kubernetes.io/name" = "cloudnative-pg";
            podMetricsEndpoints = [ { port = "metrics"; } ];
          })
          (scrape "VMServiceScrape" "rabbitmq" {
            selector.matchLabels."app.kubernetes.io/name" = "rabbitmq";
            endpoints = [
              { port = "prometheus"; }
              # The default endpoint aggregates across queues; this one has per-queue depths.
              {
                port = "prometheus";
                path = "/metrics/detailed";
                params = {
                  family = [ "queue_coarse_metrics" ];
                  vhost = [ "/" ];
                };
              }
            ];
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
        ]
        ++ lib.optional platform.sipEdge.enable (
          scrape "VMPodScrape" "kamailio" {
            selector.matchLabels.app = "sip-edge";
            podMetricsEndpoints = [ { port = "metrics"; } ];
          }
        )
        ++ [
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
