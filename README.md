# telegram-bridge

[MIT license](LICENSE) | [Third-party software](THIRD_PARTY.md)

[Contributing](CONTRIBUTING.md) · [Private security reports](SECURITY.md)

Optional agent access: run the separate `messenger-mcp` stdio server with
`MCP_TELEGRAM_URL`, `MCP_TELEGRAM_ACCOUNT`, `MCP_TELEGRAM_TOKEN` (TG_BRIDGE_KEY)
and `MCP_TELEGRAM_CHATS` (JSON alias to numeric chat ID string). Configure
these only in the trusted launcher. No MCP process is required by this service.

Telegram personal accounts via TDLib. This is not a Bot API server.
Runs as an independent HTTP service or an ESM library. No cloud account or
host integration required beyond the messaging provider itself.

## Run on Linux

Use Node.js 22+ on a local POSIX filesystem. Tests use a temporary empty volume,
synthetic credentials and a loopback server. They do not link a real account.

```sh
npm ci --ignore-scripts
npm test
umask 077
cp -n .env.example .env
```

Set `TG_APP_API_ID` and `TG_APP_API_HASH` from your own Telegram application.
Use two different random secrets (at least 32 characters) for `TG_BRIDGE_KEY`
and `TG_BRIDGE_DB_SECRET`. Set `TG_DATA_ROOT=./data` for local storage.
Generate each secret separately, e.g. `openssl rand -base64 32`. Keep secrets
out of shell history, source control and logs. For local development run
`node --env-file=.env server.js`. With variables already exported use `npm start`.
The default bind is `127.0.0.1:8083`.

## Docker

### Self-host on a PC or VPS

Use a reviewed checkout on your own Linux server or a PC with Linux containers.
Create `.env` from `.env.example` and set the secrets above **on that machine**.
Keep the file private (0600 on Linux). Use a separate Compose project per installation.
Do not run the native and container examples together.

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

The service listens only on host loopback. For a remote server forward that port
from your own PC over SSH; do not open it in the firewall:

```sh
ssh -N -L 127.0.0.1:8083:127.0.0.1:8083 user@your-server
```

Use a trusted owner client for the QR flow below, not an agent or chat window.
The HTTP service does not include a web dashboard. A running container is not a
linked account. Keep your PC awake for continuous service. `docker compose stop`
stops the service without deleting its volume or cancelling a server rental.
Use `docker compose start` to resume. Back up the stopped volume and keys separately
before upgrading. Never share a volume between writers.

### Single-container alternative

Use a dedicated named volume; set `TG_DATA_ROOT=/data` in the container.
The example overrides local bind settings in the template. It publishes only on loopback.

```sh
docker build -t telegram-bridge .
docker run --rm --env-file .env -e PORT=8083 -e TG_HOST=0.0.0.0 -e TG_DATA_ROOT=/data -p 127.0.0.1:8083:8083 -v telegram-bridge-data:/data telegram-bridge
```

## [HTTP contract](docs/openapi.yaml)

`GET /health` is unauthenticated and reports service status and session count.
All other routes require `Authorization: Bearer <TG_BRIDGE_KEY>`.
Check `GET /v1/users/example/status` before connecting. Start with
`POST /v1/users/example/login` and `{"method":"qr"}`, then poll status from
trusted owner UI code. Phone login uses `login`, `code` and `password`.
Use `POST .../chats` to list chats; `DELETE .../session` logs out. Logout is
not a full purge of the operations ledger.

`POST .../subscription` enables polling via `POST .../events` or delivery to
one fixed `TG_WEBHOOK_URL` with its own `TG_WEBHOOK_SECRET` (32+ characters).
Use HTTPS except on loopback. Verify the raw body with `verifyWebhook` and
`x-bridge-timestamp` / `x-bridge-signature`. Deduplicate events by ID; return
2xx only after acceptance. Restore the cursor with its epoch when polling.

Use JSON with `Content-Type: application/json` unless the contract calls for a
binary stream. Replace `example` with an opaque ID chosen by a trusted host.
A service token covers **all accounts on this instance**. Never pass it to a
browser or model. Check the owner, scope and consent before each call. Use
private networking and authenticated TLS across hosts. Keep one writer per
volume and retain its encryption key across restarts. Protect the entire
volume, including metadata and temporary media. Never share the directory
with another installation. Do not log request URLs, headers or bodies.

## Library

```js
import { formatMessage } from './index.js';
const message = formatMessage({ id: 1, chat_id: 42, date: 10,
  content: { _: 'messageText', text: { text: 'Example' } } });
console.log(message.text);
```
