{
  description = "Desktop app for working on Overleaf (and any git-hosted) LaTeX projects locally";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = {
    self,
    nixpkgs,
  }: let
    systems = ["x86_64-linux" "aarch64-linux"];
    forAllSystems = f:
      nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
  in {
    packages = forAllSystems (pkgs: rec {
      overtree = pkgs.callPackage ./package.nix {src = self;};
      default = overtree;
    });
  };
}
