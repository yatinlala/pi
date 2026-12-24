# Appended to Gondolin init after the VFS mounts, before sandboxd starts.
# Alpine APKs are extracted without install scripts, as the image builder.
chmod 1777 /dev/shm /tmp /var/tmp
# Normalize image ownership only, never the mounted workspace or config.
chown -Rh root:root /bin /sbin /lib /usr /var /root
find /etc -path /etc/gondolin -prune -o -exec chown -h root:root {} +
# The other Nix commands are the same program under another name.
for name in build channel collect-garbage copy-closure daemon env hash instantiate prefetch-url shell store; do
    ln -s nix "/usr/bin/nix-$name"
done
chmod 4755 /usr/bin/sudo /usr/bin/seatd-launch
printf 'Defaults env_keep += "SSL_CERT_FILE CURL_CA_BUNDLE NIX_SSL_CERT_FILE"\npi ALL=(ALL) NOPASSWD: ALL\n' >> /etc/sudoers
chmod 440 /etc/sudoers
uid=$(stat -c %u /workspace)
adduser -D -u "$uid" -s /bin/bash pi
export USER=pi LOGNAME=pi SHELL=/bin/bash HOME=/home/pi XDG_RUNTIME_DIR=/run/user/$uid
mkdir -p "$XDG_RUNTIME_DIR" "$HOME/.config/direnv" "$HOME/.local/share"
chmod 700 "$XDG_RUNTIME_DIR"
# Keep approval errors visible without printing the dev shell diff every call.
printf '[global]\nhide_env_diff = true\nlog_filter = "^$"\n' > "$HOME/.config/direnv/direnv.toml"
ln -s /etc/pi/direnvrc "$HOME/.config/direnv/direnvrc"
ln -s /etc/pi/profile "$HOME/.bash_profile"
ln -s /cache/direnv/data "$HOME/.local/share/direnv"
chown -Rh pi:pi "$XDG_RUNTIME_DIR" "$HOME"
chmod 755 /usr/local/bin/desktop
dbus-uuidgen --ensure=/etc/machine-id

# Gondolin runs resize2fs as its first RPC on a resized COW disk.
mkdir /run/boot-bin
printf '%s\n' '#!/bin/sh' 'exec sudo -n /usr/sbin/resize2fs "$@"' > /run/boot-bin/resize2fs
chmod 755 /run/boot-bin/resize2fs
export PATH=/run/boot-bin:$PATH

# Drop privileges at the RPC boundary, including file I/O and PTY sessions.
# sandboxd needs to set the guest clock on resume.
chown pi /dev/virtio-ports/virtio-port
setcap cap_sys_time=ep /usr/bin/sandboxd
exec /sbin/su-exec pi /usr/bin/sandboxd
