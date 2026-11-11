{
  inputs = {
    nixpkgs.url = "https://channels.nixos.org/nixpkgs-unstable/nixexprs.tar.zst";

    colmena = {
      url = "github:nix-community/colmena/v0.5.0";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    flake-parts.url = "github:hercules-ci/flake-parts";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    treefmt-nix.url = "github:numtide/treefmt-nix";
  };

  nixConfig = {
    extra-substituters = [ "https://pbx.cachix.org" ];
    extra-trusted-public-keys = [ "pbx.cachix.org-1:AG8JO+FDUzwhG+uBuBFYW+WEBzpDxU0Uy+Dpkw/Hih0=" ];
  };

  outputs =
    inputs:
    inputs.flake-parts.lib.mkFlake { inherit inputs; } {
      imports = [
        inputs.treefmt-nix.flakeModule

        ./flake
      ];

      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];

      perSystem =
        { system, pkgs, ... }:
        let
          rustToolchain = pkgs.rust-bin.nightly.latest.default.override { extensions = [ "rust-src" ]; };
        in
        {
          _module.args.pkgs = import inputs.nixpkgs {
            inherit system;
            overlays = [
              inputs.rust-overlay.overlays.default
              inputs.self.overlays.default
            ];
          };

          devShells.default = pkgs.mkShell {
            packages = with pkgs; [
              colmena
              docker-compose
              gh
              jq
              just
              nodejs_24
              openstackclient-full
              pnpm
              rustToolchain
              skopeo
            ];

            RUSTFLAGS = "";
          };

          treefmt.settings.global.excludes = [ "apps/web/src/client/routeTree.gen.ts" ];

          treefmt.programs = {
            actionlint.enable = true;
            deadnix.enable = true;
            nixfmt = {
              enable = true;
              strict = true;
            };
            oxfmt.enable = true;
            rustfmt = {
              enable = true;
              package = rustToolchain;
            };
            shellcheck.enable = true;
            shfmt.enable = true;
            # zizmor.enable = true;
          };
        };
    };
}
