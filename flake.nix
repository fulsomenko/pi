{
  description = "pi (Earendil coding agent) + local extensions";

  # pi on the `stable` branch; flake.lock pins the exact rev. The nixpkgs
  # input follows pi's own lock node, so no second nixpkgs is fetched.
  inputs.pi.url = "github:earendil-works/pi/stable";
  inputs.nixpkgs.follows = "pi/nixpkgs";

  outputs = { self, pi, nixpkgs, ... }@inputs:
    let
      system = "x86_64-linux"; # host; pi declares this + aarch64-linux
      pkgs = nixpkgs.legacyPackages.${system};
      upstreamPiPkg = pi.packages.${system}.default;
      piPkg = pkgs.stdenvNoCC.mkDerivation {
        name = "pi-${upstreamPiPkg.version or "0"}-session-guard";
        dontUnpack = true;
        buildCommand = ''
          mkdir -p $out
          cp -rs ${upstreamPiPkg}/. $out/
          chmod -R u+w $out
          pkg=$out/lib/pi/node_modules/@earendil-works/pi-coding-agent
          rm -rf "$pkg/dist"
          cp -r ${upstreamPiPkg}/lib/pi/node_modules/@earendil-works/pi-coding-agent/dist "$pkg/dist"
          chmod -R u+w "$pkg/dist"
          ${pkgs.nodejs}/bin/node ${./patches/session-guard.mjs} "$pkg/dist/bundle/chunks"
          rm "$out/bin/pi"
          sed "s|${upstreamPiPkg}|$out|g" ${upstreamPiPkg}/bin/pi > "$out/bin/pi"
          chmod +x "$out/bin/pi"
        '';
      };
    in
    {
      apps.${system} = {
        default = { type = "app"; program = "${piPkg}/bin/pi"; };
        pi = { type = "app"; program = "${piPkg}/bin/pi"; };
      };
      packages.${system} = {
        default = piPkg;
        pi = piPkg;
      };

      # NixOS module that points pi at a custom model endpoint (Ollama, LM
      # Studio, vLLM, ...) by installing a models.json into the user's agent
      # directory. It is a plain NixOS module function (one args parameter,
      # returning {options, config}), so on the consumer side:
      #   imports = [ inputs.pi.nixosModules.agent ];
      # then set pi.agent.enable + pi.agent.user + pi.agent.baseUrl
      # + pi.agent.models.
      nixosModules.agent = import ./modules/agent.nix;

      # Authoring note (README.md has more):
      #   - pi loads .ts extensions at runtime via jiti -> NO build step needed.
      #   - run/author with:  nix run .#pi -- <args>
      #   - activate a local extension: link extensions/<name> into
      #     ~/.pi/agent/extensions/ (see README.md).
      # If you later want a Nix devShell too (when disk permits), add a
      # `nixpkgs` input and a `devShells` entry here that adds pi + nodejs.
    };
}
