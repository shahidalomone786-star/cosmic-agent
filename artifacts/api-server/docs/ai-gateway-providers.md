# FreeLLMAPI and OmniRoute gateways

Pix's Cosmic Agent uses the existing server-side AI provider layer for both OpenAI-compatible gateways. Configure these values in the hosting environment and keep credentials in its secrets manager; they are never entered into browser storage or returned by the API.

| Variable | Purpose |
| --- | --- |
| `FREELLMAPI_BASE_URL` | FreeLLMAPI gateway base URL |
| `FREELLMAPI_API_KEY` | Optional FreeLLMAPI bearer credential; set it when the deployment requires authentication |
| `FREELLMAPI_MODEL_IDS` | Optional comma- or whitespace-separated model IDs for deployments without model discovery |
| `OMNIROUTE_BASE_URL` | OmniRoute gateway base URL |
| `OMNIROUTE_API_KEY` | Optional OmniRoute credential |
| `OMNIROUTE_AUTH_MODE` | Optional `bearer`, `x-api-key`, or `none`; defaults to bearer when a key is set and no authentication otherwise |
| `OMNIROUTE_MODEL_IDS` | Optional comma- or whitespace-separated model IDs for deployments without model discovery |

The base URL may include a path and may end in `/v1`; Cosmic Agent adds `/v1` when it is absent. Use an HTTP(S) URL without embedded credentials, query parameters, or fragments. The configured authentication value is sent only to that gateway: bearer mode uses `Authorization: Bearer`, and `x-api-key` mode uses the `X-API-Key` header.

The server discovers models from `/v1/models`, caches each catalog for five minutes, and refreshes on expiration or when the selector's refresh button is used. If discovery fails or returns no models, explicitly configured model IDs are used when available. Model IDs such as `auto` are only selectable when returned by the gateway or explicitly listed in its manual model IDs; Cosmic Agent does not invent models.

Gateway catalog records use provider-prefixed internal IDs to avoid collisions. The original model ID is sent unchanged to `/v1/chat/completions`. Chat requests, including streaming and OpenAI-style function tools, are sent only to the selected gateway. Cosmic Agent does not retry through another provider. Ruflo can use a selected gateway model directly, without cross-provider fallback.