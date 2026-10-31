{ pkgs, ... }:

{
  environment.systemPackages = with pkgs; [
    broot
    hello
  ];

  services.freeswitch = {
    enable = true;
    package = pkgs.freeswitch-custom;

    # TODO: replace with checked-in config tree
    configTemplate = "${pkgs.freeswitch-custom.core}/share/freeswitch/conf/vanilla";
    configDir."autoload_configs/modules.conf.xml" = pkgs.runCommand "freeswitch-modules.conf.xml" { } ''
      substitute ${pkgs.freeswitch-custom}/share/freeswitch/conf/vanilla/autoload_configs/modules.conf.xml "$out" \
        --replace-fail 'module="mod_g729"' 'module="mod_bcg729"'
    '';
  };

  system.stateVersion = "26.11";
}
