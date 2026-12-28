# Fleet Control — Madi Group

Company vehicles app linked to Cartrack (separate from HR and Provider Payments, same Supabase project).

- **App:** single `index.html` (GitHub Pages). Login = Provider Payments account; access via `frota_users`.
- **Engine:** Supabase edge function `frota-sync`, run every minute by pg_cron (`frota-sync-1min`).
  Reads `/vehicles/status` from all Cartrack accounts (credentials saved in HR → Settings → Cartrack),
  opens/closes workshop visits (geofence `frota_places`, Fares Auto Service), detects sudden fuel drops while parked,
  reads refuels from `/fuel/fills` every 10 min, sends alerts to Telegram (same bot) and `frota_alerts`.
- **Tables:** `frota_vehicles, frota_state, frota_readings, frota_places, frota_visits, frota_fuel_events, frota_alerts, frota_settings, frota_users`.

Phase 1 done: Cartrack link, vehicle register, Fares geofence (km + fuel in/out), refuel and fuel-drop alerts, idling at workshop.
Next: Phase 2 (maintenance history, oil/tyres/batteries, document expiry), Phase 3 (price comparison, dashboard).


## Driving behaviour and vehicle health (Dec 2026)
- **Events feed** (`/vehicles/{reg}/events?limit=1000`, every 3 min per active vehicle): speeding by speed zone (`frota_zones`, outside zones = road limit per vehicle class) with a tolerance, harsh braking / acceleration / cornering, idling (exact start/end), after-hours use (grouped sessions), power / tamper events. Stored in `frota_events` (one row per episode) and `frota_daily` (km, engine minutes, idling per day). Note: Cartrack's `road_speed` is always 60 in Mozambique, so it is not used.
- **Health** (`frota_health`, every 15 min): tracker silent > 26 h, not used for N working days (weekends + Mozambique holidays skipped), weak / critical battery while parked, not charging while driving (12 V and 24 V), low fuel, fuel sensor stuck at 0 L.
- **Alerts**: instant for severe speeding, long idling, power/tamper and new health issues; a daily Telegram summary at `resumo_hora`.
- Logic is pure in `engine/behave.js`; `engine/behave_test.mjs` replays real Cartrack days.
- History: `{op:'events_backfill', from, to, regs}` (key only).
