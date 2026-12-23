# Install Evolvo

## Choose an installation path

### Native installation

Requirements:

- Node.js 20 or newer
- Apache Maven (`mvn` or `mvn.cmd`)
- Network access to GitHub, Maven Central, OSV, and optional AI providers

```sh
npm install
npm run setup
npm run verify
npm start
```

This path works on Windows, Linux, and macOS. `npm run setup` creates `.env` with loopback defaults and verifies Maven.

Set `MAVEN_CMD` when Maven is not on `PATH`:

```sh
MAVEN_CMD=/absolute/path/to/mvn npm run setup
```

### Docker installation

Requirements:

- Docker Engine 24 or newer with the Compose plugin
- 2 GB RAM available to the container
- Network access to GitHub, Maven Central, OSV, and optional AI providers

## Docker quick start

```sh
cp .env.example .env
docker compose up -d
```

Open `http://localhost:3000`.

The first analysis downloads Maven dependencies and may take longer. Maven artifacts are cached in the `evolvo-maven-cache` volume.

## Configuration

| Variable | Default | Purpose |
|---|---:|---|
| `HOST` | `0.0.0.0` | Listener address |
| `PORT` | `3000` | Listener port |
| `GITHUB_TOKEN` | empty | Optional fine-grained GitHub token for private repository access and higher API limits |
| `MAX_CONCURRENT_ANALYSES` | `2` | Maximum simultaneous Maven scans |
| `ANALYSIS_RATE_LIMIT_PER_MINUTE` | `5` | Per-client analysis requests per minute |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` from a configured reverse proxy |
| `OPENAI_API_KEY` | empty | Optional OpenAI-compatible provider credential |
| `OPENAI_MODEL` | empty | Optional provider model |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Optional provider endpoint |

Never commit `.env`. Keep `GITHUB_TOKEN` and `OPENAI_API_KEY` in a secret manager for production.

## Run from GHCR

```sh
docker pull ghcr.io/<owner>/evolvo:latest
docker run --rm -p 3000:3000 \
  -e HOST=0.0.0.0 \
  -e PORT=3000 \
  -e GITHUB_TOKEN \
  -v evolvo-maven-cache:/home/appuser/.m2 \
  ghcr.io/<owner>/evolvo:latest
```

The GHCR image is published by the release workflow for `linux/amd64` and `linux/arm64`.

## Verify

```sh
curl -fsS http://localhost:3000/health
docker compose ps
docker compose logs -f evolvo
```

For native installation:

```sh
npm run verify
```

## Upgrade

```sh
docker compose pull
docker compose up -d
```

## Security notes

- Analyze repositories you trust because Maven plugins and extensions execute during dependency resolution.
- The container runs as UID 10001 with dropped Linux capabilities and no new privileges.
- The application has no database and stores reports in memory for 30 minutes.
- A public deployment should place Evolvo behind TLS, authentication, and a reverse proxy or gateway.
- The built-in rate limit is process-local; use a shared gateway limiter for multiple replicas.
- Set `TRUST_PROXY=true` only when the application is behind a trusted reverse proxy that overwrites `X-Forwarded-For`.
