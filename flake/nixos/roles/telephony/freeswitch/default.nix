{ pkgs, ... }:

{
  services.freeswitch = {
    enable = true;
    package = pkgs.freeswitch-custom;
    configTemplate = ./conf;
  };
}
