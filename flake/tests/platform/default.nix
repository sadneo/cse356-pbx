{ pkgs, lib }:

let
  catalog = lib.importJSON ../../../services/catalog.json;
  names = builtins.attrNames catalog;
  roles =
    (lib.mapAttrs (lib.const (service: service.databaseRole)) (
      lib.filterAttrs (lib.const (service: service.databaseRole != null)) catalog
    ))
    // {
      kamailio = "pbx_kamailio";
    };

  images = lib.mapAttrsToList (lib.const (
    image:
    pkgs.dockerTools.pullImage {
      inherit (image) imageName imageDigest finalImageTag;
      hash = image.hashes.${pkgs.stdenv.hostPlatform.go.GOARCH};
    }
  )) (lib.importJSON ./images.json);

  # Public, disposable test fixtures. Never use these credentials on a deployed cluster.
  secrets = {
    apiVersion = "v1";
    kind = "List";
    items = [
      {
        apiVersion = "v1";
        kind = "Secret";
        metadata = {
          name = "pbx-billing-gateway";
          namespace = "pbx";
        };
        stringData.STRIPE_SECRET_KEY = "sk_vm_fixture_only";
      }
      {
        apiVersion = "v1";
        kind = "Secret";
        metadata = {
          name = "pbx-internal";
          namespace = "pbx";
        };
        stringData.token = "vm-test-internal-token";
      }
      {
        apiVersion = "v1";
        kind = "Secret";
        metadata = {
          name = "pbx-didww";
          namespace = "pbx";
        };
        stringData.apiKey = "vm-test-didww-key";
      }
      {
        apiVersion = "v1";
        kind = "Secret";
        metadata = {
          name = "pbx-freeswitch";
          namespace = "pbx";
        };
        stringData.eventSocketPassword = "vm-test-event-socket-password";
      }
      {
        apiVersion = "v1";
        kind = "Secret";
        metadata = {
          name = "pbx-garage";
          namespace = "pbx";
        };
        stringData = {
          rpcSecret = "0000000000000000000000000000000000000000000000000000000000000001";
          adminToken = "vm-test-garage-admin-token";
          accessKeyId = "GK000000000000000000000001";
          secretAccessKey = "0000000000000000000000000000000000000000000000000000000000000002";
        };
      }
    ]
    ++ lib.mapAttrsToList (name: username: {
      apiVersion = "v1";
      kind = "Secret";
      type = "kubernetes.io/basic-auth";
      metadata = {
        name = "pbx-${name}-database";
        namespace = "pbx";
        labels."cnpg.io/reload" = "true";
      };
      stringData = {
        inherit username;
        password = "vm-test-database-password";
        DATABASE_URL = "postgres://${username}${
          lib.optionalString (name != "kamailio") ":vm-test-database-password"
        }@postgres-rw.pbx.svc.cluster.local:5432/pbx";
      };
    }) roles;
  };
in
pkgs.testers.runNixOSTest (
  { config, ... }: {
    name = "pbx-platform";
    globalTimeout = 1200;

    nodes.server = { config, ... }: {
      imports = [ ../../nixos/platform ];

      virtualisation = {
        cores = 4;
        memorySize = 4096;
        diskSize = 24576;
        emptyDiskImages = [ 2048 ];
      };
      networking.extraHosts = "127.0.0.1 pbx.test";
      environment.systemPackages = [
        (pkgs.python3.withPackages (ps: [ ps.websockets ]))
        pkgs.openssl
        pkgs.sipp
      ];
      environment.etc."pbx-test-secrets.json".text = builtins.toJSON secrets;
      services.pbx.platform = {
        preloadImages = true;
        secretsFile = "/etc/pbx-test-secrets.json";
        publicOrigin = "https://pbx.test";
        stripeApiUrl = "http://127.0.0.1:9";
        stripeJsUrl = "";
        stripePublicKey = "pk_vm_fixture_only";
        sipRealm = "pbx.test";
        tlsSecretName = "pbx-test-tls";
        garageDisk = "/dev/vdb";
        sipEdge = {
          enable = true;
          nodeName = "server";
          privateAddress = config.networking.primaryIPAddress;
          publicAddress = config.networking.primaryIPAddress;
        };
      };
      services.k3s = {
        images = [ config.services.k3s.package.airgap-images ] ++ images;
        extraFlags = [
          "--node-ip=${config.networking.primaryIPAddress}"
          "--flannel-iface=eth1"
        ];
      };
    };

    testScript = ''
      from datetime import timedelta

      start_all()
      startup_timeout = timedelta(seconds=600)

      try:
          with subtest("single-node platform boots offline"):
              server.wait_for_unit("k3s.service", timeout=startup_timeout)
              server.wait_until_succeeds("k3s kubectl get node server", timeout=startup_timeout)
              server.succeed("k3s kubectl wait --for=condition=Ready nodes --all --timeout=120s")
              server.wait_until_succeeds("k3s kubectl get namespace pbx", timeout=startup_timeout)
              server.succeed(
                  "openssl req -x509 -newkey rsa:2048 -nodes -days 1 "
                  "-subj /CN=pbx.test -addext subjectAltName=DNS:pbx.test "
                  "-keyout /run/test-tls.key -out /run/test-tls.crt"
              )
              server.succeed(
                  "k3s kubectl create secret tls pbx-test-tls -n pbx "
                  "--cert=/run/test-tls.crt --key=/run/test-tls.key"
              )
              server.wait_until_succeeds(
                  "k3s kubectl get cluster.postgresql.cnpg.io/postgres rabbitmqcluster.rabbitmq.com/rabbitmq -n pbx",
                  timeout=startup_timeout,
              )
              server.succeed("k3s kubectl wait --for=condition=Ready cluster.postgresql.cnpg.io/postgres -n pbx --timeout=600s")
              server.succeed("k3s kubectl wait --for=jsonpath='{.status.applied}'=true database.postgresql.cnpg.io/pbx -n pbx --timeout=120s")
              server.succeed("k3s kubectl wait --for=condition=AllReplicasReady rabbitmqcluster/rabbitmq -n pbx --timeout=600s")
              server.succeed("k3s kubectl exec -n pbx rabbitmq-server-0 -- rabbitmq-diagnostics -q ping")
              server.succeed("k3s kubectl wait --for=condition=Complete job -l app=garage-configure -n pbx --timeout=300s")
              server.succeed("k3s kubectl rollout status statefulset/garage -n pbx --timeout=120s")
              server.wait_until_succeeds("k3s kubectl get garagenodes -n pbx -o name | grep -q .", timeout=120)

          with subtest("garage uses its dedicated disk"):
              assert server.succeed("findmnt -no SOURCE,FSTYPE /srv/garage").split() == ["/dev/vdb", "ext4"]
              for kind in ["meta", "data"]:
                  volume = server.succeed(f"k3s kubectl get pvc {kind}-garage-0 -n pbx -o jsonpath={{.spec.volumeName}}")
                  assert volume.strip() == f"garage-{kind}-0", volume
              server.succeed("test -e /srv/garage/meta/db.sqlite")

          with subtest("remaining services roll out"):
              for name in ${builtins.toJSON names}:
                  server.succeed(f"k3s kubectl rollout status deployment/{name} -n pbx --timeout=120s")
              server.succeed("k3s kubectl rollout status deployment/kamailio-1 -n pbx --timeout=120s")
              server.wait_for_open_port(443, timeout=startup_timeout)

          with subtest("declarative schemas have isolated owners"):
              for service, role in ${builtins.toJSON roles}.items():
                  schema = service.replace("-", "_")
                  query = (
                      f"SELECT pg_get_userbyid(nspowner) = '{role}' "
                      f"AND NOT has_database_privilege('{role}', 'pbx', 'CREATE') "
                      f"AND NOT has_schema_privilege('{role}', 'public', 'CREATE') "
                      f"FROM pg_namespace WHERE nspname = '{schema}'"
                  )
                  assert server.succeed(
                      f'k3s kubectl exec -n pbx postgres-1 -- psql -U postgres -d pbx -Atc "{query}"'
                  ).strip() == "t", f"Unexpected schema ownership or privileges for {service}"

          with subtest("HTTPS ingress, migrations, authentication, and broker delivery work"):
              server.succeed("python3 ${./smoke.py} ${config.nodes.server.networking.primaryIPAddress} ${../sip/register.py} ${../sip/register.xml}")

          with subtest("fixed-host SIP workload serves real SIP and WSS"):
              address = "${config.nodes.server.networking.primaryIPAddress}"
              server.succeed(
                  "k3s kubectl exec -n pbx deployment/telephony -- node --input-type=module -e "
                  "\"import { lookup } from 'node:dns/promises'; "
                  "const result = await lookup('kamailio-1.pbx.svc.cluster.local'); "
                  f"if (result.address !== '{address}') throw new Error('SIP discovery failed');\""
              )
              for transport, port in [("u1", 5060), ("t1", 5060), ("l1", 5061)]:
                  tls = " -tls_cert /run/test-tls.crt -tls_key /run/test-tls.key" if transport == "l1" else ""
                  server.succeed(
                      f"sipp {address}:{port} -sf ${../sip/listeners.xml} "
                      f"-t {transport} -m 1 -l 1 -timeout 10s -nostdin{tls}"
                  )
              server.succeed(f"python3 ${../sip/websocket.py} {address} /run/test-tls.crt")

      except Exception:
          for command in [
              "k3s kubectl get pods -A -o wide",
              "k3s kubectl get events -A --sort-by=.metadata.creationTimestamp",
              "k3s kubectl describe cluster.postgresql.cnpg.io/postgres database.postgresql.cnpg.io/pbx rabbitmqcluster.rabbitmq.com/rabbitmq -n pbx",
              "journalctl -u k3s --no-pager -n 100",
          ]:
              print(server.execute(command))
          print(server.execute("k3s kubectl logs -n pbx -l app=garage-configure --tail=60"))
          for name in ["statefulset/rabbitmq-server", "statefulset/garage", "deployment/kamailio-1"] + [f"deployment/{name}" for name in ${builtins.toJSON names}]:
              print(server.execute(f"k3s kubectl logs -n pbx {name} --all-containers --tail=60"))
          raise
    '';
  }
)
