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
      version = "0.0.0";
      # what the core reports: below every release, and in commit order among the builds of the flake
      stamp = "${version}-${self.lastModifiedDate}-${self.shortRev or self.dirtyShortRev or "unknown"}";
    in
    {
      packages = forAll (
        pkgs:
        let
          own = self.packages.${pkgs.stdenv.hostPlatform.system};
        in
        {
          default = own.pinboard;
          pinboard = pkgs.buildGoModule {
            pname = "pinboard";
            inherit version;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./go.mod
                ./go.sum
                ./main.go
                ./main_test.go
                ./addrinuse.go
                ./addrinuse_windows.go
                ./detach.go
                ./detach_unix.go
                ./detach_windows.go
                ./statelock_unix.go
                ./statelock_windows.go
                ./internal
                # a test keeps the skill of the Claude Code bridge in step with the server instructions
                ./claude-code/skills/pinboard/SKILL.md
              ];
            };
            # one dependency outside the standard library: docopt
            vendorHash = "sha256-+pMgaHB69itbQ+BDM7/oaJg3HrT1UN+joJL7BO/2vxE=";
            ldflags = [ "-X github.com/andsens/pinboard/internal/server.version=${stamp}" ];
            meta = {
              description = "A board where agents pin what needs the user";
              mainProgram = "pinboard";
              platforms = lib.platforms.linux;
            };
          };
          # The Paseo plugin as a directory to register (the `path` of a `plugins` entry in the Paseo `config.json`): the files of
          # paseo/package.json. Its imports are all from the host, so it needs no node_modules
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
            chmod -R u+w $out
            # The packaged plugin starts its own core unless the Binary setting names another
            echo 'export const DEFAULT_BINARY = "${own.pinboard}/bin/pinboard";' > $out/server/default-binary.ts
            # and is no dev plugin: it never runs the core from a checkout
            echo 'export const PACKAGED = true;' > $out/server/packaged.ts
          '';
          # The Claude Code plugin as a directory to load (CLAUDE_CODE_PLUGIN_DIRS, or --plugin-dir): the files of
          # claude-code/, with the setting Binary defaulting to the core of the same flake
          claude-plugin =
            pkgs.runCommand "pinboard-claude-plugin" { nativeBuildInputs = [ pkgs.jq ]; }
              ''
                cp -r ${
                  lib.fileset.toSource {
                    root = ./claude-code;
                    fileset = lib.fileset.unions [
                      ./claude-code/.claude-plugin/plugin.json
                      ./claude-code/hooks
                      ./claude-code/skills
                      ./claude-code/types
                      ./claude-code/README.md
                    ];
                  }
                } $out
                chmod -R u+w $out
                jq '.userConfig.binary.default = "${own.pinboard}/bin/pinboard"' \
                  $out/.claude-plugin/plugin.json > plugin.json
                mv plugin.json $out/.claude-plugin/plugin.json
                cp ${./LICENSE} $out/LICENSE
              '';
        }
      );

      checks = forAll (pkgs: {
        inherit (self.packages.${pkgs.stdenv.hostPlatform.system})
          pinboard
          paseo-plugin
          claude-plugin
          ;
      });

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.go
            pkgs.gopls
            pkgs.nodejs
          ];
        };
      });
    };
}
