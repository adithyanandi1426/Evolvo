FROM node:20-alpine AS runtime

LABEL com.azure.containerizationassist.createdby="containerization-assist"

WORKDIR /app

RUN apk add --no-cache maven openjdk17-jre \
    && addgroup -S appgroup \
    && adduser -S -D -u 10001 -G appgroup appuser \
    && mkdir -p /home/appuser/.m2/repository \
    && chown -R appuser:appgroup /home/appuser /app

COPY --chown=appuser:appgroup package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY --chown=appuser:appgroup server.mjs cli.mjs ./
COPY --chown=appuser:appgroup lib ./lib
COPY --chown=appuser:appgroup public ./public

ENV HOST=0.0.0.0
ENV PORT=3000
ENV MAVEN_OPTS="-Dmaven.repo.local=/home/appuser/.m2/repository"

USER appuser

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --spider -q "http://127.0.0.1:${PORT}/health" || exit 1

CMD ["node", "server.mjs"]
