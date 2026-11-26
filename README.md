# Nebron Spaces Service (`spaces-service`)

Discord-style community servers microservice managing spaces, categories, text/voice channels, hierarchical roles, invites, bans, and permission overrides on port `4005`.

## Architecture
- **Runtime:** Fastify v5 + TypeScript
- **Database:** MongoDB (`nebron_spaces`)
- **Cache & Events:** Redis + Redis Streams (`nebron.events`)
- **Permissions:** `@nebron/permissions` vendored library (`resolvePermissions` bigint bitfield)
- **Integrations:** `chat-service` (`POST /internal/channels`) for text channels, `voice-service` (`POST /internal/spaces/:spaceId/channels/:chId/join`) for LiveKit voice channels, `auth-service` JWKS verification
- **Metrics:** `/metrics` Prometheus exposition placeholder, `/docs` OpenAPI Swagger UI
