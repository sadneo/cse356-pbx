# Grafana dashboard for call audio, from RTPEngine's "Final packet stats" log lines in VictoriaLogs.
# Each RTP line of that block describes one party of a call: packets it sent (in) and packets
# RTPEngine sent it (out).
{ lib }:

let
  inherit (import ./lib.nix { inherit lib; }) timeseries layout;
  logs = {
    type = "victoriametrics-logs-datasource";
    uid = "VictoriaLogs";
  };
  # A leg is one-way when one direction carried at least 5 s of 20 ms packets and the other none.
  # The losing branches of a forked call carry nothing either way, so they don't match.
  oneWay = ''"--------- Port" -"(RTCP)" | extract_regexp "\\[(?P<call>[^\\]]+)\\]: \\[core\\] -+ Port +(?P<local>[0-9.:]+) <> +(?P<remote>[0-9.:]+), SSRC [0-9a-f]+, in (?P<in_p>[0-9]+) p,.* out (?P<out_p>[0-9]+) p" | filter (in_p:0 out_p:>250) or (out_p:0 in_p:>250)'';
in
{
  title = "PBX / Media";
  uid = "media";
  tags = [
    "sip"
    "rtpengine"
  ];
  timezone = "browser";
  refresh = "1m";
  time = {
    from = "now-3h";
    to = "now";
  };
  schemaVersion = 39;
  panels = layout [
    {
      h = 9;
      panels = [
        (
          timeseries {
            title = "One-way RTP legs";
            description = "Call parties that sent at least 5 s of audio while receiving none, or received audio while sending none, per RTPEngine, counted when the call ends. A silent FreeSWITCH or a lost media path shows up here; grader no_audio tickets follow it.";
            w = 24;
            targets = [
              {
                datasource = logs;
                expr = "${oneWay} | stats by (kubernetes.pod_name) count() legs";
                queryType = "statsRange";
                legendFormat = "{{kubernetes.pod_name}}";
              }
            ];
          }
          // {
            datasource = logs;
          }
        )
      ];
    }
    {
      h = 12;
      panels = [
        {
          type = "table";
          title = "One-way RTP legs (newest first)";
          description = "Look up a ticket's call here, then follow its Call-ID in Homer. remote is the party's address; in is what it sent, out what it received.";
          datasource = logs;
          w = 24;
          targets = [
            {
              datasource = logs;
              refId = "A";
              expr = "${oneWay} | fields _time, call, kubernetes.pod_name, remote, in_p, out_p | sort by (_time desc)";
              queryType = "instant";
              maxLines = 500;
            }
          ];
        }
      ];
    }
  ];
}
