{ pkgs }:

pkgs.testers.runNixOSTest {
  name = "pbx-storage";

  nodes.machine = { pkgs, ... }: {
    imports = [ ../nixos/roles/web/storage.nix ];
    environment.systemPackages = [ pkgs.curl ];
  };

  testScript = ''
    machine.wait_for_unit("pbx-storage-setup.service")
    manifest = "/var/lib/rancher/k3s/server/manifests/pbx-storage.yaml"
    get = lambda key: machine.succeed(f"sed -n 's/^  {key}: //p' {manifest}").strip()

    with subtest("pbx can log in with the generated password and run the migrations' extension"):
        url = get("DATABASE_URL").replace("10.42.0.1", "127.0.0.1")
        machine.succeed(f"psql '{url}' -c 'CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE SCHEMA IF NOT EXISTS kamailio'")

    with subtest("the generated key can write and read the bucket"):
        auth = f"--aws-sigv4 aws:amz:us-east-1:s3 --user {get('S3_ACCESS_KEY_ID')}:{get('S3_SECRET_ACCESS_KEY')}"
        machine.succeed(f"curl -fsS {auth} -T /etc/hostname http://127.0.0.1:3900/pbx-media/probe")
        machine.succeed(f"curl -fsS {auth} http://127.0.0.1:3900/pbx-media/probe | grep -qx machine")

    with subtest("setup is idempotent"):
        machine.succeed("systemctl restart pbx-storage-setup.service")
  '';
}
