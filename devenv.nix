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

    # Type-check the whole project (TypeScript). Replaces the old
    # node-syntax-check hook — tsc subsumes syntax checking for .ts files.
    tsc-typecheck = {
      enable = true;
      name = "tsc-typecheck";
      pass_filenames = false;
      entry = ''bash -c '[ -d node_modules ] || npm ci || exit 1; exec ./node_modules/.bin/tsc --noEmit' '';
    };

    # Run the test suite (node:test) on every commit and under `devenv test`
    # (CI). Self-installs dependencies on a fresh checkout; better-sqlite3
    # ships node-24 prebuilds, so no compiler is needed.
    npm-test = {
      enable = true;
      name = "npm-test";
      pass_filenames = false;
      entry = ''bash -c '[ -d node_modules ] || npm ci || exit 1; exec npm test' '';
    };
  };

  # Dev convenience: ensure dependencies exist when entering the shell.
  enterShell = ''[ -d node_modules ] || npm ci'';

  # pre-commit: for running the hooks by hand; nodejs: the node-syntax-check
  # hook and local development.
  packages = [
    pkgs.pre-commit
    pkgs.nodejs_24
  ];
}
