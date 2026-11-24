"""Check a Grafana dashboard's queries against metric names seen in real scrapes.

Usage: check.py <dashboard.json> <kamailio.cfg> <rules-out.json> <known-names files...>

Exits non-zero when a query references an unknown metric or an unset variable, or when the
tcp_max_connections variable differs from kamailio.cfg. Writes every query as a recording rule so
the caller can parse them with vmalert.
"""

import json
import re
import sys

KEYWORDS = {
    "by", "without", "on", "ignoring", "group_left", "group_right", "bool", "offset",
    "and", "or", "unless", "inf", "nan",
}


def metric_names(expr):
    expr = re.sub(r'"(?:[^"\\]|\\.)*"', '""', expr)
    expr = re.sub(r"\{[^}]*\}", "", expr)
    expr = re.sub(r"\[[^\]]*\]", "", expr)
    expr = re.sub(r"\b(by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)", "", expr)
    names = re.findall(r"(?<![\w.])([a-zA-Z_:][\w:]*)\b(?!\s*\()", expr)
    return {name for name in names if name.lower() not in KEYWORDS}


assert metric_names(
    'sum by (pod) (rate(a_total{x="}"}[5m])) / on(pod) group_left(node) b * 1e3 > bool 2'
) == {"a_total", "b"}


def panels(items):
    for panel in items:
        yield panel
        yield from panels(panel.get("panels", []))


def known(path):
    with open(path) as f:
        if path.endswith(".prom"):
            return {re.split(r"[{ ]", line, maxsplit=1)[0] for line in f if line.strip() and not line.startswith("#")}
        return {line.strip() for line in f if line.strip() and not line.startswith("#")}


dashboard_path, cfg_path, rules_path, *name_files = sys.argv[1:]
dashboard = json.load(open(dashboard_path))
names = set().union(*map(known, name_files))
variables = {v["name"]: v["query"] for v in dashboard["templating"]["list"] if v["type"] == "constant"}
variables["__rate_interval"] = "1m"

configured = re.search(r"^tcp_max_connections=(\d+)", open(cfg_path).read(), re.M).group(1)
errors = []
if variables.get("tcp_max_connections") != configured:
    errors.append(f"tcp_max_connections variable is not {configured} (kamailio.cfg)")

exprs = []
for panel in panels(dashboard["panels"]):
    for target in panel.get("targets", []):
        expr = re.sub(r"\$\{?(\w+)\}?", lambda m: variables.get(m.group(1), m.group(0)), target["expr"])
        title = panel["title"]
        if "$" in expr:
            errors.append(f"{title}: unset variable in {expr}")
        for name in sorted(metric_names(expr) - names):
            errors.append(f"{title}: unknown metric {name}")
        exprs.append(expr)

if not exprs:
    errors.append("no queries found")
for error in errors:
    print(error, file=sys.stderr)

rules = [{"record": f"dashboard:query{i}", "expr": expr} for i, expr in enumerate(exprs)]
json.dump({"groups": [{"name": "dashboard", "rules": rules}]}, open(rules_path, "w"))
sys.exit(1 if errors else 0)
