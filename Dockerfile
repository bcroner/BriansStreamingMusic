FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json server.js cli.js LICENSE ./
COPY src ./src
COPY public ./public
RUN mkdir /data && chown node:node /data
ENV DATA_DIR=/data NODE_ENV=production
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
