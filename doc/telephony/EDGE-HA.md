# Replicated SIP edge rollout

One-time steps for moving production from the single `kamailio-1` pod to the replicated edge
described in [DESIGN.md](DESIGN.md#sip-edge). Delete this file once they are done.

## Rollout

Already in place: the VIP port exists and is an allowed address pair on all four hosts' ports;
the `default` security group allows all traffic between members (VRRP and DMQ included); `tele`
allows SIP and RTP 20000-29999.

1. Add the `tele` security group to `cluster-4`'s port.
2. Promote a release that includes this Telephony dialplan, and deploy it with the Nix
   configuration in one step: the new dialplan dials `${pbx_kamailio}`, which only the new
   FreeSWITCH defines, and the old dialplan dials loopback, where the new FreeSWITCH has no
   Kamailio.
3. Remove kube-vip, which holds `10.0.0.100` on one node and would contend with keepalived:
   delete `/var/lib/rancher/k3s/server/manifests/15-pbx-ingress-vip.yaml` on the coordinator, then
   `kubectl delete -n kube-system addon/15-pbx-ingress-vip daemonset/pbx-kube-vip service/traefik-vip serviceaccount/pbx-kube-vip role/pbx-kube-vip rolebinding/pbx-kube-vip`.
   Web traffic through the VIP stops until keepalived holds it.
4. Deploy `cluster-4`, then `cluster-1`. If k3s leaves the old edge running, delete it
   (`kubectl delete deployment/kamailio-1 service/kamailio-1 -n pbx`); it holds the SIP host ports
   on `cluster-1`. The new edge pod on `cluster-1` mounts the old spool path and uploads anything
   left in it.
5. Confirm exactly one edge node holds the VIP (`ip -br -4 addr show ens3`) and that the floating
   IP points at the `kube-vip-ingress` port.
6. Verify registration, direct calls, a FreeSWITCH feature call, and a failover by stopping
   keepalived on the active node: phones registered before the failover must still ring, and a
   call set up before it must hang up cleanly and produce one call record.

## Open questions

- Whether RTPEngine binds the virtual address on the standby; `ip_nonlocal_bind` should allow it.
- Whether the k3s ingress (servicelb) DNAT matches traffic to the VIP; check `curl` against the
  VIP from another node before relying on it.
