# Grafana overview of the whole PBX: service health, saturation, HTTP demand, calls, and queues.
{ lib }:

let
  inherit (import ./lib.nix { inherit lib; })
    datasource
    target
    withRefIds
    thresholds
    usage
    section
    stat
    timeseries
    layout
    ;

  # Ready replicas over desired replicas per service. CloudNativePG runs Postgres as bare pods.
  availability = ''
    max by (service) (
      label_replace(kube_deployment_status_replicas_available{namespace="pbx",deployment!~"monitoring-.*|vm.*"} / kube_deployment_spec_replicas{namespace="pbx"}, "service", "$1", "deployment", "(.+)")
      or label_replace(kube_daemonset_status_number_available{namespace="pbx",daemonset!~"monitoring-.*|vm.*"} / kube_daemonset_status_desired_number_scheduled{namespace="pbx"}, "service", "$1", "daemonset", "(.+)")
      or label_replace(kube_statefulset_status_replicas_ready{namespace="pbx",statefulset!~"monitoring-.*|vm.*"} / kube_statefulset_replicas{namespace="pbx"}, "service", "$1", "statefulset", "(.+)")
      or label_replace(sum(kube_pod_status_ready{namespace="pbx",condition="true",pod=~"postgres-[0-9]+"}) / count(kube_pod_status_ready{namespace="pbx",condition="true",pod=~"postgres-[0-9]+"}), "service", "postgres", "", "")
    )'';
  availabilityDescription = "Ready replicas divided by desired replicas, from kube-state-metrics. UP: all ready. DEGRADED: some ready. DOWN: none ready.";
  availabilityMappings = [
    {
      type = "value";
      options."0" = {
        text = "DOWN";
        color = "red";
        index = 0;
      };
    }
    {
      type = "range";
      options = {
        from = 1.0e-4;
        to = 0.9999;
        result = {
          text = "DEGRADED";
          color = "orange";
          index = 1;
        };
      };
    }
    {
      type = "range";
      options = {
        from = 1;
        to = 1.0e9;
        result = {
          text = "UP";
          color = "green";
          index = 2;
        };
      };
    }
    {
      type = "special";
      options = {
        match = "null+nan";
        result = {
          text = "NO DATA";
          color = "text";
          index = 3;
        };
      };
    }
  ];
  availabilityDefaults = {
    mappings = availabilityMappings;
    thresholds = thresholds "red" [
      "orange"
      1.0e-4
      "green"
      1
    ];
    color.mode = "thresholds";
  };

  # Strips the ReplicaSet, pod, or StatefulSet ordinal suffix from pod names.
  byWorkload =
    expr:
    ''label_replace(${expr}, "workload", "$1", "pod", "(.+?)(-[a-z0-9]{8,10}-[a-z0-9]{5}|-[a-z0-9]{5}|-[0-9]+)")'';
  containers = ''namespace="pbx",container!="",container!="POD"'';

  # Traefik's per-service metrics, labeled by app.
  traefik =
    metric: extra:
    ''label_replace(rate(${metric}{service=~"pbx-.+-80@kubernetes",service!~"pbx-monitoring-.*"${extra}}[5m]), "app", "$1", "service", "pbx-(.+)-80@kubernetes")'';

  loadPerCore = ''node_load1 / on(instance) count by (instance) (node_cpu_seconds_total{mode="idle"}) * on(instance) group_left(nodename) node_uname_info'';
  activeCalls = "max(kamailio_dialog_active_dialogs)";
  callAttempts = "sum(rate(kamailio_dialog_processed_dialogs[5m])) * 60";
  rabbitPublished = "sum(rate(rabbitmq_channel_messages_published_total[5m]))";
  rabbitBacklog = "sum(rabbitmq_queue_messages_ready) + sum(rabbitmq_queue_messages_unacked)";

  tableTarget =
    expr:
    target expr ""
    // {
      instant = true;
      range = false;
      format = "table";
    };
  gaugeColumn = name: max: steps: {
    matcher = {
      id = "byName";
      options = name;
    };
    properties = [
      {
        id = "unit";
        value = "percentunit";
      }
      {
        id = "min";
        value = 0;
      }
      {
        id = "max";
        value = max;
      }
      {
        id = "thresholds";
        value = steps;
      }
      {
        id = "custom.cellOptions";
        value = {
          type = "gauge";
          mode = "basic";
          valueDisplayMode = "text";
        };
      }
    ];
  };
in
{
  title = "PBX / Operations Overview";
  uid = "pbx-operations";
  tags = [ "pbx" ];
  timezone = "browser";
  refresh = "30s";
  time = {
    from = "now-6h";
    to = "now";
  };
  schemaVersion = 39;
  panels = layout [
    (section "Now")
    {
      h = 4;
      panels = [
        (stat {
          title = "Unhealthy services";
          expr = "count(${availability} < 1) or vector(0)";
          description = "Services with fewer ready replicas than desired. ${availabilityDescription}";
          steps = thresholds "green" [
            "red"
            1
          ];
        })
        (stat {
          title = "Active calls";
          expr = activeCalls;
          description = "SIP dialogs open on Kamailio, including calls still ringing. Every edge node holds every dialog through DMQ, so this is the max across nodes.";
        })
        (stat {
          title = "Call attempts / min";
          expr = callAttempts;
          description = "New SIP dialogs (INVITEs) per minute across edge nodes, averaged over 5 minutes.";
          decimals = 1;
        })
        (stat {
          title = "Unanswered calls (5m)";
          expr = "sum(rate(kamailio_dialog_failed_dialogs[5m])) / sum(rate(kamailio_dialog_processed_dialogs[5m]))";
          unit = "percentunit";
          description = "Share of new dialogs that ended with a failure reply: busy, rejected, cancelled, or unreachable.";
          steps = thresholds "green" [
            "orange"
            0.25
            "red"
            0.5
          ];
        })
        (stat {
          title = "RabbitMQ messages / s";
          expr = rabbitPublished;
          description = "Messages published to RabbitMQ per second, averaged over 5 minutes.";
          decimals = 1;
        })
        (stat {
          title = "Load per core (busiest node)";
          expr = "max(${loadPerCore})";
          description = "1-minute load average divided by CPU count on the busiest node. Above 1 means work is queuing for CPU.";
          steps = thresholds "green" [
            "orange"
            0.7
            "red"
            1
          ];
          decimals = 2;
        })
      ];
    }
    (section "Service status")
    {
      h = 4;
      panels = [
        {
          type = "stat";
          title = "Service status";
          inherit datasource;
          w = 24;
          description = availabilityDescription;
          targets = withRefIds [
            (
              target availability "{{service}}"
              // {
                instant = true;
                range = false;
              }
            )
          ];
          fieldConfig.defaults = availabilityDefaults;
          options = {
            reduceOptions.calcs = [ "lastNotNull" ];
            colorMode = "background";
            graphMode = "none";
            textMode = "value_and_name";
            justifyMode = "center";
            orientation = "vertical";
            wideLayout = true;
          };
        }
      ];
    }
    {
      h = 10;
      panels = [
        {
          type = "state-timeline";
          title = "Availability over time";
          inherit datasource;
          w = 24;
          description = availabilityDescription;
          targets = withRefIds [ (target availability "{{service}}") ];
          fieldConfig.defaults = availabilityDefaults // {
            custom = {
              fillOpacity = 80;
              lineWidth = 0;
            };
          };
          options = {
            showValue = "never";
            mergeValues = true;
            alignValue = "left";
            rowHeight = 0.85;
            legend.showLegend = false;
            tooltip.mode = "single";
          };
        }
      ];
    }
    (section "Bottlenecks")
    {
      h = 12;
      panels = [
        {
          type = "table";
          title = "Saturation by container (worst replica)";
          inherit datasource;
          w = 16;
          description = "Memory: working set against the memory limit; the container is killed at 100%. CPU: usage against the CPU request. Containers have no CPU limit, so above 100% they borrow idle node CPU and slow down once the node is busy. Restarts: container restarts in the last hour.";
          targets = withRefIds [
            (tableTarget (
              byWorkload "sum by (pod, container) (container_memory_working_set_bytes{${containers}}) / sum by (pod, container) (kube_pod_container_resource_limits{namespace=\"pbx\",resource=\"memory\"})"
            ))
            (tableTarget (
              byWorkload "sum by (pod, container) (rate(container_cpu_usage_seconds_total{${containers}}[5m])) / sum by (pod, container) (kube_pod_container_resource_requests{namespace=\"pbx\",resource=\"cpu\"})"
            ))
            (tableTarget (
              byWorkload "sum by (pod, container) (increase(kube_pod_container_status_restarts_total{namespace=\"pbx\"}[1h]))"
            ))
          ];
          transformations = [
            {
              id = "merge";
              options = { };
            }
            {
              id = "organize";
              options = {
                excludeByName.Time = true;
                indexByName = {
                  workload = 0;
                  container = 1;
                  "Value #A" = 2;
                  "Value #B" = 3;
                  "Value #C" = 4;
                };
                renameByName = {
                  workload = "Workload";
                  container = "Container";
                  "Value #A" = "Memory % of limit";
                  "Value #B" = "CPU % of request";
                  "Value #C" = "Restarts (1h)";
                };
              };
            }
            {
              id = "sortBy";
              options.sort = [
                {
                  field = "Memory % of limit";
                  desc = true;
                }
              ];
            }
          ];
          fieldConfig = {
            defaults = { };
            overrides = [
              (gaugeColumn "Memory % of limit" 1 usage)
              (gaugeColumn "CPU % of request" 2 (
                thresholds "green" [
                  "orange"
                  1
                  "red"
                  1.5
                ]
              ))
              {
                matcher = {
                  id = "byName";
                  options = "Restarts (1h)";
                };
                properties = [
                  {
                    id = "decimals";
                    value = 0;
                  }
                  {
                    id = "thresholds";
                    value = thresholds "transparent" [
                      "red"
                      1
                    ];
                  }
                  {
                    id = "custom.cellOptions";
                    value = {
                      type = "color-background";
                      mode = "basic";
                    };
                  }
                ];
              }
            ];
          };
          options.cellHeight = "sm";
        }
        {
          w = 8;
          stack = [
            [
              (stat {
                title = "Node CPU busy (busiest)";
                expr = ''max(1 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])))'';
                unit = "percentunit";
                description = "CPU time in use on the busiest node, averaged over 5 minutes.";
                steps = usage;
              })
              (stat {
                title = "Node memory used (fullest)";
                expr = "max(1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)";
                unit = "percentunit";
                description = "Memory in use on the fullest node.";
                steps = usage;
              })
            ]
            [
              (stat {
                title = "Postgres connections";
                expr = ''max(sum by (pod) (cnpg_backends_total) / on(pod) max by (pod) (cnpg_pg_settings_setting{name="max_connections"}))'';
                unit = "percentunit";
                description = "Open connections against max_connections on the busiest Postgres instance.";
                steps = usage;
              })
              (stat {
                title = "Kamailio shared memory";
                expr = "max(kamailio_shmem_real_used_size / kamailio_shmem_total_size)";
                unit = "percentunit";
                description = "Kamailio's shared memory holds transactions, dialogs, registrations, and TLS state. When it fills, Kamailio drops requests.";
                steps = usage;
              })
            ]
            [
              (stat {
                title = "Kamailio TCP connections";
                expr = "max(kamailio_tcp_current_opened_connections) / 1024";
                unit = "percentunit";
                description = "Open SIP TCP and TLS connections against tcp_max_connections (1024, flake/images/kamailio/kamailio.cfg).";
                steps = usage;
              })
              (stat {
                title = "RabbitMQ backlog";
                expr = rabbitBacklog;
                description = "Messages waiting in queues plus messages delivered but not yet acknowledged. A growing backlog means consumers are behind.";
                steps = thresholds "green" [
                  "orange"
                  100
                  "red"
                  1000
                ];
              })
            ]
          ];
        }
      ];
    }
    (section "Demand vs performance")
    {
      h = 8;
      panels = [
        (timeseries {
          title = "HTTP requests / s by service";
          description = "Requests Traefik forwarded to each service.";
          unit = "reqps";
          targets = [ (target "sum by (app) (${traefik "traefik_service_requests_total" ""})" "{{app}}") ];
        })
        (timeseries {
          title = "p95 latency by service";
          description = "95th percentile response time measured at Traefik.";
          unit = "s";
          targets = [
            (target "histogram_quantile(0.95, sum by (le, app) (${traefik "traefik_service_request_duration_seconds_bucket" ""}))" "{{app}}")
          ];
        })
      ];
    }
    {
      h = 8;
      panels = [
        (timeseries {
          title = "5xx errors by service";
          description = "Share of each service's responses with a 5xx status.";
          unit = "percentunit";
          targets = [
            (target "sum by (app) (${traefik "traefik_service_requests_total" '',code=~"5.."''}) / sum by (app) (${traefik "traefik_service_requests_total" ""})" "{{app}}")
          ];
        })
        (timeseries {
          title = "CPU cores used by workload";
          description = "CPU cores in use by each workload's containers, summed across replicas.";
          stacked = true;
          targets = [
            (target "sum by (workload) (${byWorkload "rate(container_cpu_usage_seconds_total{${containers}}[5m])"})" "{{workload}}")
          ];
        })
      ];
    }
    (section "System load")
    {
      h = 8;
      panels = [
        (timeseries {
          title = "Calls";
          w = 8;
          targets = [
            (target activeCalls "active calls")
            (target callAttempts "attempts / min")
          ];
        })
        (timeseries {
          title = "RabbitMQ messages";
          w = 8;
          targets = [
            (target rabbitPublished "published / s")
            (target "sum(rate(rabbitmq_channel_messages_delivered_total[5m]) + rate(rabbitmq_channel_messages_delivered_ack_total[5m]))" "delivered / s")
            (target rabbitBacklog "backlog")
          ];
        })
        (timeseries {
          title = "Load per core by node";
          w = 8;
          description = "1-minute load average divided by CPU count. Above 1 means work is queuing for CPU.";
          targets = [ (target loadPerCore "{{nodename}}") ];
        })
      ];
    }
  ];
}
