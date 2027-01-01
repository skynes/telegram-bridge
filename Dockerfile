FROM node:22-alpine
# TDLib (prebuilt-tdlib, linux-x64-musl) links libstdc++ dynamically.
RUN apk add --no-cache libstdc++
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --include=optional --no-audit --no-fund \
    && node -e "const tdl = require('tdl'); tdl.configure({tdjson:require('prebuilt-tdlib').getTdjson()}); console.log(tdl.execute({_: 'getOption', name: 'version'}))"
COPY *.js LICENSE THIRD_PARTY.md ./
# A fresh named volume copies this directory's ownership.
RUN mkdir -p /data && chown node:node /data && chmod 0700 /data
ENV PORT=8083 TG_HOST=0.0.0.0 TG_DATA_ROOT=/data
EXPOSE 8083
USER node
CMD ["node", "server.js"]
