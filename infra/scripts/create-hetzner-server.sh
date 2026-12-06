#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAME="${NAME:-coolify-vps}"
IMAGE="${IMAGE:-ubuntu-24.04}"
TYPE="${TYPE:-cpx21}"
LOCATION="${LOCATION:-nbg1}"
SSH_KEY_NAME="${SSH_KEY_NAME:?Set SSH_KEY_NAME to the name of the SSH key in Hetzner Cloud.}"
USER_DATA_FILE="${USER_DATA_FILE:-$ROOT_DIR/cloud-init/ubuntu-24.04-coolify.yaml}"
LABELS="${LABELS:-role=coolify,env=production}"
FIREWALL="${FIREWALL:-}"

if ! command -v hcloud >/dev/null 2>&1; then
  echo "hcloud CLI is required. Install it first." >&2
  exit 1
fi

args=(
  server create
  --name "$NAME"
  --image "$IMAGE"
  --type "$TYPE"
  --location "$LOCATION"
  --ssh-key "$SSH_KEY_NAME"
  --user-data-from-file "$USER_DATA_FILE"
  --label "$LABELS"
)

# A server without a cloud firewall exposes every port Docker publishes
# (Coolify's dashboard on 8000 among them): Docker's own iptables rules
# bypass UFW. So a firewall is required, not optional.
if [[ -n "$FIREWALL" ]]; then
  args+=(--firewall "$FIREWALL")
elif [[ "${ALLOW_NO_FIREWALL:-}" != "1" ]]; then
  echo "Set FIREWALL to the name of a Hetzner Cloud firewall (hcloud firewall list)." >&2
  echo "It should allow 22, 80 and 443 only. To create the server without one anyway, set ALLOW_NO_FIREWALL=1." >&2
  exit 1
fi

echo "+ hcloud ${args[*]}"
hcloud "${args[@]}"
