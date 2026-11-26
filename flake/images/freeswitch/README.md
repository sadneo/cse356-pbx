# FreeSWITCH image

[default.nix](default.nix) bundles the custom FreeSWITCH package and static XML from [conf/](conf/)
at `/etc/pbx-freeswitch`. Configuration changes produce a new image tag and take effect when the
container is replaced.

Run these commands from the repository root:

```sh
nix build .#freeswitch-image --no-link
nix build .#checks.x86_64-linux.freeswitch-entrypoint --no-link
nix build .#checks.x86_64-linux.feature-calls-vm --no-link -L
```

The VM test requires KVM. It runs the image behind Kamailio with the real Telephony and
Calls/media services and places calls through the dialplan, voicemail, and recording paths. It also
checks unprivileged read-only execution, bundled modules, event-socket authentication with an
XML-escaped password file, and clean shutdown.

## Runtime settings

Startup requires `SIP_REALM`, `FS_SIP_IP`, `FS_XML_CURL_URL`, an event-socket password, and an XML
callback password. Supply `FS_EVENT_SOCKET_PASSWORD` and `FS_XML_CURL_PASSWORD`, or their respective
`_FILE` variants pointing to mounted Secrets. Set the XML password to Telephony's `INTERNAL_TOKEN`
and the URL to its private `/internal/freeswitch/xml` endpoint.
The same password authenticates httapi voicemail requests and CDR posts. `FS_CDR_URL` defaults to
the `/cdr` endpoint next to the XML one. `FS_SOUND_PREFIX` is set by the image to its bundled 8 kHz
prompts, and `FS_MUSIC_DIR` is set to the bundled music files.
`FS_SIP_PORT` defaults to 5060. `FS_RTP_IP` defaults to `FS_SIP_IP`; `FS_EXTERNAL_SIP_IP` and
`FS_EXTERNAL_RTP_IP` default to their respective bind addresses. Set advertised addresses explicitly
when they differ. `FS_KAMAILIO_IP` defaults to `127.0.0.1` and `FS_TRUNK_TOKEN` to empty.

[vars.xml](conf/vars.xml) uses FreeSWITCH's native `env-set` preprocessor to read environment
variables. The [shell entrypoint](entrypoint.sh) validates and XML-escapes values, applies address
defaults, and reads password files. Runtime values must be printable ASCII without
dollar expressions because FreeSWITCH preprocesses XML before parsing it.

## Storage

The image runs as UID/GID 1000 and supports a read-only root filesystem. Supply writable mounts
owned by that user at `/run/freeswitch`, `/var/lib/freeswitch`, and `/var/log/freeswitch`, plus
`/tmp`. Treat FreeSWITCH's preprocessed XML and logs as sensitive.

`/var/spool/pbx` holds recordings, voicemail, and CDRs that could not be posted until Telephony's
spool uploader delivers them, so it must outlive the container. The entrypoint creates its
subdirectories.

## Connections

The [SIP profile](conf/sip_profiles/internal.xml) binds to the configured SIP address and advertises
the configured external addresses. SIP and RTP routing must reach the instance handling the call.
Ports and module settings are defined in [conf/](conf/).
Allow UDP 16384-19999 (RTP, set in [switch.conf.xml](conf/autoload_configs/switch.conf.xml))
between FreeSWITCH and its media peers. Calls from `FS_KAMAILIO_IP` skip digest authentication (the
`kamailio` ACL in [acl.conf.xml](conf/autoload_configs/acl.conf.xml)), and dialplans place legs
through Kamailio at `FS_KAMAILIO_IP:5070` with the `FS_TRUNK_TOKEN` header Kamailio requires before
trusting their business context. Plain PCMU RTP is verified in the VM; public NAT needs separate
tests. FreeSWITCH negotiates only PCMU/PCMA: RTPEngine converts other codecs before media reaches
it. RTPEngine offers FreeSWITCH its node's private address (its `priv` interface), so their RTP
stays off the floating-IP NAT path. The profile uses the soft RTP timer, so prompts keep their
cadence when a phone sends no RTP during silence.

The [event socket](conf/autoload_configs/event_socket.conf.xml) listens on loopback and requires
the supplied password. `fs_cli` can use it inside the container or from a process sharing its
network namespace. Access from a separate pod requires explicit listener, ACL, and network-policy
configuration.

[mod_xml_curl](conf/autoload_configs/xml_curl.conf.xml) fetches directory and dialplan XML using native HTTP Basic
authentication with username `freeswitch`. HTTPS callbacks verify the certificate and hostname;
plain HTTP belongs on a trusted private network. Telephony's
[XML endpoint](../../../services/telephony/src/main.ts) serves enabled projected SIP identities with
HA1 credentials and tenant context, plus feature dialplans. Directory failures reject authentication;
unknown dialplan requests fall back to the static `public` context, which rejects the call.
`mod_json_cdr` posts each leg's CDR to `FS_CDR_URL`, spooling it when the post fails.

The platform runs the `freeswitch` Deployment on the host network, one instance per node
([sip-edge.nix](../../nixos/platform/sip-edge.nix)).

`freeswitch-drain` ([drain.sh](drain.sh)) pauses new calls (`fsctl pause inbound`) and returns once
no channels remain. The Deployment runs it before stopping an instance. It reads the event-socket
password from `FS_EVENT_SOCKET_PASSWORD` or `FS_EVENT_SOCKET_PASSWORD_FILE`. While paused or at
`max-sessions`, the SIP profile answers OPTIONS with 503, so Kamailio stops sending new calls.
`fsctl resume inbound` undoes a drain.
