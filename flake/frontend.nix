{
  perSystem = { config, pkgs, ... }: {
    packages.frontend-image = pkgs.callPackage ../frontend/image.nix { };
    packages.deploy = pkgs.writeShellApplication {
      name = "deploy";
      runtimeInputs = with pkgs; [
        nix
        skopeo
        openssh
        gettext
      ];
      text = builtins.readFile ../frontend/deploy.sh;
    };
    checks.frontend = config.packages.frontend-image.tests.smoke;
  };
}
