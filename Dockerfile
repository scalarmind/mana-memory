# Mana Memory in a container. The store lives in the volume at /data.
FROM node:26-trixie-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY LICENSE.md README.md ./
RUN mkdir -p /data && chown node:node /data && chmod +x src/cli.ts && ln -s /app/src/cli.ts /usr/local/bin/mana
USER node
# Inside the container the server listens on every interface; compose.yaml
# publishes it on 127.0.0.1 of the machine only.
ENV MANA_STATE=/data/store MANA_HOST=0.0.0.0 MANA_PORT=8765 MANA_IN_CONTAINER=1
VOLUME ["/data"]
EXPOSE 8765
# The checks run each second until the first good one, so `up --wait` returns fast.
HEALTHCHECK --interval=30s --timeout=3s --start-period=30s --start-interval=1s CMD node -e "fetch('http://127.0.0.1:8765/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "/app/src/cli.ts"]
CMD ["serve"]
