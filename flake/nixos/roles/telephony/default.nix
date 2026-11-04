{ pkgs, ... }:

{
  imports = [
    ./backend
    ./freeswitch
  ];

  environment.systemPackages = with pkgs; [
    broot
    hello
  ];

  system.stateVersion = "26.11";
}
