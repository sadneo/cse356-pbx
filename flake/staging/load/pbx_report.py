"""Adds SIP edge and FreeSWITCH metrics from VictoriaMetrics to a pbx-load summary.

Runs on staging-build inside a slot. Writes /srv/pbx-results/<job>/<run start>.json and prints
VALID, or INVALID: <reasons> and exits 1.
"""

import argparse
import datetime
import json
import os
import pathlib
import subprocess
import sys
import urllib.parse

import guard

# VictoriaMetrics is read through this node's kubectl, by the API server's service proxy.
METRICS_HOST = "staging-2"
DEPLOYED = pathlib.Path("/run/pbx-staging.deployed")
RESULTS = pathlib.Path("/srv/pbx-results")
STEP = 15
SIPP_CPU_LIMIT = 80
CONTAINERS = 'namespace="pbx", container=~"kamailio|rtpengine|freeswitch"'
# Names pinned by checks.kamailio-vm and checks.feature-calls-vm.
PEAKS = {
    "kamailio_shm_used_bytes": "kamailio_shmem_used_size",
    "kamailio_shm_total_bytes": "kamailio_shmem_total_size",
    "kamailio_tcp_connections": "kamailio_tcp_current_opened_connections",
    "kamailio_contacts": "kamailio_usrloc_location_contacts",
    "rtpengine_sessions": 'rtpengine_sessions{type="own"}',
    "freeswitch_sessions": "freeswitch_current_sessions",
    "container_cpu_cores": f"rate(container_cpu_usage_seconds_total{{{CONTAINERS}}}[1m])",
    "container_memory_bytes": f"container_memory_working_set_bytes{{{CONTAINERS}}}",
}
RESTARTS = f"kube_pod_container_status_restarts_total{{{CONTAINERS}}}"
NODES = {ip: name for name, ip in guard.HOSTS.items() if name.startswith("staging-")}

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--run", required=True, help="pbx-load's JSON summary")
parser.add_argument("--job", required=True)
parser.add_argument("--declared-restart", action="store_true",
                    help="the run restarts a container on purpose")
args = parser.parse_args()
run = json.loads(pathlib.Path(args.run).read_text())
start, end = run["started"], run["ended"] + 2 * STEP


def query_range(expr):
    parameters = urllib.parse.urlencode({"query": expr, "start": start, "end": end, "step": STEP})
    command = (
        "service=$(k3s kubectl -n pbx get service -l app.kubernetes.io/name=vmsingle "
        "-o jsonpath='{.items[0].metadata.name}') && k3s kubectl get --raw "
        f'"/api/v1/namespaces/pbx/services/$service:8428/proxy/api/v1/query_range?{parameters}"'
    )
    output = subprocess.run(["pbx-run-on", METRICS_HOST, command], check=True,
                            capture_output=True, text=True, timeout=60).stdout
    return json.loads(output)["data"]["result"]


def node(labels):
    address = labels.get("instance", "").rsplit(":", 1)[0]
    return labels.get("node") or NODES.get(address, address)


peaks = {}
for name, expr in PEAKS.items():
    for series in query_range(expr):
        labels = series["metric"]
        key = node(labels) + (f"/{labels['container']}" if "container" in labels else "")
        peak = max(float(value) for _, value in series["values"])
        peaks.setdefault(name, {})[key] = max(peak, peaks.get(name, {}).get(key, peak))

restarts = {}
for series in query_range(RESTARTS):
    labels, values = series["metric"], series["values"]
    # A pod that first appears inside the window replaced one that went away.
    count = float(values[-1][1]) - float(values[0][1]) + (values[0][0] > start + 2 * STEP)
    if count:
        restarts[f"{labels.get('pod')}/{labels.get('container')}"] = count

reasons = []
commit = os.environ.get("PBX_SLOT_COMMIT")
deployed = DEPLOYED.read_text().strip() if DEPLOYED.exists() else ""
if not deployed or deployed.split()[0] != commit:
    reasons.append(f"deployed '{deployed}' is not the slot commit {commit}")
elif DEPLOYED.stat().st_mtime > run["started"]:
    reasons.append("staging was redeployed during the run")
if run["sipp_cpu_max"] > SIPP_CPU_LIMIT:
    reasons.append(f"SIPp CPU {run['sipp_cpu_max']}% is above {SIPP_CPU_LIMIT}%")
if restarts and not args.declared_restart:
    reasons.append("containers restarted: " + ", ".join(sorted(restarts)))
edges = sorted(peaks.get("kamailio_tcp_connections", {}))
if not edges:
    reasons.append("no Kamailio metrics in the run window")

differences = ["local-path storage instead of Cinder"]
if len(edges) == 1:
    differences.append(f"one SIP edge ({edges[0]})")
if set(edges) & set(peaks.get("freeswitch_sessions", {})):
    differences.append("FreeSWITCH runs on the SIP edge node")
if guard.HOSTS.get(run["target"]) in NODES:
    differences.append(f"no virtual address: the run targeted {NODES[guard.HOSTS[run['target']]]}")

started = datetime.datetime.fromtimestamp(run["started"], datetime.timezone.utc)
result = RESULTS / args.job / f"{started:%Y%m%dT%H%M%SZ}.json"
result.parent.mkdir(parents=True, exist_ok=True)
result.write_text(json.dumps({
    "job": args.job,
    "valid": not reasons,
    "reasons": reasons,
    "commit": commit,
    "deployed": deployed,
    "window": {"start": start, "end": end},
    "edge_nodes": edges,
    "staging_differences": differences,
    "peaks": peaks,
    "restarts": restarts,
    "run": run,
}, indent=2) + "\n")
print(result)
print("INVALID: " + "; ".join(reasons) if reasons else "VALID")
sys.exit(1 if reasons else 0)
