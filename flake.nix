{
  description = "A board where agents pin what needs the user";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAll = f: lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # No default package: neither plugin is the main one
      packages = forAll (pkgs: {
        # All its imports come from the host, so it needs no node_modules
        paseo-plugin = pkgs.runCommand "pinboard-paseo-plugin" { } ''
          cp -r ${
            lib.fileset.toSource {
              root = ./paseo;
              fileset = lib.fileset.unions [
                ./paseo/paseo-plugin.json
                ./paseo/OVERVIEW.md
                ./paseo/index.client.tsx
                ./paseo/index.server.ts
                ./paseo/client
                ./paseo/server
                ./paseo/shared
              ];
            }
          } $out
        '';
        claude-plugin = pkgs.runCommand "pinboard-claude-plugin" { } ''
          cp -r ${
            lib.fileset.toSource {
              root = ./claude-code;
              fileset = lib.fileset.unions [
                ./claude-code/.claude-plugin/plugin.json
                ./claude-code/.claude-plugin/icon.png
                ./claude-code/hooks
                ./claude-code/skills
                ./claude-code/types
                ./claude-code/README.md
              ];
            }
          } $out
          chmod -R u+w $out
          cp ${./LICENSE} $out/LICENSE
        '';
      });

      checks = forAll (pkgs: {
        inherit (self.packages.${pkgs.stdenv.hostPlatform.system})
          paseo-plugin
          claude-plugin
          ;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs ];
        };
      });
    };
}
