# Spa WhatsApp reservation assistant — MVP

Hono on Cloudflare Workers. Three integrations: WhatsApp Cloud API, an OpenAI-compatible
LLM gateway (nan), Google Calendar (service account). Spec is below; log is last.

## Specs

S1: Flow example, verbatim: customer sends "hola tienes cita para mañana en la tarde"; the LLM
understands the time request; the assistant searches Google Calendar for available spaces; if
the space is available the assistant sends a confirmation CTA; otherwise it sends 3 available
spaces near the desired time.

S2: Three integrations: Google Calendar, an LLM (nan subscription, OpenAI-compatible gateway:
`NAN_API_KEY`, `NAN_BASE_URL`, `NAN_MODEL`), and the WhatsApp integration (Meta Cloud API).

S3: Stack: Hono, deployed on Cloudflare Workers.

S4: The Meta webhook must answer the GET verification handshake (`hub.mode`, `hub.verify_token`,
`hub.challenge`) and accept POST message deliveries, rejecting ones that fail
`X-Hub-Signature-256` validation.

S5: Availability model (decided with the user): fixed 60-minute slots, Mon-Sat 9:00-19:00,
timezone `America/Bogota`, 1 space per slot by default (L4-L5), each booking is a Google
Calendar event. All of it lives in one config file/env.

S6: Google Calendar access (decided with the user): service account shared into the spa
calendar (`GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY`, `GOOGLE_CALENDAR_ID`), no OAuth
flow.

## Tasks

- T1 — scaffold: package.json, wrangler.jsonc, tsconfig, vitest, config + env, .gitignore | S3, S5 | done `7603ab6`
- T2 — Meta webhook + WhatsApp client: challenge, signature, payload parsing, text and 3-button send, mark read | S4, S2 | done `e38ba7d`
- T3 — slot engine: tz-aware slot generation, availability with concurrent spaces, nearest slots, es labels | S5, S1 | done `7603ab6`
- T4 — Google Calendar provider: service-account JWT (RS256), token cache, freebusy, event insert | S6, S2 | done `b9ec438`
- T5 — LLM intent parser: nan chat completions, strict JSON intent validation | S2, S1 | done `7ee724f`
- T6 — conversation flow + Hono routes: understand -> availability -> confirmation CTA / 3 alternatives -> booking | S1, S3, S4 | done `a69ac65`
- T7 — docs + deploy config: README, .dev.vars.example, deploy checklist | S2, S3, S4 | done (see git log)
- T8 — one space per slot default + button/send milestone logs | S5 | done (inline, no commit)

## Log

L1: "Lets build a spa's reservation assistant via whatsapp mvp, we are going to have 3 integrations: Google Calendar, an LLM and the Whatsapp integration. Here is a flow example: a customer send a message "hola tienes cita para mañana en la tarde" -> the LLM has to understand the time request -> search on Google calendar the availables spaces to reservate. If the space is available our assistant has to send a confirmation CTA, otherwise send 3 available spaces near to the desired time. As stack I'm thinking in Hono and deploying on cloudflare. As LLM I have a nan subscription so we can test with that and about the meta api I already tried with a whatsapp test number and now it's asking for a webhook"

L2 (answers to the planning questions): LLM access = nan OpenAI-compatible gateway; Google access =
service account + shared calendar; availability = fixed slots inside business hours;
timezone + hours = America/Bogota, Mon-Sat 9:00-19:00, 60-min slots, 3 concurrent spaces.

L3 (evidence, 2026-12-28): `npm test` -> 7 files, 69 tests passed; `npm run typecheck` clean;
`npx wrangler deploy --dry-run --outdir dist` -> Total Upload 94.74 KiB / gzip 25.35 KiB.
Reading `.env.local` was blocked by the safety policy, so the Worker reads its secrets from
`.dev.vars` / `wrangler secret put` (see `.dev.vars.example` and README).
Deploy, Meta webhook registration and live credentials are the user's remaining step.

L4: "te lo explico, envie un mensaje preguntando por una cita el 30, el menu interactivo me ofrecio el 30 a las 11 am, luego pregunte si habia una cita para el 30 a las 11 am y me dijo que si habia cuando ya habia una reserva y me dejo confirmar la cita y ahora hay dos citas a la misma hora en el calendario"

L5 (decision): "Un solo espacio por franja (spaces = 1)" — Cambio SPA_SPACES a 1 en wrangler.jsonc, el default en config.ts, la doc, y agrego un test de regresión: una segunda reserva a la misma hora se rechaza y ofrece alternativas. También añado los logs faltantes en botones y envíos.

L6 (evidence, T8): RED observed on 4 new tests (default single space, one-booking text/button rejection, button+send logs); after the change `npm test` -> 9 files, 86 tests passed; `npm run typecheck` clean. No commit (small path).
