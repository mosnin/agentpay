# PassPay reference workers (verifier, provider, keeper). UNAUDITED. TESTNET ONLY.
# Adapted from examples/reference-agent/Dockerfile: non-root, no secrets baked in.
# Build from the repository root after `npm run protocol:build`:
#   docker build -f protocol/workers/Dockerfile -t passpay-workers .
# The image holds only the protocol SDK, the workers and the ABI JSON. It pins
# the SDK dependencies to the versions in package-lock.json. Keys are passed at
# run time through the env var named by --key-env (see compose.yaml), never in
# argv or in the image.
FROM node:22-alpine
RUN apk add --no-cache git
WORKDIR /service
RUN npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund \
      viem@2.56.3 tweetnacl@1.0.3 multiformats@9.9.0 ajv@8.20.0 ajv-formats@3.0.1 @noble/hashes@1.8.0 \
 && npm cache clean --force
COPY --chown=node:node protocol/sdk ./protocol/sdk
COPY --chown=node:node protocol/workers ./protocol/workers
COPY --chown=node:node protocol/contracts/artifacts/abi.json ./protocol/contracts/artifacts/abi.json
USER node
ENV HOME=/tmp
ENTRYPOINT ["node"]
CMD ["protocol/workers/keeper.mjs"]
