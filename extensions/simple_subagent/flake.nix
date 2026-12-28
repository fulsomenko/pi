{
  description = "Simple subagent for Pi";
  outputs = { self, nixpkgs }: {
    pi = nixpkgs.legacyPackages.${nixpkgs.versions.default} as pkgs;
    hello = pkgs.tarballFile {
      source = pkgs.shellScript {
        source = pkgs.writeFile {
          path = "src/index.ts";
          content = pkgs.readFile { path = "src/index.ts"; };
        }
      };
    };
  };
}