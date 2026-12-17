# Node 24 runs the TypeScript file directly, so there is no build step and nothing to install
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src/server.ts src/
COPY files/ files/
# listen on all interfaces inside the container, not just 127.0.0.1
ENV HOST=0.0.0.0
EXPOSE 1234 1235
USER node
CMD ["node", "src/server.ts"]
