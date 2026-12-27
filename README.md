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
