{ config, pkgs, ... }:

# ponytail: single-node Postgres + Garage on the k3s host, a stand-in until the real Postgres/S3
# setup lands. Secrets are generated once on first boot into /var/lib/pbx-secrets, not managed.
let
  secrets = "/var/lib/pbx-secrets";
  # cni0 gateway: how pods reach host services on single-node k3s (default cluster CIDR).
  hostIP = "10.42.0.1";
  bucket = "pbx-media";
  garage = "${config.services.garage.package}/bin/garage";
in
{
  services.postgresql = {
    enable = true;
    package = pkgs.postgresql_18;
    enableTCPIP = true;
    ensureDatabases = [ "pbx" ];
    ensureUsers = [
      {
        name = "pbx";
        ensureDBOwnership = true;
      }
    ];
    authentication = ''
      host pbx pbx 10.42.0.0/16 scram-sha-256
    '';
  };

  services.garage = {
    enable = true;
    package = pkgs.garage_2;
    environmentFile = "${secrets}/garage.env";
    settings = {
      replication_factor = 1;
      db_engine = "lmdb";
      rpc_bind_addr = "127.0.0.1:3901";
      rpc_public_addr = "127.0.0.1:3901";
      # Must match S3_REGION in the app (default us-east-1).
      s3_api = {
        s3_region = "us-east-1";
        api_bind_addr = "0.0.0.0:3900";
      };
    };
  };

  systemd.services.pbx-secrets = {
    description = "Generate PBX storage secrets";
    before = [ "garage.service" ];
    requiredBy = [ "garage.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      umask 077
      mkdir -p ${secrets}
      gen() { [ -s "${secrets}/$1" ] || od -An -N"$2" -tx1 /dev/urandom | tr -d ' \n' > "${secrets}/$1"; }
      gen postgres 32
      gen garage-rpc 32
      gen garage-key-id 12
      gen garage-key-secret 32
      echo "GARAGE_RPC_SECRET=$(cat ${secrets}/garage-rpc)" > ${secrets}/garage.env
    '';
  };

  # Sets the Postgres password, bootstraps the Garage layout/key/bucket, and hands the credentials
  # to k3s as the `pbx-storage` Secret. Every step is idempotent, so it is safe on every boot.
  systemd.services.pbx-storage-setup = {
    description = "Configure PBX Postgres and Garage";
    wantedBy = [ "multi-user.target" ];
    requires = [
      "garage.service"
      "postgresql.service"
    ];
    after = [
      "garage.service"
      "postgresql-setup.service"
    ];
    before = [ "k3s.service" ];
    path = [
      config.services.postgresql.package
      pkgs.util-linux
    ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      TimeoutStartSec = 120;
    };
    script = ''
      set -a; . ${secrets}/garage.env; set +a
      pw=$(cat ${secrets}/postgres)
      kid=GK$(cat ${secrets}/garage-key-id)
      ks=$(cat ${secrets}/garage-key-secret)

      runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c "ALTER ROLE pbx PASSWORD '$pw'"

      until ${garage} node id -q >/dev/null 2>&1; do sleep 1; done
      if ${garage} layout show | grep -q 'Current cluster layout version: 0'; then
        ${garage} layout assign -z dc1 -c 10G "$(${garage} node id -q | cut -d@ -f1)"
        ${garage} layout apply --version 1
      fi
      ${garage} key info pbx >/dev/null 2>&1 || ${garage} key import --yes -n pbx "$kid" "$ks"
      ${garage} bucket info ${bucket} >/dev/null 2>&1 || ${garage} bucket create ${bucket}
      ${garage} bucket allow --read --write --owner ${bucket} --key pbx >/dev/null

      umask 077
      mkdir -p /var/lib/rancher/k3s/server/manifests
      cat > /var/lib/rancher/k3s/server/manifests/pbx-storage.yaml <<EOF
      apiVersion: v1
      kind: Secret
      metadata:
        name: pbx-storage
        namespace: default
      stringData:
        DATABASE_URL: postgres://pbx:$pw@${hostIP}:5432/pbx
        S3_ENDPOINT: http://${hostIP}:3900
        S3_BUCKET: ${bucket}
        S3_ACCESS_KEY_ID: $kid
        S3_SECRET_ACCESS_KEY: $ks
      EOF
    '';
  };
}
