// Fleet Control — pure detection step (no I/O). Used by the frota-sync edge function and by local tests.
// r = one Cartrack reading: { ts, lat, lng, speed, ignition, idling, km, fuel, fuel_ts }
// st = saved state of the vehicle; places = active geofences; cfg = frota_settings.
export function distM(a, b, c, d) {
  const R = 6371000, r = Math.PI / 180, x = (c - a) * r, y = (d - b) * r;
  const h = Math.sin(x / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(y / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const mins = (a, b) => (Date.parse(b) - Date.parse(a)) / 60000;

export function step(st0, r, places, cfg) {
  const st = { ...(st0 || {}) }, acts = [];
  const dropMin = +cfg.queda_min_l || 5, idleMin = +cfg.idle_min || 5;

  // ---- place (geofence). Leaving for less than saida_min (test drive) keeps the workshop visit open.
  const outMin = +cfg.saida_min || 120;
  let near = null;
  if (r.lat != null) for (const p of places) { const d = distM(r.lat, r.lng, p.lat, p.lng); if (d <= p.raio_m && (!near || d < near.d)) near = { p, d }; }
  if (near) {
    if (st.out_since) { acts.push({ t: 'test_drive', from: st.out_since, km: r.km != null && st.out_km != null ? +(r.km - st.out_km).toFixed(1) : null }); st.out_since = null; }
    if (st.place_id !== near.p.id) { st.place_id = near.p.id; if (near.p.tipo === 'oficina' && !st.visit_id) st.cand = { ts: r.ts, km: r.km, fuel: r.fuel }; }
    // a visit counts when the engine is switched off inside the geofence, or the vehicle stays stopped inside for visita_min (default 10) minutes
    // even with the engine on; driving past does not count. Entry time = arrival.
    if (st.cand && !st.visit_id) {
      if ((+r.speed || 0) < 5) { if (!st.cand.stop) st.cand.stop = r.ts; } else st.cand.stop = null;
      const why = !r.ignition ? 'motor' : st.cand.stop && mins(st.cand.stop, r.ts) >= (+cfg.visita_min || 10) ? 'tempo' : null;
      if (why) { acts.push({ t: 'visit_open', place: near.p, entrada: st.cand.ts, km: st.cand.km, fuel: st.cand.fuel, why }); st.cand = null; }
    }
  } else if (st.place_id) {
    const p = places.find(x => x.id === st.place_id);
    const far = !p || r.lat == null || distM(r.lat, r.lng, p.lat, p.lng) > p.raio_m + 60;
    if (far && !st.out_since) { st.out_since = r.ts; st.out_km = st.odometer_km ?? r.km; st.out_fuel = st.fuel_l ?? r.fuel; if (st.visit_id) acts.push({ t: 'left', km: st.out_km, fuel: st.out_fuel }); }
    if (!st.visit_id && far) { st.place_id = null; st.out_since = null; st.cand = null; }
    else if (st.out_since && mins(st.out_since, r.ts) >= outMin) {
      acts.push({ t: 'visit_close', saida: st.out_since, km: st.out_km, fuel: st.out_fuel });
      st.place_id = null; st.out_since = null;
    }
  }

  // ---- parked fuel watch (vehicles with a fuel sensor): a SUDDEN drop = ≥ dropMin litres lost within 60 min while not driving
  const moving = (+r.speed || 0) >= 5;
  if (moving && st.park_since && r.km != null && st.park_km != null && r.km - st.park_km > 0.3) {
    st.park_since = null; st.park_km = null; st.win = []; st.drop_open = null; st.drop_pending = null;
  }
  if (!moving && !st.park_since && r.fuel != null) { st.park_since = r.ts; st.park_km = r.km; st.win = []; }
  const newFuel = r.fuel != null && r.fuel_ts && r.fuel_ts !== st.fuel_ts;
  if (st.park_since && newFuel) {
    const all = st.win || [], old = all.filter(w => mins(w[0], r.ts) > 60);
    let win = (old.length ? [old[old.length - 1]] : []).concat(all.filter(w => mins(w[0], r.ts) <= 60));   // keep the level just before the window
    if (win.length && r.fuel > Math.max(...win.map(w => w[1])) + 3) { win = []; st.drop_open = null; st.drop_pending = null; }   // refuel → new baseline
    win.push([r.ts, r.fuel, r.ignition ? 1 : 0]);
    let top = win[0]; for (const w of win) if (w[1] > top[1]) top = w;
    const allow = 3 * win.filter(w => w[2]).length / win.length;                 // engine on while parked: up to 3 L/h
    const kmMoved = r.km != null && st.park_km != null ? r.km - st.park_km : 0;
    if (st.drop_open) {
      if (r.fuel < st.drop_open.depois - 0.2) { st.drop_open.depois = r.fuel; st.drop_open.fim = r.ts; acts.push({ t: 'drop_update', litros: +(st.drop_open.antes - r.fuel).toFixed(2), depois: r.fuel, fim: r.ts }); }
      else if (mins(st.drop_open.fim, r.ts) >= 30) { st.drop_open = null; win = [[r.ts, r.fuel, r.ignition ? 1 : 0]]; }   // drop finished
    } else if (top[1] - r.fuel - allow >= dropMin && kmMoved < 1) {
      if (st.drop_pending != null || top[1] - r.fuel >= 2 * dropMin) {      // big drop, or confirmed by a 2nd fuel reading → real, not sensor noise
        st.drop_open = { antes: top[1], depois: r.fuel, inicio: top[0], fim: r.ts };
        acts.push({ t: 'drop_new', litros: +(top[1] - r.fuel).toFixed(2), antes: top[1], depois: r.fuel, inicio: top[0], fim: r.ts, ignition: !!r.ignition });
        st.drop_pending = null;
      } else st.drop_pending = r.fuel;
    } else st.drop_pending = null;
    st.win = win;
  }

  // ---- idling
  if (r.idling) { if (!st.idle_since) { st.idle_since = r.ts; st.idle_alerted = false; } }
  else { st.idle_since = null; st.idle_alerted = false; }
  if (st.idle_since && !st.idle_alerted && mins(st.idle_since, r.ts) >= idleMin) {
    const here = places.find(x => x.id === st.place_id);
    if (cfg.idle_alert_where === 'sempre' || (here && here.tipo === 'oficina')) { acts.push({ t: 'idle', min: Math.round(mins(st.idle_since, r.ts)), place: here || null }); st.idle_alerted = true; }
  }

  // ---- store a reading only when something changed (or every 15 min)
  const moved = st.lat != null && r.lat != null ? distM(st.lat, st.lng, r.lat, r.lng) : 1e9;
  if (!st.last_reading_ts || mins(st.last_reading_ts, r.ts) >= 15 || moved > 50 || st.ignition !== r.ignition || (r.fuel != null && Math.abs((st.fuel_l ?? -99) - r.fuel) >= 0.5)) { acts.push({ t: 'reading' }); st.last_reading_ts = r.ts; }

  Object.assign(st, { ts: r.ts, lat: r.lat, lng: r.lng, speed: r.speed, ignition: r.ignition, idling: r.idling, odometer_km: r.km, fuel_l: r.fuel ?? st.fuel_l, fuel_ts: r.fuel_ts ?? st.fuel_ts });
  return { st, acts };
}
