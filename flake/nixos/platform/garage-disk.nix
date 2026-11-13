{
  config,
  lib,
  pkgs,
  utils,
  ...
}:
let
  device = config.services.pbx.platform.garageDisk;
in
{
  options.services.pbx.platform.garageDisk = lib.mkOption {
    type = lib.types.nullOr lib.types.str;
    default = null;
    description = "Blank block device formatted as ext4 (label garage) and mounted at /srv/garage for Garage; null keeps Garage's directories on the root filesystem.";
  };

  config = lib.mkMerge [
    {
      systemd.tmpfiles.rules = [
        "d /srv/garage/meta 0700 1000 1000 -"
        "d /srv/garage/data 0700 1000 1000 -"
      ];
    }
    (lib.mkIf (device != null) {
      # Formats only a disk with no filesystem, so existing Garage data is never touched.
      systemd.services.garage-disk-format = {
        unitConfig.DefaultDependencies = false;
        restartIfChanged = false;
        requires = [ "${utils.escapeSystemdPath device}.device" ];
        after = [ "${utils.escapeSystemdPath device}.device" ];
        path = [
          pkgs.util-linux
          pkgs.e2fsprogs
        ];
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
        };
        # blkid exits 2 only when it finds no signature at all.
        script = ''
          status=0
          blkid -p ${lib.escapeShellArg device} || status=$?
          if [ "$status" -eq 2 ]; then
            mkfs.ext4 -L garage ${lib.escapeShellArg device}
          elif [ "$status" -ne 0 ]; then
            exit "$status"
          fi
        '';
      };

      # On a running host the mount can start after tmpfiles already ran, hiding its directories.
      systemd.services.garage-disk-dirs = {
        wantedBy = [ "srv-garage.mount" ];
        after = [ "srv-garage.mount" ];
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          ExecStart = "${config.systemd.package}/bin/systemd-tmpfiles --create --prefix=/srv/garage";
        };
      };

      # A systemd unit instead of fileSystems, which VM builds replace. requiredBy blocks boot
      # without the disk, so Garage never starts with its directories on the root disk.
      systemd.mounts = [
        {
          what = "/dev/disk/by-label/garage";
          where = "/srv/garage";
          type = "ext4";
          options = "noatime";
          # wants, not requires: restarting the formatter must not unmount the disk under Garage.
          wants = [ "garage-disk-format.service" ];
          after = [ "garage-disk-format.service" ];
          before = [ "local-fs.target" ];
          requiredBy = [ "local-fs.target" ];
        }
      ];
    })
  ];
}
