# Grafana dashboard for Kamailio's xhttp_prom metrics (internal statistics, named
# kamailio_<group>_<statistic>). Queries use MetricsQL, since the datasource is VictoriaMetrics.
{ lib }:

let
  inherit (import ./lib.nix { inherit lib; })
    datasource
    target
    stat
    timeseries
    layout
    ;
  sel = name: ''${name}{pod=~"$pod"}'';
  rate = name: "rate(${sel name}[$__rate_interval])";
  # Per-statistic series from a family such as kamailio_core_rcv_requests_<method>; the first
  # capture group of nameRe becomes the label.
  family =
    label: nameRe:
    ''sum by (${label}) (label_replace(rate({__name__=~"${nameRe}", pod=~"$pod"}[$__rate_interval]) keep_metric_names, "${label}", "$1", "__name__", "${nameRe}"))'';

  perPod = name: legend: target "sum by (pod) (${rate name})" "{{pod}} ${legend}";
  # Seconds from an INVITE or REGISTER arriving until Kamailio relays it or sends a final reply;
  # xhttp_prom prints bucket bounds with six decimals.
  handling =
    series: by: "sum by (${by}) (rate(kamailio_sip_handling_seconds_${series}[$__rate_interval]))";
  gaugePerPod = name: legend: target "sum by (pod) (${sel name})" "{{pod}} ${legend}";
in
{
  title = "PBX / Kamailio";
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
        # DMQ replicates registrations and dialogs to every edge node, so each node reports them all.
        (stat {
          title = "Registered contacts";
          expr = "max(${sel "kamailio_usrloc_registered_users"})";
        })
        (stat {
          title = "Active dialogs";
          expr = "max(${sel "kamailio_dialog_active_dialogs"})";
        })
        (stat {
          title = "Active transactions";
          expr = "sum(${sel "kamailio_tmx_active_transactions"})";
        })
        (stat {
          title = "SIP requests";
          expr = "sum(${rate "kamailio_core_rcv_requests"})";
          unit = "reqps";
        })
        (stat {
          title = "TCP/TLS connections";
          expr = "sum(${sel "kamailio_tcp_current_opened_connections"})";
        })
        (stat {
          title = "Uptime";
          expr = "min(${sel "kamailio_uptime"})";
          unit = "s";
        })
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries {
          title = "% of SIP requests handled over 2 s";
          description = "INVITEs and REGISTERs that Kamailio relayed, challenged, or answered more than 2 s after they arrived. The immediate 100 Trying, retransmissions, and stateless replies are not counted.";
          unit = "percent";
          targets = [
            (target "100 * (1 - ${handling ''bucket{le="2.000000", pod=~"$pod"}'' "method"} / ${handling ''count{pod=~"$pod"}'' "method"})" "{{method}}")
          ];
        })
        (timeseries {
          title = "SIP handling time (p95)";
          description = "95th percentile of the time from an INVITE or REGISTER arriving until Kamailio relays it or answers it.";
          unit = "s";
          targets = [
            (target "histogram_quantile(0.95, ${handling ''bucket{pod=~"$pod"}'' "method, le"})" "{{method}}")
          ];
        })
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries {
          title = "Requests received by method";
          description = "SIP requests Kamailio received, including retransmissions.";
          unit = "reqps";
          targets = [ (target (family "method" "kamailio_core_rcv_requests_(.+)") "{{method}}") ];
        })
        (timeseries {
          title = "Transactions by final reply class";
          description = "Final replies Kamailio sent for stateful transactions, relayed or local. 401/407 challenges count as 4xx.";
          unit = "reqps";
          targets = [ (target (family "class" "kamailio_tmx_([1-6]xx)_transactions") "{{class}}") ];
        })
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries {
          title = "Replies received by class";
          description = "Replies from phones, FreeSWITCH, vendors, and the DID provider.";
          unit = "reqps";
          targets = [ (target (family "class" "kamailio_core_rcv_replies_([1-6]xx)") "{{class}}") ];
        })
        (timeseries {
          title = "Stateless replies by class";
          description = "Replies sent with sl_send_reply, outside a transaction.";
          unit = "reqps";
          targets = [ (target (family "class" "kamailio_sl_([1-6]xx)_replies") "{{class}}") ];
        })
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries {
          title = "Drops and errors";
          description = "Messages Kamailio dropped or failed to parse or forward.";
          unit = "reqps";
          targets = [
            (perPod "kamailio_core_drop_requests" "dropped requests")
            (perPod "kamailio_core_drop_replies" "dropped replies")
            (perPod "kamailio_core_err_requests" "failed requests")
            (perPod "kamailio_core_err_replies" "failed replies")
            (perPod "kamailio_core_bad_msg_hdr" "bad headers")
            (perPod "kamailio_sl_failures" "stateless reply failures")
            (perPod "kamailio_dns_failed_dns_request" "failed DNS lookups")
          ];
        })
        (timeseries {
          title = "Registrations";
          description = "REGISTER requests the registrar accepted or rejected.";
          unit = "reqps";
          targets = [
            (perPod "kamailio_registrar_accepted_regs" "accepted")
            (perPod "kamailio_registrar_rejected_regs" "rejected")
          ];
        })
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries {
          title = "Dialogs";
          description = "Calls Kamailio tracks; edge nodes replicate dialogs to each other.";
          targets = [
            (gaugePerPod "kamailio_dialog_active_dialogs" "active")
            (gaugePerPod "kamailio_dialog_early_dialogs" "early")
          ];
        })
        (timeseries {
          title = "Dialog outcomes";
          description = "Dialogs that ended normally, failed before answer, or timed out.";
          unit = "reqps";
          targets = [
            (perPod "kamailio_dialog_processed_dialogs" "processed")
            (perPod "kamailio_dialog_failed_dialogs" "failed")
            (perPod "kamailio_dialog_expired_dialogs" "expired")
          ];
        })
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries {
          title = "Transactions";
          description = "Transactions in memory, including those waiting out retransmission timers.";
          targets = [
            (gaugePerPod "kamailio_tmx_active_transactions" "active")
            (gaugePerPod "kamailio_tmx_inuse_transactions" "in use")
          ];
        })
        (timeseries {
          title = "Shared memory";
          description = "Kamailio reserves shared memory at startup (-m); requests are dropped when it runs out.";
          unit = "bytes";
          targets = [
            (gaugePerPod "kamailio_shmem_real_used_size" "used")
            (gaugePerPod "kamailio_shmem_max_used_size" "peak")
            (gaugePerPod "kamailio_shmem_total_size" "total")
          ];
        })
      ];
    }
    {
      h = 9;
      panels = [
        (timeseries {
          title = "TCP, TLS, and WebSocket connections";
          description = "Open connections; each TLS phone holds one.";
          targets = [
            (gaugePerPod "kamailio_tcp_current_opened_connections" "TCP/TLS")
            (gaugePerPod "kamailio_websocket_ws_current_connections" "WebSocket")
          ];
        })
        (timeseries {
          title = "TCP errors";
          description = "Connection failures toward or from phones.";
          unit = "reqps";
          targets = [
            (perPod "kamailio_tcp_connect_failed" "connect failed")
            (perPod "kamailio_tcp_con_reset" "reset")
            (perPod "kamailio_tcp_con_timeout" "timed out")
            (perPod "kamailio_tcp_local_reject" "rejected locally")
            (perPod "kamailio_tcp_sendq_full" "send queue full")
            (perPod "kamailio_tcp_send_timeout" "send timeout")
          ];
        })
      ];
    }
  ];
}
