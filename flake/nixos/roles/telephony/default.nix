{ pkgs, ... }:

{
  environment.systemPackages = with pkgs; [ hello ];

  system.stateVersion = "26.11";
}
