{ pkgs }:

let
  disk = {
    imports = [ ../../nixos/platform/garage-disk.nix ];
    virtualisation.emptyDiskImages = [ 512 ];
  };
in
pkgs.testers.runNixOSTest {
  name = "pbx-garage-disk";

  nodes.fresh = {
    imports = [ disk ];
    services.pbx.platform.garageDisk = "/dev/vdb";
  };

  # Starts without the disk configured, like a running node receiving its first deploy.
  nodes.live = {
    imports = [ disk ];
    specialisation.disk.configuration.services.pbx.platform.garageDisk = "/dev/vdb";
  };

  testScript = { nodes, ... }: ''
    start_all()
    fresh.wait_for_unit("local-fs.target")
    live.wait_for_unit("multi-user.target")

    with subtest("blank disk is formatted, labelled and mounted"):
        assert fresh.succeed("findmnt -no SOURCE,FSTYPE /srv/garage").split() == ["/dev/vdb", "ext4"]
        assert fresh.succeed("blkid -s LABEL -o value /dev/vdb").strip() == "garage"
        assert fresh.succeed("stat -c %u:%g:%a /srv/garage/meta /srv/garage/data").split() == ["1000:1000:700"] * 2

    with subtest("restarting the formatter neither wipes nor unmounts the disk"):
        fresh.succeed("touch /srv/garage/keep && systemctl restart garage-disk-format.service")
        fresh.succeed("mountpoint -q /srv/garage && test -e /srv/garage/keep")

    with subtest("data survives a reboot"):
        fresh.shutdown()
        fresh.start()
        fresh.wait_for_unit("local-fs.target")
        fresh.succeed("mountpoint -q /srv/garage && test -e /srv/garage/keep")

    with subtest("first deploy to a running node creates the directories on the disk"):
        live.succeed("${nodes.live.system.build.toplevel}/specialisation/disk/bin/switch-to-configuration test")
        live.succeed("mountpoint -q /srv/garage")
        assert live.succeed("stat -c %u:%g:%a /srv/garage/meta /srv/garage/data").split() == ["1000:1000:700"] * 2
  '';
}
