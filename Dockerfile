FROM node:22-slim

RUN apt-get update && apt-get install -y python3 python3-pexpect openssh-client && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server/package*.json ./server/
RUN cd server && npm install --omit=dev

COPY web/package*.json ./web/
RUN cd web && npm install

COPY server/ ./server/
COPY web/ ./web/

RUN cd server && npm run build && \
    cd ../web && npm run build && \
    mkdir -p ../server/public && cp -r dist/* ../server/public/

WORKDIR /app/server
EXPOSE 3001
CMD ["node", "dist/server.js"]
