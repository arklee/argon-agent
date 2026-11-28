#!/bin/sh
set -eu
install -d -m 0700 -o argon -g argon /home/argon/.ssh
install -m 0600 -o argon -g argon /tmp/argon-authorized_keys /home/argon/.ssh/authorized_keys
ssh-keygen -A
exec /usr/sbin/sshd -D -e
