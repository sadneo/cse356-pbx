{
  images,
  tlsSecretName ? null,
}:
let
  namespace = "pbx";
  names = [
    "identity"
    "pbx"
    "telephony"
    "calls-media"
    "billing"
    "provisioning"
    "web"
  ];
  secretEnv = name: secret: key: {
    inherit name;
    valueFrom.secretKeyRef = {
      name = secret;
      inherit key;
    };
  };
  env =
    name:
    if name == "web" then
      [ ]
    else
      [
        (secretEnv "DATABASE_URL" "pbx-${name}-database" "DATABASE_URL")
        (secretEnv "INTERNAL_TOKEN" "pbx-internal" "token")
      ]
      ++ (
        if name == "identity" then
          [ ]
        else
          [
            (secretEnv "AMQP_USERNAME" "rabbitmq-default-user" "username")
            (secretEnv "AMQP_PASSWORD" "rabbitmq-default-user" "password")
          ]
      )
      ++ (if name == "provisioning" then [ (secretEnv "DIDWW_API_KEY" "pbx-didww" "apiKey") ] else [ ]);
  entry = "/app/main.mjs";
  deployment = name: {
    apiVersion = "apps/v1";
    kind = "Deployment";
    metadata = { inherit name namespace; };
    spec = {
      replicas = 1;
      selector.matchLabels.app = name;
      template = {
        metadata.labels.app = name;
        spec = {
          automountServiceAccountToken = false;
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
            if name == "web" then
              [ ]
            else
              [
                {
                  name = "migrate";
                  image = images.${name}.imageRef;
                  command = [
                    "node"
                    entry
                    "--migrate"
                  ];
                  env = [ (secretEnv "DATABASE_URL" "pbx-${name}-database" "DATABASE_URL") ];
                  securityContext = {
                    allowPrivilegeEscalation = false;
                    readOnlyRootFilesystem = true;
                    capabilities.drop = [ "ALL" ];
                  };
                }
              ];
          containers = [
            {
              inherit name;
              image = images.${name}.imageRef;
              command = [
                "node"
                entry
              ];
              env = env name;
              envFrom = [ { configMapRef.name = "pbx-config"; } ];
              ports = [
                {
                  name = "http";
                  containerPort = 3000;
                }
              ];
              securityContext = {
                allowPrivilegeEscalation = false;
                readOnlyRootFilesystem = true;
                capabilities.drop = [ "ALL" ];
              };
              resources = {
                requests = {
                  cpu = "50m";
                  memory = "96Mi";
                };
                limits.memory = if name == "identity" then "384Mi" else "256Mi";
              };
              startupProbe = {
                httpGet = {
                  path = "/healthz";
                  port = "http";
                };
                failureThreshold = 60;
                periodSeconds = 2;
              };
              readinessProbe = {
                httpGet = {
                  path = "/readyz";
                  port = "http";
                };
                periodSeconds = 5;
                timeoutSeconds = 3;
              };
              livenessProbe = {
                httpGet = {
                  path = "/healthz";
                  port = "http";
                };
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
  route = path: name: {
    inherit path;
    pathType = "Prefix";
    backend.service = {
      inherit name;
      port.number = 80;
    };
  };
in
builtins.concatMap (name: [
  (deployment name)
  (service name)
]) names
++ [
  {
    apiVersion = "networking.k8s.io/v1";
    kind = "Ingress";
    metadata = {
      name = "pbx";
      inherit namespace;
    };
    spec = {
      ingressClassName = "traefik";
      tls = [ (if tlsSecretName == null then { } else { secretName = tlsSecretName; }) ];
      rules = [
        {
          http.paths = [
            (route "/api/v1/auth" "identity")
            (route "/api/v1/users" "identity")
            (route "/api/v1/extensions" "pbx")
            (route "/api/v1/me/softphone" "pbx")
            (route "/api/v1/runtime" "telephony")
            (route "/api/v1/calls" "calls-media")
            (route "/api/v1/billing" "billing")
            (route "/api/v1/numbers" "provisioning")
            (route "/" "web")
          ];
        }
      ];
    };
  }
]
