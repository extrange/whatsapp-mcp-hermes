{
  pkgs,
  ...
}:

{
  # Git hooks are installed by https://github.com/cachix/git-hooks.nix when the
  # devenv shell is entered. `devenv test` (also used in CI) runs them via the
  # devenv:git-hooks:run task, which fails the run (exit 1) on violations.
  # (The `enterTest` attribute is a no-op under devenv 2.4+, hence omitted;
  # hooks run through git-hooks.nix's task instead.)
  # The generated .pre-commit-config.yaml is not tracked (see .gitignore).
  git-hooks.hooks = {
    trim-trailing-whitespace.enable = true;
    end-of-file-fixer.enable = true;
    check-yaml.enable = true; # Parses YAML; workflow schema is checked by actionlint
    check-json.enable = true;
    check-added-large-files.enable = true;
    check-case-conflicts.enable = true;
    check-merge-conflicts.enable = true;
    detect-private-keys.enable = true;
    actionlint.enable = true;

    # Secret scanning of staged changes. gitleaks reads what is about to be
    # committed; trufflehog's git-hooks entry only scans commits after HEAD, so
    # it cannot block a leaked secret before it lands.
    gitleaks.enable = true;

    # Syntax-check staged ES modules. node --check takes a single file, hence
    # the bash loop wrapper.
    node-syntax-check = {
      enable = true;
      name = "node-syntax-check";
      files = "\\.mjs$";
      entry = ''bash -c 'for f in "$@"; do node --check "$f" || exit 1; done' --'';
    };
  };

  # pre-commit: for running the hooks by hand; nodejs: the node-syntax-check
  # hook and local development.
  packages = [
    pkgs.pre-commit
    pkgs.nodejs_24
  ];
}
