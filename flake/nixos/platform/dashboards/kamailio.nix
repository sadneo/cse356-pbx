# Grafana dashboard for Kamailio's xhttp_prom metrics (internal statistics, named
# kamailio_<group>_<statistic>). Queries use MetricsQL, since the datasource is VictoriaMetrics.
{ lib }:

let
  datasource = {
    type = "prometheus";
    uid = "VictoriaMetrics";
  };
  sel = name: ''${name}{pod=~"$pod"}'';
  rate = name: "rate(${sel name}[$__rate_interval])";
  # Per-statistic series from a family such as kamailio_core_rcv_requests_<method>; the first
  # capture group of nameRe becomes the label.
  family =
    label: nameRe:
    ''sum by (${label}) (label_replace(rate({__name__=~"${nameRe}", pod=~"$pod"}[$__rate_interval]) keep_metric_names, "${label}", "$1", "__name__", "${nameRe}"))'';

  target = expr: legendFormat: { inherit datasource expr legendFormat; };
  withRefIds = lib.imap0 (i: t: t // { refId = builtins.substring i 1 "ABCDEFGHIJ"; });

  # Panels are laid out left to right in rows of the given height.
  layout =
    rows:
    lib.imap0 (id: panel: panel // { id = id + 1; }) (
      lib.concatLists
        (lib.foldl'
          (
            acc: row:
            let
              y = acc.y;
              x = lib.foldl' (xs: p: xs ++ [ ((lib.last xs) + p.w) ]) [ 0 ] row.panels;
            in
            {
              y = y + row.h;
              panels = acc.panels ++ [
                (lib.imap0 (
                  i: p:
                  removeAttrs p [ "w" ]
                  // {
                    gridPos = {
                      inherit (p) w;
                      inherit y;
                      x = builtins.elemAt x i;
                      inherit (row) h;
                    };
                  }
                ) row.panels)
              ];
            }
          )
          {
            y = 0;
            panels = [ ];
          }
          rows
        ).panels
    );

  stat = title: expr: unit: {
    type = "stat";
    inherit title datasource;
    w = 4;
    targets = withRefIds [ (target expr "") ];
    fieldConfig.defaults = {
      inherit unit;
      color.mode = "thresholds";
      thresholds = {
        mode = "absolute";
        steps = [
          {
            color = "blue";
            value = null;
          }
        ];
      };
    };
    options = {
      reduceOptions.calcs = [ "lastNotNull" ];
      graphMode = "area";
      colorMode = "value";
    };
  };

  timeseries = title: description: unit: targets: {
    type = "timeseries";
    inherit title description datasource;
    targets = withRefIds targets;
    w = 12;
    fieldConfig.defaults = {
      inherit unit;
      custom = {
        fillOpacity = 10;
        showPoints = "never";
      };
    };
    options = {
      legend = {
        displayMode = "table";
        placement = "right";
        calcs = [
          "mean"
          "max"
        ];
      };
      tooltip.mode = "multi";
    };
  };

  perPod = name: legend: target "sum by (pod) (${rate name})" "{{pod}} ${legend}";
  gaugePerPod = name: legend: target "sum by (pod) (${sel name})" "{{pod}} ${legend}";
in
{
  title = "Kamailio";
  uid = "kamailio";
  tags = [
    "sip"
    "kamailio"
  ];
  timezone = "browser";
  refresh = "30s";
  time = {
    from = "now-3h";
    to = "now";
  };
  schemaVersion = 39;
  templating.list = [
    {
      name = "pod";
      label = "Edge pod";
      type = "query";
      inherit datasource;
      query = "label_values(kamailio_uptime, pod)";
      refresh = 2;
      includeAll = true;
      multi = true;
      current = {
        text = "All";
        value = "$__all";
      };
    }
  ];
  panels = layout [
    {
      h = 4;
      panels = [
        (stat "Registered contacts" "sum(${sel "kamailio_usrloc_registered_users"})" "short")
        (stat "Active dialogs" "sum(${sel "kamailio_dialog_active_dialogs"})" "short")
        (stat "Active transactions" "sum(${sel "kamailio_tmx_active_transactions"})" "short")
        (stat "SIP requests" "sum(${rate "kamailio_core_rcv_requests"})" "reqps")
        (stat "TCP/TLS connections" "sum(${sel "kamailio_tcp_current_opened_connections"})" "short")
        (stat "Uptime" "min(${sel "kamailio_uptime"})" "s")
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries "Requests received by method"
          "SIP requests Kamailio received, including retransmissions."
          "reqps"
          [ (target (family "method" "kamailio_core_rcv_requests_(.+)") "{{method}}") ]
        )
        (timeseries "Transactions by final reply class"
          "Final replies Kamailio sent for stateful transactions, relayed or local. 401/407 challenges count as 4xx."
          "reqps"
          [ (target (family "class" "kamailio_tmx_([1-6]xx)_transactions") "{{class}}") ]
        )
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries "Replies received by class"
          "Replies from phones, FreeSWITCH, vendors, and the DID provider."
          "reqps"
          [ (target (family "class" "kamailio_core_rcv_replies_([1-6]xx)") "{{class}}") ]
        )
        (timeseries "Stateless replies by class" "Replies sent with sl_send_reply, outside a transaction."
          "reqps"
          [ (target (family "class" "kamailio_sl_([1-6]xx)_replies") "{{class}}") ]
        )
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries "Drops and errors" "Messages Kamailio dropped or failed to parse or forward." "reqps" [
          (perPod "kamailio_core_drop_requests" "dropped requests")
          (perPod "kamailio_core_drop_replies" "dropped replies")
          (perPod "kamailio_core_err_requests" "failed requests")
          (perPod "kamailio_core_err_replies" "failed replies")
          (perPod "kamailio_core_bad_msg_hdr" "bad headers")
          (perPod "kamailio_sl_failures" "stateless reply failures")
          (perPod "kamailio_dns_failed_dns_request" "failed DNS lookups")
        ])
        (timeseries "Registrations" "REGISTER requests the registrar accepted or rejected." "reqps" [
          (perPod "kamailio_registrar_accepted_regs" "accepted")
          (perPod "kamailio_registrar_rejected_regs" "rejected")
        ])
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries "Dialogs" "Calls Kamailio tracks; edge nodes replicate dialogs to each other." "short" [
          (gaugePerPod "kamailio_dialog_active_dialogs" "active")
          (gaugePerPod "kamailio_dialog_early_dialogs" "early")
        ])
        (timeseries "Dialog outcomes" "Dialogs that ended normally, failed before answer, or timed out."
          "reqps"
          [
            (perPod "kamailio_dialog_processed_dialogs" "processed")
            (perPod "kamailio_dialog_failed_dialogs" "failed")
            (perPod "kamailio_dialog_expired_dialogs" "expired")
          ]
        )
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries "Transactions"
          "Transactions in memory, including those waiting out retransmission timers."
          "short"
          [
            (gaugePerPod "kamailio_tmx_active_transactions" "active")
            (gaugePerPod "kamailio_tmx_inuse_transactions" "in use")
          ]
        )
        (timeseries "Shared memory"
          "Kamailio reserves shared memory at startup (-m); requests are dropped when it runs out."
          "bytes"
          [
            (gaugePerPod "kamailio_shmem_real_used_size" "used")
            (gaugePerPod "kamailio_shmem_max_used_size" "peak")
            (gaugePerPod "kamailio_shmem_total_size" "total")
          ]
        )
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries "TCP, TLS, and WebSocket connections" "Open connections; each TLS phone holds one."
          "short"
          [
            (gaugePerPod "kamailio_tcp_current_opened_connections" "TCP/TLS")
            (gaugePerPod "kamailio_websocket_ws_current_connections" "WebSocket")
          ]
        )
        (timeseries "TCP errors" "Connection failures toward or from phones." "reqps" [
          (perPod "kamailio_tcp_connect_failed" "connect failed")
          (perPod "kamailio_tcp_con_reset" "reset")
          (perPod "kamailio_tcp_con_timeout" "timed out")
          (perPod "kamailio_tcp_local_reject" "rejected locally")
          (perPod "kamailio_tcp_sendq_full" "send queue full")
          (perPod "kamailio_tcp_send_timeout" "send timeout")
        ])
      ];
    }
  ];
}
