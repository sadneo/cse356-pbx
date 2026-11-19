{ config, lib, ... }:
let
  platform = config.services.pbx.platform;
  inherit (platform) imageRefs tlsSecretName;
  sipEdgeEnabled = platform.sipEdge.enable;
  publicHost = builtins.head (builtins.match "https?://([^/:]+)(:[0-9]+)?" platform.publicOrigin);
  namespace = "pbx";

  catalog = lib.importJSON ../../../services/catalog.json;
  names = builtins.attrNames catalog;
  hasDatabase = name: catalog.${name}.databaseRole != null;

  containerSecurity = {
    allowPrivilegeEscalation = false;
    readOnlyRootFilesystem = true;
    capabilities.drop = [ "ALL" ];
  };

  secretEnv = name: secret: key: {
    inherit name;
    valueFrom.secretKeyRef = {
      name = secret;
      inherit key;
    };
  };
  env =
    name:
    lib.optionals (hasDatabase name) (
      [
        (secretEnv "DATABASE_URL" "pbx-${name}-database" "DATABASE_URL")
        (secretEnv "INTERNAL_TOKEN" "pbx-internal" "token")
      ]
      ++ lib.optionals (name != "identity") [
        (secretEnv "AMQP_USERNAME" "rabbitmq-default-user" "username")
        (secretEnv "AMQP_PASSWORD" "rabbitmq-default-user" "password")
      ]
    )
    ++ lib.optionals (name == "billing") [
      (secretEnv "STRIPE_SECRET_KEY" "pbx-billing-gateway" "STRIPE_SECRET_KEY")
    ]
    ++ lib.optionals (name == "identity") [
      {
        name = "OPERATOR_PASSWORD_HASH";
        valueFrom.secretKeyRef = {
          name = "pbx-operator";
          key = "passwordHash";
          optional = true;
        };
      }
    ]
    ++ lib.optionals (name == "provisioning") [ (secretEnv "DIDWW_API_KEY" "pbx-didww" "apiKey") ]
    # Audio routes return 503 until the pbx-garage Secret exists; call history keeps working.
    ++ lib.optionals (name == "calls-media") (
      lib.mapAttrsToList (name: value: { inherit name value; }) {
        S3_ENDPOINT = "http://garage.${namespace}.svc.cluster.local:3900";
        S3_REGION = "garage";
        S3_BUCKET = "pbx-audio";
      }
      ++
        lib.mapAttrsToList
          (
            name: key:
            lib.recursiveUpdate (secretEnv name "pbx-garage" key) { valueFrom.secretKeyRef.optional = true; }
          )
          {
            S3_ACCESS_KEY_ID = "accessKeyId";
            S3_SECRET_ACCESS_KEY = "secretAccessKey";
          }
    );

  httpGet = path: {
    inherit path;
    port = "http";
  };

  deployment = name: {
    apiVersion = "apps/v1";
    kind = "Deployment";
    metadata = { inherit name namespace; };
    spec = {
      replicas = platform.replicas.${name} or 1;
      selector.matchLabels.app = name;
      template = {
        metadata.labels.app = name;
        spec = {
          automountServiceAccountToken = false;
          # Resolve service FQDNs directly over TCP to avoid UDP DNS stalls.
          dnsConfig.options = [
            {
              name = "ndots";
              value = "1";
            }
            { name = "use-vc"; }
          ];
          securityContext = {
            runAsNonRoot = true;
            runAsUser = 1000;
            runAsGroup = 1000;
            seccompProfile.type = "RuntimeDefault";
          };
          topologySpreadConstraints = [
            {
              maxSkew = 1;
              topologyKey = "kubernetes.io/hostname";
              whenUnsatisfiable = "ScheduleAnyway";
              labelSelector.matchLabels.app = name;
            }
          ];

          initContainers =
            lib.optional (hasDatabase name) {
              name = "migrate";
              image = imageRefs.${name};
              args = [ "--migrate" ];
              env = [ (secretEnv "DATABASE_URL" "pbx-${name}-database" "DATABASE_URL") ];
              securityContext = containerSecurity;
            }
            ++ lib.optional (name == "telephony" && sipEdgeEnabled) {
              name = "configure-kamailio";
              image = imageRefs.${name};
              args = [ "--configure-kamailio" ];
              env = [ (secretEnv "DATABASE_URL" "pbx-telephony-database" "DATABASE_URL") ];
              securityContext = containerSecurity;
            };

          containers = [
            {
              inherit name;
              image = imageRefs.${name};
              env = env name;
              envFrom = [ { configMapRef.name = "pbx-config"; } ];
              ports = [
                {
                  name = "http";
                  containerPort = 3000;
                }
              ];
              securityContext = containerSecurity;
              resources = {
                requests = {
                  cpu = "50m";
                  memory = "96Mi";
                };
                limits.memory =
                  if
                    builtins.elem name [
                      "identity"
                      "calls-media"
                    ]
                  then
                    "384Mi"
                  else
                    "256Mi";
              };

              startupProbe = {
                httpGet = httpGet "/healthz";
                failureThreshold = 60;
                periodSeconds = 2;
              };
              readinessProbe = {
                httpGet = httpGet "/readyz";
                periodSeconds = 5;
                timeoutSeconds = 3;
              };
              livenessProbe = {
                httpGet = httpGet "/healthz";
                periodSeconds = 15;
                timeoutSeconds = 3;
              };
            }
          ];
        };
      };
    };
  };

  service = name: {
    apiVersion = "v1";
    kind = "Service";
    metadata = { inherit name namespace; };
    spec = {
      selector.app = name;
      ports = [
        {
          port = 80;
          targetPort = "http";
          name = "http";
        }
      ];
    };
  };

  # Billing's scheduled scans run here and not in the API replicas. One replica, replaced with
  # Recreate so two workers never overlap; no Service routes requests to it.
  billingWorker =
    let
      base = deployment "billing";
      name = "billing-worker";
    in
    lib.recursiveUpdate base {
      metadata.name = name;
      spec = {
        replicas = 1;
        strategy.type = "Recreate";
        selector.matchLabels.app = name;
        template = {
          metadata.labels.app = name;
          spec.topologySpreadConstraints = [ ];
          spec.containers = map (
            container: container // { args = [ "--worker" ]; }
          ) base.spec.template.spec.containers;
        };
      };
    };

  # Node drains during one-node-at-a-time deploys keep one replica serving.
  disruptionBudget = name: {
    apiVersion = "policy/v1";
    kind = "PodDisruptionBudget";
    metadata = { inherit name namespace; };
    spec = {
      minAvailable = 1;
      selector.matchLabels.app = name;
    };
  };

  route = path: name: {
    inherit path;
    pathType = "Prefix";
    backend.service = {
      inherit name;
      port.number = 80;
    };
  };
in
{
  config.services.k3s.manifests."40-pbx-services" = lib.mkIf platform.deploy {
    content = [
      {
        apiVersion = "networking.k8s.io/v1";
        kind = "Ingress";
        metadata = {
          name = "pbx";
          inherit namespace;
        };
        spec = {
          ingressClassName = "traefik";
          tls = [
            (
              {
                hosts = [ publicHost ];
              }
              // (if tlsSecretName == null then { } else { secretName = tlsSecretName; })
            )
          ];
          rules = [
            {
              host = publicHost;
              http.paths = [
                (route "/api/v1/auth" "identity")
                (route "/api/v1/users" "identity")
                (route "/api/v1/support" "identity")
                (route "/api/v1/operator/billing" "billing")
                (route "/api/v1/operator" "identity")
                (route "/api/v1/extensions" "pbx")
                (route "/api/v1/me/softphone" "pbx")
                (route "/api/v1/call-features" "pbx")
                (route "/api/v1/number-routes" "pbx")
                (route "/api/v1/caller-blocklist" "pbx")
                (route "/api/v1/runtime" "telephony")
                (route "/api/v1/calls" "calls-media")
                (route "/api/v1/audio-assets" "calls-media")
                (route "/api/v1/recordings" "calls-media")
                (route "/api/v1/mailboxes" "calls-media")
                (route "/api/v1/voicemail-messages" "calls-media")
                (route "/api/v1/billing" "billing")
                (route "/api/v1/numbers" "provisioning")
                (route "/" "web")
              ];
            }
          ];
        };
      }
    ]
    ++ builtins.concatMap (name: [
      (deployment name)
      (service name)
    ]) names
    ++ map disruptionBudget (builtins.filter (name: platform.replicas.${name} or 1 > 1) names)
    ++ [ billingWorker ];
  };
}
