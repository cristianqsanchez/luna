# Luna — spa reservation assistant on WhatsApp

Hono on Cloudflare Workers. One Worker answers the Meta WhatsApp webhook and runs the
reservation flow:

1. A customer writes, e.g. `hola tienes cita para mañana en la tarde`.
2. The LLM (nan, OpenAI-compatible) extracts the requested day / time / part of day.
3. The Worker reads Google Calendar free/busy for the next 14 days and counts bookings per
   slot (1 space per slot by default, 60-minute slots, Mon-Sat 9:00-19:00 America/Bogota).
4. If the exact requested time is free, the customer gets a confirmation CTA
   (`Sí, confirmar` / `Ver otras horas`). Otherwise the assistant offers the 3 nearest
   available spaces as reply buttons.
5. Tapping a button re-checks availability, creates the Google Calendar event and confirms.

Availability is configurable in one place: `src/config.ts` (`defaultSpaConfig`) and the
`SPA_*` vars in `wrangler.jsonc`.

## Layout

```
src/
  index.ts              Hono app: GET/POST /webhook, /health
  flow.ts               conversation flow (intent -> availability -> CTA/alternatives -> booking)
  config.ts             env bindings + spa availability config
  time.ts               timezone helpers (local wall time <-> UTC instants)
  slots.ts              slot generation, availability, nearest slots, Spanish labels
  llm/nan.ts            OpenAI-compatible chat client
  llm/intent.ts         prompt + strict JSON intent validation
  google/calendar.ts    service-account JWT, freebusy, event insert
  whatsapp/webhook.ts   challenge handshake, X-Hub-Signature-256, payload parsing
  whatsapp/client.ts    text / 3-button interactive messages, mark read
tests/                  unit + flow + HTTP integration tests (vitest)
```

Button ids carry the state (`confirm:<slot>`, `book:<slot>`, `more:<slot>`), so the Worker
needs no KV or Durable Object. The Google access token is cached in isolate memory.

## 1. Credentials

Copy `.dev.vars.example` to `.dev.vars` and fill it:

```bash
cp .dev.vars.example .dev.vars
```

### Google Calendar (service account)

1. In Google Cloud, create a project and enable the **Google Calendar API**.
2. Create a **service account** and a **JSON key** for it.
3. Copy `client_email` -> `GOOGLE_SERVICE_ACCOUNT_EMAIL` and `private_key` ->
   `GOOGLE_PRIVATE_KEY` (escaped `\n` is fine).
4. In Google Calendar, open the spa calendar -> **Settings and sharing** -> **Share with
   specific people** -> add the service account email with **Make changes to events**.
5. Copy the calendar id from **Integrate calendar** -> `GOOGLE_CALENDAR_ID`.

### LLM (nan)

Set `NAN_API_KEY` to your nan subscription key. `NAN_BASE_URL` (default
`https://api.nan.builders/v1`) must expose `POST /chat/completions` (OpenAI-compatible) and
`NAN_MODEL` picks the model.

### WhatsApp (Meta Cloud API)

1. Meta app dashboard -> WhatsApp -> API setup: copy the **temporary/permanent access
   token** (`WHATSAPP_TOKEN`) and the **phone number id** (`WHATSAPP_PHONE_NUMBER_ID`).
2. Copy **App settings -> Basic -> App secret** into `WHATSAPP_APP_SECRET`. Deliveries
   without a valid `X-Hub-Signature-256` are rejected with 401.
3. Choose any string for `WHATSAPP_VERIFY_TOKEN` and paste the same value in the webhook
   dialog.

## 2. Run locally and connect the webhook

```bash
npm install
npm run dev                      # http://localhost:8787
npx cloudflared tunnel --url http://localhost:8787   # or any https tunnel
```

Meta needs a public HTTPS URL answering the verification handshake:

- Callback URL: `https://<your-tunnel>/webhook`
- Verify token: the same value as `WHATSAPP_VERIFY_TOKEN`
- Subscribe to the **messages** webhook field.

Sanity check without Meta:

```bash
curl "http://localhost:8787/webhook?hub.mode=subscribe&hub.verify_token=<your verify token>&hub.challenge=123"
# -> 123
```

### Replay a message without Meta

While Meta keeps the app in development mode it does not deliver real messages. This sends a
Meta-shaped delivery signed with `WHATSAPP_APP_SECRET` from `.dev.vars`:

```bash
npm run replay:webhook -- --to 573001112233
npm run replay:webhook -- --to 573001112233 --text "hola tienes cita mañana en la tarde"
npm run replay:webhook -- --to 573001112233 --button "confirm:2027-01-06T15:00"
npm run replay:webhook -- --to 573001112233 --url https://<worker>.workers.dev/webhook
```

The Worker answers exactly as with Meta, and its replies go out through the WhatsApp API to
`--to` (that number must be on the test number's allowed recipient list).

## 3. Deploy

```bash
npx wrangler login
for name in WHATSAPP_TOKEN WHATSAPP_PHONE_NUMBER_ID WHATSAPP_VERIFY_TOKEN \
            WHATSAPP_APP_SECRET NAN_API_KEY \
            GOOGLE_SERVICE_ACCOUNT_EMAIL GOOGLE_PRIVATE_KEY GOOGLE_CALENDAR_ID; do
  npx wrangler secret put "$name"
done
npm run deploy
```

Then point the Meta webhook at `https://<worker>.<subdomain>.workers.dev/webhook` and
subscribe to `messages`. `GET /health` returns `{"ok":true}`.

## 4. Checks

```bash
npm run check:env               # valida .dev.vars (forma + llamadas reales a las 3 APIs)
npm run check:env -- --offline  # solo forma, sin red
npm test        # 86 tests: slots, timezones, webhook, Google, LLM, flow, HTTP routes, env checker
npm run typecheck
npx wrangler deploy --dry-run   # bundles the Worker without deploying
```

`scripts/check-env.ts` nunca imprime secretos (solo prefijo corto y longitud) y revisa:
forma de cada variable, que el token de WhatsApp pueda leer el número configurado, que el
LLM responda, y que la service account pueda leer el calendario (token + freeBusy). El
`WHATSAPP_APP_SECRET` solo se puede comprobar cuando Meta firma una entrega real.

## Behaviour details worth knowing

- **Time out of hours / past**: an exact time outside the opening windows is treated as
  unavailable; a date in the past is ignored and the next available spaces are offered.
- **Concurrent spaces**: a slot stays available while fewer than `SPA_SPACES` calendar
  events overlap it (default `1`: one appointment per slot). Bookings are re-checked right
  before the event is created, but Google
  Calendar has no transaction, so two customers confirming the same last space within the
  same second could both succeed.
- **Language**: customer replies are in Spanish; slot labels are deterministic (no locale
  dependent formatting).
- **Message types**: only text and button replies are understood; anything else gets a
  short question back.
