{
  lib,
  rustPlatform,
  importNpmLock,
  src,
  cargo-tauri,
  nodejs,
  pkg-config,
  wrapGAppsHook4,
  openssl,
  webkitgtk_4_1,
  glib-networking,
  git,
  curl,
  unzip,
  xdg-utils,
  texliveFull,
}:
rustPlatform.buildRustPackage {
  pname = "overtree";
  version = (builtins.fromTOML (builtins.readFile "${src}/src-tauri/Cargo.toml")).package.version;
  inherit src;

  cargoRoot = "src-tauri";
  buildAndTestSubdir = "src-tauri";
  cargoLock.lockFile = "${src}/src-tauri/Cargo.lock";
  preBuild = ''
    export LIBGIT2_NO_VENDOR=0
  '';

  npmDeps = importNpmLock {npmRoot = src;};

  nativeBuildInputs = [
    cargo-tauri.hook
    importNpmLock.npmConfigHook
    nodejs
    pkg-config
    wrapGAppsHook4
  ];

  buildInputs = [openssl webkitgtk_4_1 glib-networking];

  doCheck = false;

  preFixup = ''
    gappsWrapperArgs+=(
      --suffix PATH : ${lib.makeBinPath [git curl unzip xdg-utils texliveFull]}
    )
  '';

  meta = {
    description = "Desktop app for working on Overleaf (and any git-hosted) LaTeX projects locally";
    homepage = "https://github.com/EdemBey/overtree";
    mainProgram = "overtree";
    platforms = lib.platforms.linux;
  };
}
