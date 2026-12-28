{
  description = "Simple subagent for Pi";
  outputs = { self, nixpkgs }: {
    pi = nixpkgs.legacyPackages.${nixpkgs.versions.default} as pkgs;
  };
}