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
    in
    {
      packages = forAll (
        pkgs:
        let
          own = self.packages.${pkgs.stdenv.hostPlatform.system};
        in
        {
          default = own.pinboard;
          # The built view (web/dist), which serve finds at ../share/pinboard/web beside the binary
          view = pkgs.buildNpmPackage {
            pname = "pinboard-view";
            inherit version;
            src = lib.fileset.toSource {
              root = ./web;
              fileset = lib.fileset.unions [
                ./web/package.json
                ./web/package-lock.json
                ./web/build.mjs
                ./web/tsconfig.json
                ./web/src
                ./web/static
              ];
            };
            npmDepsHash = "sha256-P1xpwbWNcjBNLIewDHMgzWPdygPWtmu9regstFSblVs=";
            installPhase = ''
              runHook preInstall
              cp -r dist $out
              runHook postInstall
            '';
          };
          pinboard = pkgs.buildGoModule {
            pname = "pinboard";
            inherit version;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./go.mod
                ./main.go
                ./addrinuse.go
                ./addrinuse_windows.go
                ./detach.go
                ./detach_unix.go
                ./detach_windows.go
                ./internal
                # a test keeps the CSP of free-form frames in step with the view
                ./web/src/frame.ts
                # and the skill of the Claude Code bridge in step with the server instructions
                ./claude-desktop/skills/pinboard/SKILL.md
              ];
            };
            # no dependencies outside the standard library
            vendorHash = null;
            postInstall = ''
              mkdir -p $out/share/pinboard
              cp -r ${own.view} $out/share/pinboard/web
            '';
            meta = {
              description = "A board where agents pin what needs the user";
              mainProgram = "pinboard";
              platforms = lib.platforms.linux;
            };
          };
          # The Paseo plugin as a directory to register (agent-sandbox, Paseo module: plugins): the files of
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
          # claude-desktop/, with the setting Binary defaulting to the core of the same flake
          claude-plugin =
            pkgs.runCommand "pinboard-claude-plugin" { nativeBuildInputs = [ pkgs.jq ]; }
              ''
                cp -r ${
                  lib.fileset.toSource {
                    root = ./claude-desktop;
                    fileset = lib.fileset.unions [
                      ./claude-desktop/.claude-plugin/plugin.json
                      ./claude-desktop/hooks
                      ./claude-desktop/skills
                      ./claude-desktop/types
                      ./claude-desktop/README.md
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
          view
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
