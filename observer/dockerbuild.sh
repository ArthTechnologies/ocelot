#!/bin/bash

#if script is running with sudo privileges...
if [ $(id -u) -eq 0 ]; then
# Check the daemon is reachable at all
if docker info >/dev/null 2>&1; then

  # The image just copies ./build, so never ship one that has none.
  if ! CI= npm run build || [ ! -f build/index.js ]; then
    echo "npm run build failed or produced no build/index.js. Fix it and try again."
    exit 1
  fi

  # Building arm64 on an x86 host (or the reverse) needs QEMU emulation registered
  # with the kernel; without it the foreign-arch stage fails with "exec format error".
  # Registration is idempotent and lasts until reboot.
  echo "Registering QEMU emulation for linux/arm64 and linux/amd64..."
  if ! docker run --privileged --rm tonistiigi/binfmt --install arm64,amd64 >/dev/null; then
    echo "Could not register QEMU emulation (needs network access to pull tonistiigi/binfmt)."
    exit 1
  fi

  # Multi-platform images need a docker-container builder, not the default docker driver.
  if ! docker buildx inspect observer-multiarch >/dev/null 2>&1; then
    docker buildx create --name observer-multiarch --driver docker-container >/dev/null || exit 1
  fi

  echo "Building and pushing docker image (linux/amd64, linux/arm64)..."
  if ! docker buildx build --builder observer-multiarch --platform linux/amd64,linux/arm64 -t arthmc/observer:latest --push .; then
    echo "Build/push failed. Run 'sudo docker login' and try again."
    exit 1
  fi

  exit 0
else
    echo "Docker is not installed or not running."
fi
else
  echo "This script is not running with sudo privileges. Run 'sudo sh dockerbuild.sh' instead."
  exit 1
fi

