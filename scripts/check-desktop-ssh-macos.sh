#!/usr/bin/env bash
set -euo pipefail

assets=$1
temp=$(mktemp -d)
temp=$(cd "$temp" && pwd -P)
cleanup() {
  if [ -f "$temp/sshd.pid" ]; then sudo kill "$(cat "$temp/sshd.pid")" 2>/dev/null || true; fi
  rm -rf "$temp"
}
trap cleanup EXIT
mkdir "$temp/home"
ssh-keygen -q -t ed25519 -N '' -f "$temp/host"
ssh-keygen -q -t ed25519 -N '' -f "$temp/user"
port=$(node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')
printf '[127.0.0.1]:%s %s\n' "$port" "$(cat "$temp/host.pub")" > "$temp/known_hosts"

# Keep the test user's Papilot files separate and expose the CI Node install
# to the login shell. Only the disposable test key can run this command.
{
  printf 'export HOME=%q\n' "$temp/home"
  printf 'export PATH=%q:"$PATH"\n' "$(dirname "$(command -v node)")"
  printf '%s\n' 'printf profile-without-newline'
  printf '%s\n' 'exec /bin/bash -c "$SSH_ORIGINAL_COMMAND"'
} > "$temp/session.sh"

cat > "$temp/sshd.conf" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $temp/host
PidFile $temp/sshd.pid
AuthorizedKeysFile $temp/user.pub
AllowUsers $(id -un)
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM yes
AllowTcpForwarding local
AllowStreamLocalForwarding local
ForceCommand /bin/bash $temp/session.sh
EOF
cat > "$temp/ssh_config" <<EOF
Host papilot-ci
  HostName 127.0.0.1
  Port $port
  User $(id -un)
  IdentityFile $temp/user
  IdentitiesOnly yes
  UserKnownHostsFile $temp/known_hosts
EOF

sudo /usr/sbin/sshd -f "$temp/sshd.conf" -E "$temp/sshd.log"
tar -tzf "$assets/server.tgz" > "$temp/archive.txt"
if grep -qE '(^|/)\._' "$temp/archive.txt"; then
  echo 'The SSH package contains AppleDouble metadata.' >&2
  exit 1
fi
if ! PAPILOT_SSH_CONFIG="$temp/ssh_config" node --import tsx scripts/check-desktop-ssh.mts "$assets" "$temp/client.log" "$temp/home"; then
  sudo cat "$temp/sshd.log" >&2
  if [ -f "$temp/home/.local/share/papilot-ssh/data/backend.log" ]; then cat "$temp/home/.local/share/papilot-ssh/data/backend.log" >&2; fi
  exit 1
fi
