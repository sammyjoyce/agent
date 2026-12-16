{
  description = "Beep Boop, a local agent CLI";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/3ec636362e1816bc2f0888fa0fa2c69f1bc9e504";
  # Only for the rust-analyzer release deslop-please is tested with.
  inputs.rust-overlay = {
    url = "github:oxalica/rust-overlay/8afee9fa8caa877a4feb65adc33e8d72f3747dc9";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = {
    self,
    nixpkgs,
    rust-overlay,
    ...
  }: let
    systems = ["aarch64-darwin" "x86_64-linux" "aarch64-linux"];
    eachSystem = nixpkgs.lib.genAttrs systems;
  in {
    darwinModules.default = import ./nix/module.nix {inherit self;};
    packages = eachSystem (system: let
      pkgs = import nixpkgs {inherit system;};
      embeddingRuntime = pkgs.llama-cpp.override {
        vulkanSupport = pkgs.stdenv.hostPlatform.isLinux;
        blasSupport = pkgs.stdenv.hostPlatform.isLinux;
      };
      embeddingModel = pkgs.fetchurl {
        url = "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/370f27d7550e0def9b39c1f16d3fbaa13aa67728/Qwen3-Embedding-0.6B-Q8_0.gguf";
        hash = "sha256-BlB8e0JohGnE5ymLCh4W3v8GyvKRzwpbJ4wwgknD5Dk=";
      };
      version = (builtins.fromTOML (builtins.readFile ./Cargo.toml)).package.version;
      runtimeFiles = pkgs.lib.fileset.unions [
        ./runtime/src
        ./runtime/scripts
        ./runtime/package.json
        ./runtime/package-lock.json
        ./runtime/tsconfig.json
      ];
      runtime = pkgs.buildNpmPackage {
        pname = "beep-boop-runtime";
        version = assert (builtins.fromJSON (builtins.readFile ./runtime/package.json)).version == version; version;
        src = pkgs.lib.fileset.toSource {
          root = ./runtime;
          fileset = runtimeFiles;
        };
        nodejs = pkgs.nodejs_26;
        npmDeps = pkgs.importNpmLock {npmRoot = ./runtime;};
        npmConfigHook = pkgs.importNpmLock.npmConfigHook;
        npmFlags = ["--ignore-scripts"];
        postBuild = ''
          npm prune --omit=dev --ignore-scripts --offline
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p "$out/lib/beep-boop-runtime/dist" "$out/lib/beep-boop-runtime/src/generated"
          cp -r dist/src "$out/lib/beep-boop-runtime/dist/"
          cp -r node_modules package.json "$out/lib/beep-boop-runtime/"
          cp src/generated/*.schema.json "$out/lib/beep-boop-runtime/src/generated/"
          runHook postInstall
        '';
      };
      runtimeChecks = runtime.overrideAttrs (_: {
        pname = "beep-boop-runtime-checks";
        src = pkgs.lib.fileset.toSource {
          root = ./runtime;
          fileset = pkgs.lib.fileset.unions [runtimeFiles ./runtime/test];
        };
        postInstall = ''
          cp -r dist/test "$out/lib/beep-boop-runtime/dist/"
        '';
      });
      cli = pkgs.rustPlatform.buildRustPackage {
        pname = "beep-boop";
        inherit version;
        src = pkgs.lib.fileset.toSource {
          root = ./.;
          fileset = pkgs.lib.fileset.unions [
            ./src
            ./tests
            ./examples
            ./Cargo.toml
            ./Cargo.lock
            ./ios/Tests/AgentCoreTests/Fixtures/tool-merge-traces.json
          ];
        };
        cargoLock.lockFile = ./Cargo.lock;
        cargoBuildFlags = ["--bin" "beep-boop"];
        nativeBuildInputs = [pkgs.makeWrapper];
        nativeCheckInputs = [pkgs.nodejs_26 pkgs.git pkgs.lsof pkgs.curl];
        AGENT_RUNTIME_PATH = "${runtime}/lib/beep-boop-runtime/dist/src/bridge.js";
        AGENT_SQLITE_VEC = "${pkgs.sqlite-vec}/lib/vec0${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}";
        preCheck = ''
          # Integration fixtures belong to checks, outside the installed runtime.
          ln -s ${runtimeChecks}/lib/beep-boop-runtime runtime
          patchShebangs tests/fixtures
          fixtureProfileFlags=()
          if [ "$cargoCheckType" != debug ]; then
            fixtureProfileFlags=(--profile "$cargoCheckType")
          fi
          cargo build --offline --target ${pkgs.stdenv.hostPlatform.rust.rustcTarget} \
            "''${fixtureProfileFlags[@]}" --example terminal-fixture
        '';
        postInstall = ''
          wrapProgram "$out/bin/beep-boop" \
            --set AGENT_RUNTIME_PATH "${runtime}/lib/beep-boop-runtime/dist/src/bridge.js" \
            --set AGENT_LLAMA_SERVER "${embeddingRuntime}/bin/llama-server" \
            --set AGENT_EMBEDDING_MODEL "${embeddingModel}" \
            --set AGENT_SQLITE_VEC "${pkgs.sqlite-vec}/lib/vec0${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}" \
            --prefix PATH : "${pkgs.lib.makeBinPath [pkgs.nodejs_26 pkgs.git pkgs.lsof pkgs.openssh pkgs.curl]}" \
            --suffix PATH : /run/current-system/sw/bin
        '';
      };
    in {
      default = cli;
      beep-boop = cli;
      inherit runtime embeddingModel embeddingRuntime;
      sqliteVec = pkgs.sqlite-vec;
    });
    apps = eachSystem (system: {
      default = {
        type = "app";
        program = "${self.packages.${system}.default}/bin/beep-boop";
        meta.description = "Beep Boop, an agent CLI with durable conversations and Rex workers";
      };
    });
    devShells = eachSystem (system: let
      pkgs = import nixpkgs {inherit system;};
      browserLibraries = pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux (with pkgs; [
        glib nspr nss at-spi2-core dbus cups expat libxcb libxkbcommon
        alsa-lib libdrm libgbm cairo pango systemdLibs fontconfig freetype stdenv.cc.cc.lib
        libx11 libxext libxcomposite libxdamage libxfixes libxrandr
      ]);
      # deslop-please's lints read `rust-analyzer scip`, and what they report
      # (such as how a crate root's symbols are named) depends on the analyzer
      # release. Upstream pins the one shipped with Rust 1.99.0; nixpkgs' newer
      # rust-analyzer fails deslop-please's end-to-end tests, so take that
      # release from rust-overlay, the source upstream's flake uses. It reads
      # the standard library of the shell's rustc, which is also 1.99.0.
      rustAnalyzer = pkgs.symlinkJoin {
        name = "rust-analyzer-1.99.0";
        paths = [(rust-overlay.lib.mkRustBin {} pkgs).stable."1.99.0".rust-analyzer];
        nativeBuildInputs = [pkgs.makeWrapper];
        postBuild = ''
          wrapProgram "$out/bin/rust-analyzer" \
            --set-default RUST_SRC_PATH "${pkgs.rustPlatform.rustLibSrc}"
        '';
      };
      # Architecture linter for agents (see AGENTS.md). Upstream's flake only
      # has a Linux dev shell, so build the pinned source here.
      deslopPlease = pkgs.rustPlatform.buildRustPackage {
        pname = "deslop-please";
        version = "0.1.4";
        src = pkgs.fetchFromGitHub {
          owner = "deterministic-machines";
          repo = "deslop-please";
          rev = "f678d10d6e6860e70900ceae919e2d769b0a11ae";
          hash = "sha256-S2z9Hq5rrD+NVeiSEE5/a76+ZvkUuLXUSbnvwV37Xk0=";
        };
        cargoHash = "sha256-f2fNM2ZklAofTsizFPzKeWVjzbdN3xN62HDiRKYzNRE=";
        nativeCheckInputs = [rustAnalyzer];
        # nixpkgs' cargoCheckHook sets CARGO_BUILD_TARGET, which outranks the
        # `build.target` that one of upstream's end-to-end tests writes to a
        # `.cargo/config.toml`. Run the same tests with --target only.
        checkPhase = ''
          runHook preCheck
          cargo test -j "$NIX_BUILD_CORES" --profile release --offline \
            --target ${pkgs.stdenv.hostPlatform.rust.rustcTarget}
          runHook postCheck
        '';
      };
      tools = {
        packages = with pkgs; [cargo rustc rustfmt clippy nodejs_26 pkg-config git curl lsof actionlint unzip wrangler]
          ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [pkgs.procps];
        AGENT_SQLITE_VEC = "${pkgs.sqlite-vec}/lib/vec0${pkgs.stdenv.hostPlatform.extensions.sharedLibrary}";
        shellHook = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
          export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath browserLibraries}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
        '';
      };
    in {
      default = pkgs.mkShell (tools
        // {
          packages = tools.packages ++ [deslopPlease rustAnalyzer];
          AGENT_LLAMA_SERVER = "${self.packages.${system}.embeddingRuntime}/bin/llama-server";
          AGENT_EMBEDDING_MODEL = self.packages.${system}.embeddingModel;
        });
      ci = pkgs.mkShell (tools
        // {
          packages = tools.packages ++ [pkgs.codex];
        });
    });
  };
}
