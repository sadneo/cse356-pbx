{
  config,
  lib,
  modulesPath,
  pkgs,
  ...
}:
let
  forward = proto: hostPort: guestPort: {
    inherit proto;
    host = {
      address = "127.0.0.1";
      port = hostPort;
    };
    guest.port = guestPort;
  };
in
{
  imports = [
    ./platform
    "${modulesPath}/virtualisation/qemu-vm.nix"
  ];
  networking.hostName = "pbx-local";
  system.stateVersion = "26.11";
  virtualisation = {
    cores = 4;
    memorySize = 4096;
    diskSize = 32768;
    graphics = false;
    sharedDirectories.pbx-runtime = {
      source = ''"$PBX_LOCAL_STATE/runtime"'';
      target = "/run/pbx-host";
    };
    forwardPorts = [
      (forward "tcp" 2222 22)
      (forward "tcp" 4433 443)
      (forward "tcp" 5060 5060)
      (forward "tcp" 5061 5061)
      (forward "tcp" 8443 8443)
      (forward "udp" 5060 5060)
    ]
    ++ map (port: forward "udp" port port) (
      with config.services.pbx.platform.sipEdge.mediaPorts; lib.range from to
    );
  };

  services.pbx.platform = {
    preloadImages = true;
    publicOrigin = "https://pbx.localhost:4433";
    sipRealm = "pbx.localhost";
    sipWebSocketUrl = "wss://pbx.localhost:8443";
    tlsSecretName = "pbx-local-tls";
    blockedCardFingerprints = [ ];
    sipEdge = {
      enable = true;
      nodeName = "pbx-local";
      privateAddress = "10.0.2.15";
      publicAddress = "127.0.0.1";
      secretsFile = "/var/lib/pbx-platform/kamailio-secret.yaml";
      # Every media port is a separate QEMU forward, so the local VM keeps a small range (50 calls).
      mediaPorts = {
        from = 20000;
        to = 20199;
      };
    };
  };
  services.k3s = {
    nodeIP = "10.0.2.15";
    images = [ config.services.k3s.package.airgap-images ];
    manifests."30-pbx-config".source = lib.mkForce "/var/lib/pbx-platform/config.json";
    manifests."50-pbx-local-certificate".content = [
      {
        apiVersion = "cert-manager.io/v1";
        kind = "Issuer";
        metadata = {
          name = "local-selfsigned";
          namespace = "pbx";
        };
        spec.selfSigned = { };
      }
      {
        apiVersion = "cert-manager.io/v1";
        kind = "Certificate";
        metadata = {
          name = "pbx-local-ca";
          namespace = "pbx";
        };
        spec = {
          isCA = true;
          commonName = "PBX local development CA";
          secretName = "pbx-local-ca";
          issuerRef.name = "local-selfsigned";
        };
      }
      {
        apiVersion = "cert-manager.io/v1";
        kind = "Issuer";
        metadata = {
          name = "local-ca";
          namespace = "pbx";
        };
        spec.ca.secretName = "pbx-local-ca";
      }
      {
        apiVersion = "cert-manager.io/v1";
        kind = "Certificate";
        metadata = {
          name = "pbx-local-tls";
          namespace = "pbx";
        };
        spec = {
          secretName = "pbx-local-tls";
          dnsNames = [ "pbx.localhost" ];
          issuerRef.name = "local-ca";
        };
      }
    ];
  };

  services.openssh = {
    enable = true;
    settings = {
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
    };
    authorizedKeysFiles = [ "/var/lib/pbx-platform/ssh.pub" ];
    hostKeys = [
      {
        path = "/var/lib/pbx-platform/ssh_host_ed25519_key";
        type = "ed25519";
      }
    ];
  };
  systemd.services.pbx-local-credentials = {
    requiredBy = [
      "k3s.service"
      "sshd.service"
      "sshd-keygen.service"
    ];
    before = [
      "k3s.service"
      "sshd.service"
      "sshd-keygen.service"
    ];
    unitConfig.RequiresMountsFor = "/run/pbx-host";
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      StateDirectory = "pbx-platform";
      StateDirectoryMode = "0700";
    };
    script = ''
      umask 077
      for file in secrets.yaml kamailio-secret.yaml ssh.pub ssh_host_ed25519_key; do
        ${pkgs.coreutils}/bin/install -m 0600 "/run/pbx-host/$file" "/var/lib/pbx-platform/$file"
      done
      ${pkgs.jq}/bin/jq --slurpfile runtime /run/pbx-host/config.json '.data += $runtime[0]' \
        ${
          pkgs.writeText "pbx-config-template.json" (
            builtins.toJSON config.services.k3s.manifests."30-pbx-config".content
          )
        } \
        > /var/lib/pbx-platform/config.json
    '';
  };
}
