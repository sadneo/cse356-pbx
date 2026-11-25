# Builders shared by the Grafana dashboards. Queries run against VictoriaMetrics, which accepts
# PromQL and MetricsQL.
{ lib }:

let
  datasource = {
    type = "prometheus";
    uid = "VictoriaMetrics";
  };

  target = expr: legendFormat: { inherit datasource expr legendFormat; };
  withRefIds = lib.imap0 (i: t: t // { refId = builtins.substring i 1 "ABCDEFGHIJ"; });

  # thresholds "green" [ "orange" 0.7 "red" 0.9 ]: the base color, then color/value pairs.
  thresholds = base: pairs: {
    mode = "absolute";
    steps = [
      {
        color = base;
        value = null;
      }
    ]
    ++ lib.genList (i: {
      color = builtins.elemAt pairs (2 * i);
      value = builtins.elemAt pairs (2 * i + 1);
    }) (builtins.length pairs / 2);
  };
  plain = thresholds "blue" [ ];
  usage = thresholds "green" [
    "orange"
    0.7
    "red"
    0.9
  ];

  section = title: {
    h = 1;
    panels = [
      {
        type = "row";
        inherit title;
        collapsed = false;
        panels = [ ];
        w = 24;
      }
    ];
  };

  stat =
    {
      title,
      expr,
      unit ? "short",
      description ? null,
      steps ? plain,
      decimals ? null,
      w ? 4,
    }:
    {
      type = "stat";
      inherit title datasource w;
      targets = withRefIds [ (target expr "") ];
      fieldConfig.defaults = {
        inherit unit;
        thresholds = steps;
        color.mode = "thresholds";
      }
      // lib.optionalAttrs (decimals != null) { inherit decimals; };
      options = {
        reduceOptions.calcs = [ "lastNotNull" ];
        colorMode = "background";
        graphMode = "area";
      };
    }
    // lib.optionalAttrs (description != null) { inherit description; };

  timeseries =
    {
      title,
      targets,
      unit ? "short",
      description ? null,
      stacked ? false,
      w ? 12,
    }:
    {
      type = "timeseries";
      inherit title datasource w;
      targets = withRefIds targets;
      fieldConfig.defaults = {
        inherit unit;
        custom = {
          fillOpacity = 10;
          showPoints = "never";
        }
        // lib.optionalAttrs stacked {
          stacking = {
            mode = "normal";
            group = "A";
          };
        };
      };
      options = {
        legend = {
          displayMode = "table";
          placement = "right";
          calcs = [
            "lastNotNull"
            "max"
          ];
        };
        tooltip = {
          mode = "multi";
          sort = "desc";
        };
      };
    }
    // lib.optionalAttrs (description != null) { inherit description; };

  # Places a row of panels of height h left to right from (x, y). An entry { w; stack = [ row ... ]; }
  # splits its width into rows of equal height, each laid out the same way.
  place =
    x: y: h: entries:
    (lib.foldl'
      (acc: entry: {
        x = acc.x + entry.w;
        panels =
          acc.panels
          ++ (
            if entry ? stack then
              let
                sub = h / builtins.length entry.stack;
              in
              lib.concatLists (lib.imap0 (i: row: place acc.x (y + i * sub) sub row) entry.stack)
            else
              [
                (
                  removeAttrs entry [ "w" ]
                  // {
                    gridPos = {
                      inherit (acc) x;
                      inherit (entry) w;
                      inherit y h;
                    };
                  }
                )
              ]
          );
      })
      {
        inherit x;
        panels = [ ];
      }
      entries
    ).panels;

  # Stacks rows of { h; panels; } top to bottom and numbers the panels.
  layout =
    rows:
    lib.imap0 (id: panel: panel // { id = id + 1; }) (
      (lib.foldl'
        (acc: row: {
          y = acc.y + row.h;
          panels = acc.panels ++ place 0 acc.y row.h row.panels;
        })
        {
          y = 0;
          panels = [ ];
        }
        rows
      ).panels
    );
in
{
  inherit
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
}
