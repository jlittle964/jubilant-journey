FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir /data && chown 99:100 /data
# Unraid's nobody:users, so files in appdata have the usual owner.
USER 99:100
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=10s CMD wget -qO /dev/null http://127.0.0.1:8080/health || exit 1
CMD ["node", "src/server.js"]
