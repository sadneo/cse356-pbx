# Podman with its image storage in memory. Test VMs run nested on the CI runner, where each image
# layer written to the VM's disk costs about a second; tmpfs cuts `podman load` by roughly 40%.
# Loaded images count against the VM's memory.
{
  virtualisation.podman.enable = true;
  virtualisation.fileSystems."/var/lib/containers" = {
    fsType = "tmpfs";
    options = [
      "size=1536m"
      "mode=0700"
    ];
  };
}
