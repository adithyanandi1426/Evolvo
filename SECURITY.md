# Security policy

## Supported releases

Security fixes are applied to the latest published container image and the current source branch.

## Reporting a vulnerability

Do not open a public issue for a security vulnerability. Report it privately to the repository maintainers through GitHub Security Advisories.

Include:

- Affected version or image tag
- Reproduction steps
- Impact
- Suggested mitigation, if available

## Deployment boundaries

Evolvo downloads and analyzes repository archives and executes Maven plugins and extensions. Analyze only repositories you trust.

- Run the container with the supplied non-root user and dropped capabilities.
- Keep `GITHUB_TOKEN` and `OPENAI_API_KEY` in a secret manager.
- Put public deployments behind TLS and authentication.
- Use gateway-level rate limiting for multiple replicas.
- Set `TRUST_PROXY=true` only behind a trusted reverse proxy that overwrites `X-Forwarded-For`.
- Do not expose the server directly to the internet without authentication and request controls.
