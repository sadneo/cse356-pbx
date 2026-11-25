# Homer dashboards for call triage, applied by the provisioner sidecar in homer.nix. They complement
# Grafana's PBX / Operations Overview with per-call SIP and RTCP detail from Homer's capture.
#
# Charts run DuckDB SQL against Homer's tables, with {{from}} and {{to}} replaced by the dashboard's
# time range. SQL panels feed a results table and cover the last hour, since Homer does not pass
# them the time range; clicking a session_id cell opens that call's ladder diagram.
#
# HEP capture agent ids: 1 is Kamailio (siptrace's default), 2 is FreeSWITCH (capture_id in
# flake/images/freeswitch/entrypoint.sh), and 3 is RTPEngine (--homer-id in sip-edge.nix).
# Kamailio relays every SIP message, so SIP queries read its copies alone.
{
  lib,
  # Private addresses Kamailio sends and receives SIP on: the virtual address and the edge nodes.
  kamailioAddresses,
  # Addresses the DID provider sends incoming calls from.
  didAddresses,
}:

let
  quote = values: lib.concatMapStringsSep ", " (value: "'${value}'") values;

  # Which hop sent a message. FreeSWITCH listens on 5080; Kamailio on 5060, and 5070 for FreeSWITCH.
  origin = ip: port: ''
    CASE
        WHEN ${port} = 5080 THEN 'freeswitch'
        WHEN ${ip} IN (${quote kamailioAddresses}) THEN 'kamailio'
        WHEN ${ip} IN (${quote didAddresses}) THEN 'DID provider'
        ELSE 'phone or carrier'
      END'';
  range = "timestamp BETWEEN '{{from}}' AND '{{to}}'";
  lastHour = "timestamp > now() - INTERVAL 1 HOUR";
  # Final replies that are ordinary call progress: auth challenges, busy, cancel, and decline.
  routine = quote [
    "401"
    "407"
    "486"
    "487"
    "600"
    "603"
  ];
  # The outcome of each dialog, from the INVITE transactions Kamailio saw.
  dialogs = window: ''
    SELECT
        session_id,
        min(timestamp) FILTER (WHERE method = 'INVITE') AS started,
        arg_min(caller, timestamp) AS caller,
        arg_min(callee, timestamp) AS callee,
        bool_or(response_code LIKE '2%') AS answered,
        arg_max(response_code, timestamp) FILTER (WHERE response_code >= '300' AND response_code NOT IN ('401', '407')) AS final_code,
        arg_max(data_extra->>'response_reason', timestamp) FILTER (WHERE response_code >= '300' AND response_code NOT IN ('401', '407')) AS final_reason,
        arg_min(${origin "src_ip" "src_port"}, timestamp) FILTER (WHERE response_code >= '300' AND response_code NOT IN ('401', '407')) AS failed_at
      FROM hep_proto_1_call
      WHERE node_id = '1' AND cseq_method = 'INVITE' AND ${window}
      GROUP BY session_id'';
  # One row per RTCP report block, with loss in percent and jitter in milliseconds. ia_jitter is in
  # RTP clock units; the 8 kHz clock of G.711, G.729, and G.723.1 makes 8 units a millisecond.
  rtcpBlocks = window: ''
    SELECT
        timestamp,
        session_id,
        CAST(block->>'fraction_lost' AS DOUBLE) / 2.56 AS loss_pct,
        CAST(block->>'ia_jitter' AS DOUBLE) / 8 AS jitter_ms
      FROM (
        SELECT timestamp, session_id, unnest(CAST(json_extract(payload, '$.report_blocks') AS JSON[])) AS block
        FROM hep_proto_5_default
        WHERE ${window} AND json_valid(payload)
      )'';

  # Places rows of { h; widgets; } top to bottom on Homer's 12-column grid, each row's widgets
  # left to right by their w.
  layout =
    rows:
    (lib.foldl'
      (acc: row: {
        y = acc.y + row.h;
        widgets =
          acc.widgets
          ++ (lib.foldl'
            (rowAcc: widget: {
              x = rowAcc.x + widget.w;
              widgets = rowAcc.widgets ++ [
                (
                  widget
                  // {
                    inherit (rowAcc) x;
                    inherit (acc) y;
                    inherit (row) h;
                  }
                )
              ];
            })
            {
              x = 0;
              widgets = [ ];
            }
            row.widgets
          ).widgets;
      })
      {
        y = 0;
        widgets = [ ];
      }
      rows
    ).widgets;

  dashboard =
    {
      id,
      name,
      weight,
      rows,
    }:
    {
      inherit id name weight;
      param = id;
      shared = true;
      config = {
        columns = 12;
        grid_type = "fit";
        locked = true;
      };
      widgets = layout rows;
    };

  note = id: w: title: text: {
    inherit id w title;
    type = "note";
    config = { inherit text; };
  };
  clock = id: w: {
    inherit id w;
    type = "clock";
    title = "Clock";
    config.timeZones = [
      "UTC"
      "America/New_York"
    ];
  };
  search = id: w: title: preset: target: {
    inherit id w title;
    type = "search";
    config = {
      inherit preset;
      targetWidget = target;
    };
  };
  results = id: w: title: {
    inherit id w title;
    type = "results";
  };
  # A SQL panel that fills the results widget target when its Run button is clicked.
  query = id: w: title: target: sql: {
    inherit id w title;
    type = "smart_input";
    config = {
      inherit sql;
      targetWidget = target;
      limit = 500;
    };
  };
  # A time series from SQL that returns ts, a series name column, and a value column.
  chart =
    {
      id,
      w,
      title,
      sql,
      series ? "",
      value,
      yMode ? "sum",
      yLabel ? "",
      chartType ? "line",
      bucketMs ? 60000,
    }:
    {
      inherit id w title;
      type = "data_chart";
      config = {
        inherit
          sql
          yMode
          yLabel
          chartType
          bucketMs
          ;
        xField = "ts";
        yField = value;
        seriesField = series;
        autoRefreshSec = 60;
      };
    };

  triage = dashboard {
    id = "pbx-triage";
    name = "Call triage";
    weight = 1;
    rows = [
      {
        h = 5;
        widgets = [
          (note "how-to" 9 "How to triage a call" ''
            1. Find the call: search by caller or callee number, Call-ID, or time below. The SQL panel at the bottom lists recent calls that failed.
            2. Click a Call-ID (session_id) to open its ladder diagram, every SIP message, and RTCP quality.
            3. Capture agent (node) 1 is Kamailio, 2 is FreeSWITCH, 3 is RTPEngine. Phones and carriers reach Kamailio on 5060; Kamailio and FreeSWITCH talk on 5070 and 5080.
            4. Feature and PSTN calls have two Call-IDs: the phone's leg into FreeSWITCH and FreeSWITCH's leg out. Search the caller's number to find both.
            5. For service health and saturation, see PBX / Operations Overview in Grafana. FreeSWITCH logs are in UTC.
          '')
          (clock "clock" 3)
        ];
      }
      {
        h = 14;
        widgets = [
          (search "search" 3 "SIP call search" "sip_call" "calls")
          (results "calls" 9 "Calls")
        ];
      }
      {
        h = 12;
        widgets = [
          (query "failed-query" 3 "Failed calls, last hour (click Run)" "failed" ''
            WITH dialogs AS (
              ${dialogs lastHour}
            )
            SELECT started, caller, callee, final_code AS code, final_reason AS reason, failed_at, session_id
            FROM dialogs
            WHERE started IS NOT NULL AND NOT answered AND coalesce(final_code, ''') <> '487'
            ORDER BY started DESC
            LIMIT 500
          '')
          (results "failed" 9 "Failed calls (excludes cancelled)")
        ];
      }
    ];
  };

  outcomes = dashboard {
    id = "pbx-call-outcomes";
    name = "Call outcomes";
    weight = 2;
    rows = [
      {
        h = 6;
        widgets = [
          (chart {
            id = "outcomes";
            w = 12;
            title = "New dialogs per minute by outcome";
            series = "outcome";
            value = "dialogs";
            sql = ''
              WITH dialogs AS (
                ${dialogs range}
              )
              SELECT
                time_bucket(INTERVAL '1 minute', started) AS ts,
                CASE
                  WHEN answered THEN 'answered'
                  WHEN final_code IN ('486', '600') THEN 'busy'
                  WHEN final_code = '487' THEN 'cancelled'
                  WHEN final_code IN ('408', '480') THEN 'no answer'
                  WHEN final_code IN ('404', '484', '604') THEN 'not found'
                  WHEN final_code IN ('403', '603') THEN 'declined'
                  WHEN final_code LIKE '5%' THEN 'server error'
                  WHEN final_code IS NULL THEN 'no final reply'
                  ELSE 'other failure'
                END AS outcome,
                count(*) AS dialogs
              FROM dialogs
              WHERE started IS NOT NULL
              GROUP BY ALL
              ORDER BY ts
            '';
          })
        ];
      }
      {
        h = 6;
        widgets = [
          (chart {
            id = "failure-codes";
            w = 6;
            title = "Failed dialogs per minute by reply";
            series = "reply";
            value = "dialogs";
            sql = ''
              SELECT
                time_bucket(INTERVAL '1 minute', timestamp) AS ts,
                response_code || ' ' || coalesce(data_extra->>'response_reason', ''') AS reply,
                count(DISTINCT session_id) AS dialogs
              FROM hep_proto_1_call
              WHERE node_id = '1' AND cseq_method = 'INVITE' AND response_code >= '400'
                AND response_code NOT IN ('401', '407', '487') AND ${range}
              GROUP BY ALL
              ORDER BY ts
            '';
          })
          (chart {
            id = "failure-origin";
            w = 6;
            title = "Failures by the hop that sent them (excludes auth, busy, cancel, decline)";
            series = "failure";
            value = "dialogs";
            sql = ''
              WITH failures AS (
                SELECT
                  session_id,
                  response_code,
                  min(timestamp) AS ts,
                  arg_min(${origin "src_ip" "src_port"}, timestamp) AS sender
                FROM hep_proto_1_call
                WHERE node_id = '1' AND cseq_method = 'INVITE' AND response_code >= '400'
                  AND response_code NOT IN (${routine}) AND ${range}
                GROUP BY session_id, response_code
              )
              SELECT time_bucket(INTERVAL '1 minute', ts) AS ts, sender || ' ' || response_code AS failure, count(*) AS dialogs
              FROM failures
              GROUP BY ALL
              ORDER BY ts
            '';
          })
        ];
      }
      {
        h = 6;
        widgets = [
          # Homer rejects SQL with comments. Re-INVITEs inside an answered call carry a To tag, so
          # the HAVING clause leaves them out.
          (chart {
            id = "setup-time";
            w = 12;
            title = "Call setup time at the edge: INVITE to ringing or answer (ms)";
            series = "quantile";
            value = "ms";
            yMode = "avg";
            yLabel = "ms";
            sql = ''
              WITH attempts AS (
                SELECT
                  min(timestamp) FILTER (WHERE method = 'INVITE') AS sent,
                  min(timestamp) FILTER (WHERE response_code BETWEEN '180' AND '299') AS alerted
                FROM hep_proto_1_call
                WHERE node_id = '1' AND cseq_method = 'INVITE' AND ${range}
                GROUP BY session_id, data_extra->>'cseq'
                HAVING NOT bool_or(method = 'INVITE' AND (data_extra->>'to_tag') IS NOT NULL)
              ),
              setup AS (
                SELECT time_bucket(INTERVAL '1 minute', sent) AS ts, date_diff('millisecond', sent, alerted) AS ms
                FROM attempts
                WHERE sent IS NOT NULL AND alerted IS NOT NULL
              )
              SELECT ts, 'p50' AS quantile, quantile_cont(ms, 0.5) AS ms FROM setup GROUP BY ts
              UNION ALL SELECT ts, 'p95', quantile_cont(ms, 0.95) FROM setup GROUP BY ts
              UNION ALL SELECT ts, 'max', max(ms) FROM setup GROUP BY ts
              ORDER BY ts
            '';
          })
        ];
      }
      {
        h = 10;
        widgets = [
          (query "destinations-query" 3 "Failing destinations, last hour (click Run)" "destinations" ''
            WITH dialogs AS (
              ${dialogs lastHour}
            )
            SELECT
              callee,
              count(*) AS attempts,
              count(*) FILTER (WHERE NOT answered) AS failed,
              round(100 * count(*) FILTER (WHERE NOT answered) / count(*)) AS failed_pct,
              string_agg(DISTINCT final_code || ' ' || final_reason, ', ') FILTER (WHERE NOT answered) AS replies,
              max(started) FILTER (WHERE NOT answered) AS last_failure
            FROM dialogs
            WHERE started IS NOT NULL AND coalesce(final_code, ''') <> '487'
            GROUP BY callee
            HAVING count(*) FILTER (WHERE NOT answered) > 0
            ORDER BY failed DESC
            LIMIT 100
          '')
          (results "destinations" 9 "Failing destinations (excludes cancelled)")
        ];
      }
    ];
  };

  registrations = dashboard {
    id = "pbx-registrations";
    name = "Registrations";
    weight = 3;
    rows = [
      {
        h = 6;
        widgets = [
          (chart {
            id = "replies";
            w = 6;
            title = "REGISTER replies per minute (excludes auth challenges)";
            series = "reply";
            value = "replies";
            sql = ''
              SELECT
                time_bucket(INTERVAL '1 minute', timestamp) AS ts,
                response_code || ' ' || coalesce(data_extra->>'response_reason', ''') AS reply,
                count(*) AS replies
              FROM hep_proto_1_registration
              WHERE node_id = '1' AND response_code >= '200' AND response_code NOT IN ('401', '407') AND ${range}
              GROUP BY ALL
              ORDER BY ts
            '';
          })
          (chart {
            id = "devices";
            w = 6;
            title = "Devices registered per 5 minutes (distinct AORs answered 200 OK)";
            value = "devices";
            chartType = "area";
            bucketMs = 300000;
            sql = ''
              SELECT time_bucket(INTERVAL '5 minutes', timestamp) AS ts, count(DISTINCT aor) AS devices
              FROM hep_proto_1_registration
              WHERE node_id = '1' AND response_code = '200' AND ${range}
              GROUP BY ts
              ORDER BY ts
            '';
          })
        ];
      }
      {
        h = 12;
        widgets = [
          (search "search" 3 "SIP registration search" "sip_registration" "registrations")
          (results "registrations" 9 "Registrations")
        ];
      }
      {
        h = 10;
        widgets = [
          (query "failing-query" 3 "Failing devices, last hour (click Run)" "failing" ''
            SELECT
              aor,
              count(*) FILTER (WHERE response_code >= '300' AND response_code NOT IN ('401', '407')) AS failures,
              count(*) FILTER (WHERE response_code = '200') AS successes,
              string_agg(DISTINCT response_code || ' ' || (data_extra->>'response_reason'), ', ')
                FILTER (WHERE response_code >= '300' AND response_code NOT IN ('401', '407')) AS replies,
              arg_max(src_ip, timestamp) FILTER (WHERE method = 'REGISTER') AS device_ip,
              arg_max(user_agent, timestamp) FILTER (WHERE method = 'REGISTER') AS user_agent,
              max(timestamp) FILTER (WHERE response_code >= '300' AND response_code NOT IN ('401', '407')) AS last_failure
            FROM hep_proto_1_registration
            WHERE node_id = '1' AND ${lastHour}
            GROUP BY aor
            HAVING failures > 0
            ORDER BY failures DESC
            LIMIT 100
          '')
          (results "failing" 9 "Failing devices")
        ];
      }
    ];
  };

  media = dashboard {
    id = "pbx-media";
    name = "Media quality";
    weight = 4;
    rows = [
      {
        h = 6;
        widgets = [
          (chart {
            id = "loss";
            w = 6;
            title = "RTCP packet loss per report (%)";
            series = "quantile";
            value = "loss";
            yMode = "avg";
            yLabel = "%";
            sql = ''
              WITH blocks AS (
                ${rtcpBlocks range}
              )
              SELECT time_bucket(INTERVAL '1 minute', timestamp) AS ts, 'mean' AS quantile, avg(loss_pct) AS loss FROM blocks GROUP BY ALL
              UNION ALL SELECT time_bucket(INTERVAL '1 minute', timestamp), 'p95', quantile_cont(loss_pct, 0.95) FROM blocks GROUP BY ALL
              ORDER BY ts
            '';
          })
          (chart {
            id = "jitter";
            w = 6;
            title = "RTCP interarrival jitter (ms, 8 kHz codecs)";
            series = "quantile";
            value = "jitter";
            yMode = "avg";
            yLabel = "ms";
            sql = ''
              WITH blocks AS (
                ${rtcpBlocks range}
              )
              SELECT time_bucket(INTERVAL '1 minute', timestamp) AS ts, 'p50' AS quantile, quantile_cont(jitter_ms, 0.5) AS jitter FROM blocks GROUP BY ALL
              UNION ALL SELECT time_bucket(INTERVAL '1 minute', timestamp), 'p95', quantile_cont(jitter_ms, 0.95) FROM blocks GROUP BY ALL
              ORDER BY ts
            '';
          })
        ];
      }
      {
        h = 6;
        widgets = [
          (chart {
            id = "degraded";
            w = 12;
            title = "Calls reporting RTCP per minute, and those with a report above 5% loss or 30 ms jitter";
            series = "calls";
            value = "count";
            sql = ''
              WITH blocks AS (
                ${rtcpBlocks range}
              )
              SELECT time_bucket(INTERVAL '1 minute', timestamp) AS ts, 'reporting' AS calls, count(DISTINCT session_id) AS count FROM blocks GROUP BY ALL
              UNION ALL
              SELECT time_bucket(INTERVAL '1 minute', timestamp), 'degraded', count(DISTINCT session_id) FROM blocks
              WHERE loss_pct > 5 OR jitter_ms > 30
              GROUP BY ALL
              ORDER BY ts
            '';
          })
        ];
      }
      {
        h = 12;
        widgets = [
          (query "worst-query" 3 "Worst calls by loss, last hour (click Run)" "worst" ''
            WITH blocks AS (
              ${rtcpBlocks lastHour}
            )
            SELECT
              session_id,
              count(*) AS reports,
              round(avg(loss_pct), 1) AS mean_loss_pct,
              round(max(loss_pct), 1) AS max_loss_pct,
              round(quantile_cont(jitter_ms, 0.95)) AS p95_jitter_ms,
              min(timestamp) AS first_report,
              max(timestamp) AS last_report
            FROM blocks
            GROUP BY session_id
            ORDER BY mean_loss_pct DESC, p95_jitter_ms DESC
            LIMIT 100
          '')
          (results "worst" 9 "Worst calls")
        ];
      }
    ];
  };

  capture = dashboard {
    id = "pbx-capture";
    name = "Capture health";
    weight = 5;
    rows = [
      {
        h = 6;
        widgets = [
          (chart {
            id = "agents";
            w = 12;
            title = "HEP messages per minute by capture agent (a gap means that agent stopped sending)";
            series = "agent";
            value = "messages";
            sql = ''
              SELECT
                time_bucket(INTERVAL '1 minute', timestamp) AS ts,
                CASE node_id WHEN '1' THEN 'kamailio' WHEN '2' THEN 'freeswitch' WHEN '3' THEN 'rtpengine' ELSE 'agent ' || node_id END AS agent,
                count(*) AS messages
              FROM (
                SELECT timestamp, node_id FROM hep_proto_1_call WHERE ${range}
                UNION ALL SELECT timestamp, node_id FROM hep_proto_1_registration WHERE ${range}
                UNION ALL SELECT timestamp, node_id FROM hep_proto_1_default WHERE ${range}
                UNION ALL SELECT timestamp, node_id FROM hep_proto_5_default WHERE ${range}
              )
              GROUP BY ALL
              ORDER BY ts
            '';
          })
        ];
      }
      {
        h = 6;
        widgets = [
          (chart {
            id = "methods";
            w = 6;
            title = "SIP requests per minute by method";
            series = "method";
            value = "requests";
            sql = ''
              SELECT time_bucket(INTERVAL '1 minute', timestamp) AS ts, method, count(*) AS requests
              FROM (
                SELECT timestamp, method FROM hep_proto_1_call WHERE node_id = '1' AND response_code = ''' AND ${range}
                UNION ALL SELECT timestamp, method FROM hep_proto_1_registration WHERE node_id = '1' AND response_code = ''' AND ${range}
                UNION ALL SELECT timestamp, method FROM hep_proto_1_default WHERE node_id = '1' AND response_code = ''' AND ${range}
              )
              GROUP BY ALL
              ORDER BY ts
            '';
          })
          (chart {
            id = "retransmissions";
            w = 6;
            title = "INVITE retransmissions per minute by sender (the next hop was slow or lost it)";
            series = "sender";
            value = "retransmissions";
            sql = ''
              WITH copies AS (
                SELECT min(timestamp) AS ts, any_value(${origin "src_ip" "src_port"}) AS sender, count(*) AS n
                FROM hep_proto_1_call
                WHERE node_id = '1' AND method = 'INVITE' AND ${range}
                GROUP BY session_id, data_extra->>'cseq', src_ip, src_port, dst_ip, dst_port
                HAVING count(*) > 1
              )
              SELECT time_bucket(INTERVAL '1 minute', ts) AS ts, sender, sum(n - 1) AS retransmissions
              FROM copies
              GROUP BY ALL
              ORDER BY ts
            '';
          })
        ];
      }
    ];
  };
in
[
  triage
  outcomes
  registrations
  media
  capture
]
