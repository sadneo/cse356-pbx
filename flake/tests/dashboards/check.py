"""Check a Grafana dashboard's queries against metric names and labels seen in scrapes.

Usage: check.py <dashboard.json> <kamailio.cfg> <rules-out.json> <scrape fixtures (.prom)...>

Exits non-zero when a query references an unknown metric, an unknown label, a label value no
fixture series has, or an unset variable, or when the tcp_max_connections variable differs from
kamailio.cfg. Writes every query as a recording rule so the caller can parse them with vmalert.
"""

import json
import re
import sys
from collections import defaultdict

KEYWORDS = {
    "by", "without", "on", "ignoring", "group_left", "group_right", "bool", "offset",
    "and", "or", "unless", "inf", "nan",
}
# vmagent adds these to every scraped series; exporter fixtures do not carry them.
TARGET_LABELS = {"instance", "job", "namespace", "pod", "container", "endpoint", "service"}
STRING = r'"(?:[^"\\]|\\.)*"'
MATCHER = re.compile(rf"(\w+)\s*(=~|!~|!=|=)\s*({STRING})")


def metric_names(expr):
    expr = re.sub(STRING, '""', expr)
    expr = re.sub(r"\{[^}]*\}", "", expr)
    expr = re.sub(r"\[[^\]]*\]", "", expr)
    expr = re.sub(r"\b(by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)", "", expr)
    names = re.findall(r"(?<![\w.])([a-zA-Z_:][\w:]*)\b(?!\s*\()", expr)
    return {name for name in names if name.lower() not in KEYWORDS}


def selectors(expr):
    for name, body in re.findall(rf"([a-zA-Z_:][\w:]*)\s*\{{((?:{STRING}|[^}}\"])*)\}}", expr):
        for label, op, value in MATCHER.findall(body):
            yield name, label, op, json.loads(value)


def label_errors(expr, labels):
    for name, label, op, value in selectors(expr):
        if name not in labels:
            continue
        values = labels[name].get(label)
        if values is None:
            if label not in TARGET_LABELS:
                yield f"{name} has no label {label}"
        elif op == "=" and value not in values:
            yield f"{name}{{{label}={value!r}}} matches no series"
        elif op == "=~" and not any(re.fullmatch(value, v) for v in values):
            yield f"{name}{{{label}=~{value!r}}} matches no series"


def parse_line(line):
    name, _, rest = line.partition("{")
    if not rest:
        return line.split()[0], {}
    body = rest[: rest.rindex("}")]
    return name, {label: json.loads(value) for label, _, value in MATCHER.findall(body)}


def load(paths):
    labels = defaultdict(lambda: defaultdict(set))
    for path in paths:
        for line in open(path):
            if line.strip() and not line.startswith("#"):
                name, pairs = parse_line(line.strip())
                labels[name]
                for label, value in pairs.items():
                    labels[name][label].add(value)
    return labels


_labels = defaultdict(lambda: defaultdict(set))
_labels["b"]["resource"] = {"memory"}
assert metric_names(
    'sum by (pod) (rate(a_total{x="}"}[5m])) / on(pod) group_left(node) b * 1e3 > bool 2'
) == {"a_total", "b"}
assert list(selectors('b{resource="memory",pod=~"s-.*"} + c')) == [
    ("b", "resource", "=", "memory"), ("b", "pod", "=~", "s-.*")
]
assert not list(label_errors('b{resource="memory",pod="x"}', _labels))
assert len(list(label_errors('b{resource="cpu",resorce="memory"}', _labels))) == 2
assert parse_line('m{a="x",b="y\\"z"} 1') == ("m", {"a": "x", "b": 'y"z'})


def panels(items):
    for panel in items:
        yield panel
        yield from panels(panel.get("panels", []))


dashboard_path, cfg_path, rules_path, *fixtures = sys.argv[1:]
dashboard = json.load(open(dashboard_path))
labels = load(fixtures)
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
        for name in sorted(metric_names(expr) - labels.keys()):
            errors.append(f"{title}: unknown metric {name}")
        errors.extend(f"{title}: {error}" for error in label_errors(expr, labels))
        exprs.append(expr)

if not exprs:
    errors.append("no queries found")
for error in errors:
    print(error, file=sys.stderr)

rules = [{"record": f"dashboard:query{i}", "expr": expr} for i, expr in enumerate(exprs)]
json.dump({"groups": [{"name": "dashboard", "rules": rules}]}, open(rules_path, "w"))
sys.exit(1 if errors else 0)
