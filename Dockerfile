# Mana Memory in a container. The store lives in the volume at /data.
FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# ONNX Runtime ships many builds; Mana Memory uses the two files that stay.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
  && find node_modules/onnxruntime-web/dist -type f ! -name ort.wasm.bundle.min.mjs ! -name ort-wasm-simd-threaded.wasm -delete
# The two models of the search by meaning, each from one pinned revision with its
# SHA-256: the one of Google (207 MB, huggingface.co/onnx-community) for a new store,
# and Granite (87 MB, huggingface.co/tooape) for a store that has it and for a small
# machine. Without a network here the image still builds, and the search uses words.
COPY src/local/meaning-model.ts ./fetch/local/
COPY src/model ./fetch/model
RUN node -e "import('/app/fetch/local/meaning-model.ts').then(async(m)=>{for(const one of Object.values(m.BUILT_IN_MODELS))await m.fetchModel('/app/models/'+one.folder,fetch,one.files,one.source)}).catch((e)=>{if(/not the expected/.test(e.message))throw e;console.error('The model was not fetched: '+e.message+' Later: mana meaning get')})" && rm -r fetch
COPY src ./src
COPY LICENSE.md README.md ./
COPY licenses ./licenses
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
