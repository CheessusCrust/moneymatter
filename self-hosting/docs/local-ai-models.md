# Connecting a local model server

MoneyMatter can run its AI features against any OpenAI-compatible server on
your own network: Ollama, vLLM, llama.cpp, LM Studio, or unsloth's tagged GGUF
builds. Two facts are worth knowing before you start — there is no `.env`
variable for this, and the address you save has to be reachable from *inside*
the backend container, not just from your own shell.

## Where this configuration lives

Connections belong to a user account, not to the deployment. You create them in
**Settings → AI settings → AI models tab → Add AI model**, and each one is
stored encrypted in the database (its API key with `APPLICATION_JWT_SECRET`,
like other user secrets). No config file or environment variable seeds them:
`GEMINI_API_KEY` and `ANTHROPIC_API_KEY` in `.env` only cover the server's
included models and are never used for a custom endpoint — see
[environment-reference.md](environment-reference.md).

## Addressing the server from Docker

`127.0.0.1` inside the backend container resolves to the container itself, not
to your machine:

| Server location        | Base URL to save                                      |
| ---------------------- | ----------------------------------------------------- |
| Same machine (Docker Desktop) | `http://host.docker.internal:<port>/v1`       |
| Another LAN machine    | its LAN address, e.g. `http://192.168.1.42:8888/v1`   |

On a self-hosted stack the hosted service's private-address restriction does
not apply, so plain `http` and LAN addresses are fine — see
[environment-reference.md](environment-reference.md#set-for-you).

## Fields in the add dialog

| Field      | What to enter                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| Provider   | Custom provider (OpenAI-compatible)                                                                 |
| Name       | Any label, e.g. `Local Qwen`                                                                        |
| Base URL   | `http://host.docker.internal:8888/v1`                                                              |
| Model      | The model ID your server lists — enter the exact string it serves (unsloth's llama.cpp builds report tags like `unsloth/Qwen4-35B-A3B-GGUF:UD-IQ1_S`) |
| API key    | Optional if your server runs without auth (Ollama's default); required when it answers `401`        |

Use **Test connection** before saving — it probes the endpoint, lists the
models your server reports via its `/models` route, and checks the key with a
real call.

## Slow local models

A large quantization can take minutes to answer one prompt before anything
streams out. One custom-endpoint call is aborted after 300 seconds by default;
raise `AI_CUSTOM_ENDPOINT_TIMEOUT_SECONDS` (max 3600) in `.env` if your server
needs more — see the table in [environment-reference.md](environment-reference.md).

## Checking reachability first

Probe from inside the backend container before configuring anything:

```sh
docker exec budget-tracker-prod-backend-1 wget -qO- http://host.docker.internal:8888/v1/models
```

| Result                 | Meaning                                                                     |
| ---------------------- | --------------------------------------------------------------------------- |
| JSON model list (200)  | Reachable — copy an exact model ID from the list                          |
| `401 Unauthorized`     | Reachable, authentication required — enter the key in the dialog           |
| Refused or timed out   | Wrong host/port, or the server is bound to a different interface          |

## Via the REST API (optional)

The same endpoints the Settings UI calls, under `/api/v1` and authenticated
with your session:

- `POST /user/settings/ai/connections` — body
  `{ "provider": "custom", "name": "...", "baseUrl": "http://host.docker.internal:8888/v1", "model": "...", "apiKey": "***" }`
- `POST /user/settings/ai/connections/test` — probe a saved connection
- `PUT /user/settings/ai/features/<feature>` with `{ "connectionId": "<id>" }` — make it the default for a feature (e.g. `categorization`)
