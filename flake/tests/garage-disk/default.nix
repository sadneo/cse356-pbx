{ pkgs }:

pkgs.testers.runNixOSTest {
  name = "pbx-garage-disk";

  nodes.machine = {
    imports = [ ../../nixos/platform/garage-disk.nix ];
    virtualisation.emptyDiskImages = [ 512 ];
    services.pbx.platform.garageDisk = "/dev/vdb";
  };

  testScript = ''
    machine.wait_for_unit("local-fs.target")

    with subtest("blank disk is formatted, labelled and mounted"):
        assert machine.succeed("findmnt -no SOURCE,FSTYPE /srv/garage").split() == ["/dev/vdb", "ext4"]
        assert machine.succeed("blkid -s LABEL -o value /dev/vdb").strip() == "garage"
        assert machine.succeed("stat -c %u:%g:%a /srv/garage/meta /srv/garage/data").split() == ["1000:1000:700"] * 2

    with subtest("restarting the formatter neither wipes nor unmounts the disk"):
        machine.succeed("touch /srv/garage/keep && systemctl restart garage-disk-format.service")
        machine.succeed("mountpoint -q /srv/garage && test -e /srv/garage/keep")

    with subtest("data survives a reboot"):
        machine.shutdown()
        machine.start()
        machine.wait_for_unit("local-fs.target")
        machine.succeed("mountpoint -q /srv/garage && test -e /srv/garage/keep")
  '';
}
