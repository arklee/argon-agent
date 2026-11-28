FROM debian:bookworm-slim

ARG NODE_VERSION=24.11.1
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-server util-linux rsync ca-certificates curl xz-utils procps iproute2 \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x64 ;; arm64) arch=arm64 ;; \
      *) echo 'Unsupported Node architecture' >&2; exit 1 ;; \
    esac; \
    file="node-v${NODE_VERSION}-linux-${arch}.tar.xz"; \
    cd /tmp; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${file}"; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"; \
    grep "  ${file}\$" SHASUMS256.txt | sha256sum -c -; \
    mkdir /opt/node; \
    tar -xJf "$file" -C /opt/node --strip-components=1; \
    rm "$file" SHASUMS256.txt; \
    printf '%s\n' 'export PATH="/opt/node/bin:$PATH"' > /etc/profile.d/node.sh
# An empty password avoids a locked account; sshd permits public keys only.
RUN useradd --uid 1000 --create-home --shell /bin/sh argon \
    && passwd -d argon && mkdir -p /run/sshd \
    && rm -f /etc/ssh/ssh_host_*
COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh /usr/local/bin/testbed-entrypoint
RUN chmod 0755 /usr/local/bin/testbed-entrypoint
EXPOSE 22
ENTRYPOINT ["/usr/local/bin/testbed-entrypoint"]
