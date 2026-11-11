# Runner image for the 8gent-code Validate job.
# node:20-bookworm lacks sudo, bubblewrap, ripgrep and google-chrome, and
# Validate fails (not skips) when any is missing. Baking them in keeps the
# docker executor boundary instead of falling back to a root-capable host.
#
# PINNED BY DIGEST
# ----------------
# The base is named by digest, not by tag. `node:20-bookworm` is a mutable
# name: the bytes under it can change at any moment, so two builds of this
# file a week apart can be different images, and the CI job that ran yesterday
# is not reproducible today. The digest below is the image this was measured
# against; changing it is a deliberate act, visible in the diff, rather than
# something that happens because a tag moved.
#
# The tag is kept alongside the digest so the line still reads as what it is.
FROM node:20-bookworm@sha256:8f693eaa7e0a8e71560c9a82b55fd54c2ae920a2ba5d2cde28bac7d1c01c9ba5

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends \
      sudo bubblewrap ripgrep ca-certificates curl gnupg git jq unzip xz-utils \
    && rm -rf /var/lib/apt/lists/*

# google-chrome from Google's own repo (amd64)
RUN install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

# the runner runs as root inside the container; sudo is a no-op wrapper
RUN printf '#!/bin/sh\nexec "$@"\n' > /usr/local/bin/sudo && chmod 755 /usr/local/bin/sudo

RUN node --version && rg --version | head -1 && bwrap --version && google-chrome --version
