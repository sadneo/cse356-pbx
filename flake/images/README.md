# Container images

Image definitions live here. Static service configuration travels with its image.
Deployment-specific settings and secrets are supplied at runtime.

## Node applications

[node.nix](node.nix) packages an application with Node.js and CA certificates. The application is
available at `/app`, and the default command runs `/app/main.mjs` as UID/GID 1000. Images support
a read-only root filesystem. The image definition supplies production environment defaults;
application-specific settings and secrets come from the deployment.

[services/catalog.json](../../services/catalog.json) drives the application image exports and
release inventory. For a catalog package named `example`, build its image with:

```sh
nix build .#example-image --no-link
```

[services.nix](../nixos/platform/services.nix) defines Kubernetes commands, environment variables,
security settings, and probes. Database services run the same image with `--migrate` in an init
container. See the [service guide](../../doc/add-service.md) for workspace and catalog registration.

## FreeSWITCH

[freeswitch/](freeswitch/README.md) contains the image definition, bundled XML, startup environment,
storage requirements, and container checks. It is built separately from the application release
catalog and runs as its own Deployment beside the SIP edge.

## SIP edge and media relay

[kamailio/](kamailio/default.nix) supplies registration, call routing, and PSTN vendor access.
[rtpengine/](rtpengine/default.nix) supplies the userspace media relay with matching codecs.
Both images run as unprivileged containers on the host network: Kamailio on the edge nodes and
RTPEngine on every media node; the
[platform module](../nixos/platform/sip-edge.nix) defines placement, addresses, secrets, probes,
and firewall ports. See the [telephony design](../../doc/telephony/DESIGN.md) for configuration,
protocol verification, deployment prerequisites, and transport limits.

## Homer provisioner

[homer-provisioner/](homer-provisioner/default.nix) applies the Homer dashboards and IP aliases
from a mounted directory through Homer's API, and again whenever the files change. It runs as a
sidecar in the Homer pod and is preloaded on every node; the
[Homer module](../nixos/platform/homer.nix) supplies its account and files.
