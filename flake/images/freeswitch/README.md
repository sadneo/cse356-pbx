# FreeSWITCH image

[default.nix](default.nix) bundles the custom FreeSWITCH package and static XML from [conf/](conf/)
at `/etc/pbx-freeswitch`. Configuration changes produce a new image tag and take effect when the
container is replaced.

Run these commands from the repository root:

```sh
nix build .#freeswitch-image --no-link
nix build .#checks.x86_64-linux.freeswitch-entrypoint --no-link
nix build .#checks.x86_64-linux.freeswitch-vm --no-link -L
```

The VM test requires KVM. It checks startup with a read-only image, SIP readiness, custom modules,
event-socket authentication, and clean shutdown.

## Runtime settings

Startup requires `SIP_REALM`, `FS_SIP_IP`, `FS_XML_CURL_URL`, and either
`FS_EVENT_SOCKET_PASSWORD` or `FS_EVENT_SOCKET_PASSWORD_FILE`. Use the file option with a mounted
Kubernetes Secret. `FS_RTP_IP` defaults to `FS_SIP_IP`; `FS_EXTERNAL_SIP_IP` and
`FS_EXTERNAL_RTP_IP` default to their respective bind addresses. Set advertised addresses explicitly
when they differ.

[vars.xml](conf/vars.xml) uses FreeSWITCH's native `env-set` preprocessor to read environment
variables. The [shell entrypoint](entrypoint.sh) validates and XML-escapes values, applies address
defaults, and reads the optional password file. Runtime values must be printable ASCII without
dollar expressions because FreeSWITCH preprocesses XML before parsing it.

## Storage

The image runs as UID/GID 1000 and supports a read-only root filesystem. Supply writable mounts
owned by that user at `/run/freeswitch`, `/var/lib/freeswitch`, and `/var/log/freeswitch`, plus
`/tmp`. Treat FreeSWITCH's preprocessed XML and logs as sensitive. Choose persistent storage for
recordings or other state before deploying the media service.

## Connections

The [SIP profile](conf/sip_profiles/internal.xml) binds to the configured SIP address and advertises
the configured external addresses. SIP and RTP routing must reach the instance handling the call.
Ports and module settings are defined in [conf/](conf/).

The [event socket](conf/autoload_configs/event_socket.conf.xml) listens on loopback and requires
the supplied password. `fs_cli` can use it inside the container or from a process sharing its
network namespace. Access from a separate pod requires explicit listener, ACL, and network-policy
configuration.

[mod_xml_curl](conf/autoload_configs/xml_curl.conf.xml) makes outbound HTTP requests for directory
and dialplan XML. The telephony service exposes authenticated
[XML and CDR endpoints](../../../services/telephony/src/main.ts). Backend authentication and HTTP
CDR delivery still require integration; the image loads `mod_cdr_csv` for local CDR output.

This image is a separately tested artifact. The k3s platform deploys the HTTP/event services;
SIP/media workload discovery and replica lifecycle remain separate work.
