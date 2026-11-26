{
  pkgs,
  lib,
  nodes,
}:
let
  configs = lib.mapAttrs (_: node: node.config) nodes;
  prod = lib.filterAttrs (name: _: lib.hasPrefix "cluster-" name) configs;
  staging = lib.filterAttrs (name: _: lib.hasPrefix "staging-" name) configs;
  expected = {
    staging-1 = "10.0.3.119";
    staging-2 = "10.0.1.10";
    staging-3 = "10.0.0.200";
    staging-4 = "10.0.3.204";
    staging-5 = "10.0.3.64";
    staging-load = "10.0.3.79";
    staging-build = "10.0.0.33";
    staging-build2 = "10.0.2.102";
  };
  cluster = lib.filterAttrs (
    name: _:
    builtins.elem name [
      "staging-1"
      "staging-2"
      "staging-3"
      "staging-4"
      "staging-5"
    ]
  ) staging;
  deployKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeFmN6z0Qbo6ek7pfbKkUaTEz739f8d3Mjaaz7aoXqy pbx-staging-deploy";
  forbidden = map (cfg: cfg.services.k3s.nodeIP) (lib.attrValues prod) ++ [
    "10.0.1.153"
    "10.0.0.100"
    "130.245.136.47"
    "130.245.136.193"
  ];
  edge = lib.removeSuffix "\n" (builtins.readFile ../staging/edge);
  all = attrs: f: lib.all f (lib.attrValues attrs);
  check = name: condition: lib.assertMsg condition "staging-isolation: ${name}";
  manifestText =
    cfg: builtins.toJSON (lib.mapAttrs (_: manifest: manifest.content) cfg.services.k3s.manifests);
  host = value: builtins.head (lib.splitString ":" (lib.last (lib.splitString "://" value)));
in
assert check "node membership" (builtins.attrNames staging == builtins.attrNames expected);
assert check "deployment targets" (
  lib.all (name: staging.${name}.deployment.targetHost == expected.${name}) (
    builtins.attrNames expected
  )
);
assert check "tags" (
  all staging (
    cfg: builtins.elem "staging" cfg.deployment.tags && !(builtins.elem "cluster" cfg.deployment.tags)
  )
  && all prod (
    cfg: builtins.elem "cluster" cfg.deployment.tags && !(builtins.elem "staging" cfg.deployment.tags)
  )
  && lib.all (
    name:
    builtins.elem "staging-cluster" staging.${name}.deployment.tags == builtins.hasAttr name cluster
  ) (builtins.attrNames staging)
);
assert check "SSH identity" (
  all staging (
    cfg:
    cfg.deployment.targetUser == "root"
    &&
      cfg.deployment.sshOptions == [
        "-i"
        "/root/.ssh/pbx-staging"
        "-o"
        "IdentitiesOnly=yes"
        "-o"
        "ForwardAgent=no"
      ]
  )
);
assert check "deploy key" (
  all prod (cfg: !(builtins.elem deployKey cfg.users.users.root.openssh.authorizedKeys.keys))
  && all staging (cfg: builtins.elem deployKey cfg.users.users.root.openssh.authorizedKeys.keys)
);
assert check "plain roles" (
  lib.all
    (
      name:
      !staging.${name}.services.k3s.enable
      && !(staging.${name}.services ? pbx)
      && staging.${name}.deployment.keys == { }
    )
    [
      "staging-load"
      "staging-build"
      "staging-build2"
    ]
);
assert check "builder SSH" (
  lib.all
    (
      builder:
      let
        ssh = staging.${builder}.programs.ssh;
        targets = builtins.removeAttrs expected [
          "staging-build"
          "staging-build2"
        ];
      in
      lib.mapAttrs (_: host: host.hostNames) ssh.knownHosts == lib.mapAttrs (name: ip: [
        name
        ip
      ]) targets
      && lib.all (address: !lib.hasInfix address ssh.extraConfig) forbidden
      && !lib.hasInfix "cluster-" ssh.extraConfig
      && lib.all (name: lib.hasInfix "Host ${name}\n  HostName ${targets.${name}}\n" ssh.extraConfig) (
        builtins.attrNames targets
      )
    )
    [
      "staging-build"
      "staging-build2"
    ]
);
assert check "staging tools" (
  lib.all
    (
      name:
      lib.all
        (tool: lib.any (package: lib.getName package == tool) staging.${name}.environment.systemPackages)
        [
          "pbx-staging-guard"
          "pbx-staging-smoke"
        ]
    )
    [
      "staging-build"
      "staging-load"
    ]
);
assert check "slot host" (
  staging.staging-build.environment.etc ? "pbx-staging-slot-host"
  && !(staging.staging-build2.environment.etc ? "pbx-staging-slot-host")
);
assert check "packet tools" (
  all staging (
    cfg:
    lib.all (name: lib.any (package: lib.getName package == name) cfg.environment.systemPackages) [
      "tcpdump"
      "wireshark-cli"
    ]
  )
);
assert check "secret commands" (
  all staging (
    cfg:
    all cfg.deployment.keys (
      key:
      key.keyCommand != null
      && (
        (
          builtins.head key.keyCommand == "ssh"
          && builtins.elem (builtins.elemAt key.keyCommand 1) (builtins.attrNames expected)
        )
        || (
          builtins.head key.keyCommand == "cat"
          && lib.all (lib.hasPrefix "/root/.local/state/pbx-staging/") (builtins.tail key.keyCommand)
        )
      )
      && key.destDir == "/var/lib/pbx-platform"
      && key.permissions == "0600"
    )
  )
);
assert check "cluster" (
  lib.all (
    name:
    let
      cfg = cluster.${name};
      p = cfg.services.pbx.platform;
      sip = p.sipEdge;
      text = manifestText cfg;
    in
    check "${name} node IP" (
      cfg.services.k3s.nodeIP == expected.${name} && !(builtins.elem cfg.services.k3s.nodeIP forbidden)
    )
    && check "${name} role" (
      cfg.services.k3s.enable
      &&
        cfg.services.k3s.role == (
          if
            builtins.elem name [
              "staging-4"
              "staging-5"
            ]
          then
            "agent"
          else
            "server"
        )
      && cfg.services.k3s.clusterInit == (name == "staging-1")
    )
    && check "${name} join" (
      cfg.services.k3s.serverAddr == (if name == "staging-1" then "" else "https://10.0.3.119:6443")
    )
    && check "${name} token" (
      name == "staging-1"
      || (
        cfg.services.k3s.tokenFile == "/var/lib/pbx-platform/k3s-token"
        &&
          cfg.deployment.keys.k3s-token.keyCommand == [
            "ssh"
            "staging-1"
            "cat /var/lib/rancher/k3s/server/token"
          ]
      )
    )
    && check "${name} edge" (
      sip.nodes == {
        ${edge} = expected.${edge};
      }
      && sip.freeswitchNodes == { ${edge} = expected.${edge}; }
      &&
        sip.mediaNodes == {
          ${edge} = {
            address = expected.${edge};
            publicAddress = expected.${edge};
          };
        }
      && sip.publicAddress == expected.${edge}
      && sip.virtualAddress == null
      && sip.interface == ""
      && !(builtins.elem sip.publicAddress forbidden)
    )
    && check "${name} DID" (sip.didAddresses == [ "10.0.3.79" ])
    && check "${name} US PSTN" (
      host sip.pstnUsHost == "10.0.3.79" && sip.pstnUsHost == "10.0.3.79:5070"
    )
    && check "${name} international PSTN" (
      host sip.pstnIntlHost == "10.0.3.79" && sip.pstnIntlHost == "10.0.3.79:5070"
    )
    && check "${name} Stripe API" (
      host p.stripeApiUrl == "10.0.3.79" && p.stripeApiUrl == "https://10.0.3.79:9"
    )
    && check "${name} Stripe JS" (
      host p.stripeJsUrl == "10.0.3.79" && p.stripeJsUrl == "http://10.0.3.79:9/stripe.js"
    )
    && check "${name} DIDWW" (
      host p.didwwUrl == "10.0.3.79" && p.didwwUrl == "http://10.0.3.79:9" && p.didwwTrunkId == ""
    )
    && check "${name} identity" (
      p.sipRealm == "pbx-staging.test"
      && p.publicOrigin == "https://pbx-staging.test"
      && p.sipWebSocketUrl == "wss://pbx-staging.test:8443"
      && p.tlsSecretName == "pbx-staging-tls"
    )
    && check "${name} source images" (
      p.preloadImages
      && lib.all (
        service:
        p.imageRefs.${service} == p.images.${service}.imageRef
        && builtins.elem p.images.${service} cfg.services.k3s.images
      ) (builtins.attrNames p.images)
    )
    && check "${name} storage" (
      p.garageDisk == null
      &&
        p.garageNodes == [
          "staging-1"
          "staging-2"
          "staging-3"
        ]
      && p.postgresInstances == 3
      && p.rabbitmqReplicas == 3
      && p.postgresStorageClass == "local-path"
      && p.rabbitmqStorageClass == "local-path"
      && p.cinderCsiSecretsFile == null
      && p.monitoring.enable
      && p.monitoring.storageClass == "local-path"
    )
    && check "${name} TLS isolation" (
      !lib.hasInfix "letsencrypt" text
      && !lib.hasInfix "cattle-not-pets.cse356.compas.cs.stonybrook.edu" text
    )
    && check "${name} host FreeSWITCH" (
      !cfg.services.freeswitch.enable && !(cfg.systemd.services ? freeswitch)
    )
  ) (builtins.attrNames cluster)
);
assert check "bootstrap secrets" (
  lib.all
    (
      file:
      staging.staging-1.deployment.keys.${file}.keyCommand == [
        "cat"
        "/root/.local/state/pbx-staging/${file}"
      ]
    )
    [
      "secrets.yaml"
      "kamailio-secret.yaml"
      "pstn-secret.yaml"
    ]
);
assert check "rendered endpoints" (
  let
    manifests = staging.staging-1.services.k3s.manifests;
    data = manifests."30-pbx-config".content.data;
    sip = lib.findFirst (
      resource: resource.kind == "DaemonSet"
    ) null manifests."45-pbx-sip-edge".content;
    kamailio = lib.findFirst (
      container: container.name == "kamailio"
    ) null sip.spec.template.spec.containers;
    env = builtins.listToAttrs (builtins.filter (entry: entry ? value) kamailio.env);
  in
  data.STRIPE_API_URL == "https://10.0.3.79:9"
  && data.STRIPE_JS_URL == "http://10.0.3.79:9/stripe.js"
  && data.DIDWW_URL == "http://10.0.3.79:9"
  && data.DIDWW_TRUNK_ID == ""
  && data.PUBLIC_ORIGIN == "https://pbx-staging.test"
  && data.SIP_REALM == "pbx-staging.test"
  && data.SIP_WS_URL == "wss://pbx-staging.test:8443"
  && env.KAM_SIP_IP == expected.${edge}
  && env.KAM_PUBLIC_IP == expected.${edge}
  && env.KAM_DID_IPS == "10.0.3.79"
  && env.PSTN_US_HOST == "10.0.3.79:5070"
  && env.PSTN_INTL_HOST == "10.0.3.79:5070"
);
assert check "rendered images" (
  let
    cfg = staging.staging-1;
    p = cfg.services.pbx.platform;
    deployments = builtins.filter (
      resource: resource.kind == "Deployment"
    ) cfg.services.k3s.manifests."40-pbx-services".content;
  in
  lib.all (
    deployment:
    let
      name = lib.removeSuffix "-worker" deployment.metadata.name;
    in
    lib.all (container: container.image == p.images.${name}.imageRef) (
      deployment.spec.template.spec.containers ++ deployment.spec.template.spec.initContainers
    )
  ) deployments
);
assert check "rendered TLS" (
  let
    manifests = staging.staging-1.services.k3s.manifests;
    resources = manifests."50-pbx-certificate".content;
    ca = builtins.elemAt resources 1;
    leaf = builtins.elemAt resources 3;
    ingress = lib.findFirst (
      resource: resource.kind == "Ingress"
    ) null manifests."40-pbx-services".content;
  in
  builtins.length resources == 4
  && (builtins.head resources).spec.selfSigned == { }
  && ca.spec.isCA
  && ca.spec.secretName == "pbx-local-ca"
  && (builtins.elemAt resources 2).spec.ca.secretName == ca.spec.secretName
  && leaf.spec.issuerRef.name == (builtins.elemAt resources 2).metadata.name
  && leaf.spec.secretName == "pbx-staging-tls"
  && leaf.spec.dnsNames == [ "pbx-staging.test" ]
  &&
    ingress.spec.tls == [
      {
        hosts = [ "pbx-staging.test" ];
        secretName = "pbx-staging-tls";
      }
    ]
);
assert check "rendered storage" (
  let
    cfg = staging.staging-1;
    resources = cfg.services.k3s.manifests."20-pbx-infrastructure".content;
    postgres = lib.findFirst (resource: resource.kind == "Cluster") null resources;
    rabbitmq = lib.findFirst (resource: resource.kind == "RabbitmqCluster") null resources;
    monitoring = cfg.services.pbx.platform.helmCharts.monitoring.values;
  in
  postgres.spec.storage.storageClass == "local-path"
  && postgres.spec.instances == 3
  && rabbitmq.spec.persistence.storageClassName == "local-path"
  && rabbitmq.spec.replicas == 3
  && monitoring.vmsingle.spec.storage.storageClassName == "local-path"
  && monitoring.grafana.persistence.storageClassName == "local-path"
  && monitoring.grafana.ingress.hosts == [ "pbx-staging.test" ]
  &&
    monitoring.grafana.ingress.tls == [
      {
        hosts = [ "pbx-staging.test" ];
        secretName = "pbx-staging-tls";
      }
    ]
);
assert check "guard allowlist" (
  let
    hosts = nodes.staging-load._module.args.stagingTools.hosts;
    machines = expected;
  in
  all hosts (
    ip: builtins.elem ip (lib.attrValues machines ++ [ "10.0.0.154" ]) && !(builtins.elem ip forbidden)
  )
  && hosts."10.0.0.154" == "10.0.0.154"
  &&
    builtins.attrNames hosts == lib.sort lib.lessThan (
      builtins.attrNames machines
      ++ lib.attrValues machines
      ++ [
        "10.0.0.154"
        "pbx-staging.test"
      ]
    )
);
assert check "runtime secret sources" (
  let
    manifests = staging.staging-1.services.k3s.manifests;
  in
  manifests."01-pbx-secrets".source == "/var/lib/pbx-platform/secrets.yaml"
  && manifests."02-pbx-kamailio-secret".source == "/var/lib/pbx-platform/kamailio-secret.yaml"
  && manifests."02-pbx-pstn-secret".source == "/var/lib/pbx-platform/pstn-secret.yaml"
);
pkgs.runCommand "pbx-staging-isolation-check" { } "touch $out"
