#!/usr/bin/env bash
set -euo pipefail

if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_ENVIRONMENT:-} != github-hosted ||
      ${RUNNER_OS:-} != Linux || ${RUNNER_ARCH:-} != X64 ]]; then
  echo 'Playwright dependency setup requires a hosted Ubuntu QA runner.' >&2
  exit 1
fi

# The preceding mirror check verifies the Ubuntu source and its signing key.
# Playwright needs only these Ubuntu packages, so unrelated feeds cannot block APT.
config="$(sudo mktemp /etc/apt/apt.conf.d/99-sogrim-playwright.XXXXXXXX.conf)"
trap 'sudo rm -- "$config"' EXIT
sudo tee "$config" >/dev/null <<'APT'
Dir::Etc::sourcelist "sources.list.d/ubuntu.sources";
Dir::Etc::sourceparts "-";
APT

npx playwright install --with-deps "$@"
