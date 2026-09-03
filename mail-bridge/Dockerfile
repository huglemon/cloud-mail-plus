# syntax=docker/dockerfile:1.7

FROM node:22.19.0-alpine AS dependencies

ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}

# Keep production dependency resolution on the same pnpm major/minor used to
# generate and verify this lockfile. Corepack's floating default can otherwise
# change install policy or lockfile semantics between identical builds.
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod

FROM node:22.19.0-alpine AS runtime

ENV NODE_ENV=production

RUN addgroup -S -g 10001 bridge \
    && adduser -S -D -H -u 10001 -G bridge bridge

WORKDIR /app

COPY --from=dependencies --chown=bridge:bridge /app/node_modules ./node_modules
COPY --chown=bridge:bridge package.json ./package.json
COPY --chown=bridge:bridge src ./src

USER bridge

EXPOSE 8080 2525

CMD ["node", "src/server.js"]
