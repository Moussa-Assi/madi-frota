// Fleet Control — driving behaviour + vehicle health (pure functions, no I/O).
// processEvents(): turns Cartrack's raw event feed (/vehicles/{reg}/events) into episodes:
//   excesso (speeding vs zone limit), travagem / aceleracao / curva (harsh), ralenti (idling),
//   fora_horario (engine on outside working hours), energia (power / tamper), outro (unknown types).
// checkHealth(): conditions that harm the car — no signal, not used, weak battery, not charging, low fuel.
import { distM } from './detect.js';

const mins = (a, b) => (Date.parse(b) - Date.parse(a)) / 60000;
export const localParts = iso => { const d = new Date(Date.parse(iso) + 2 * 3600e3); return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours(), dow: d.getUTCDay() || 7 }; };
const ROUTINE = new Set(['PERIODIC_EVENT', 'MOTION_START', 'MOTION_END', 'IGNITION_ON', 'IGNITION_OFF', 'GPS_LOCK', 'GPS_LOST', 'IDLING_START', 'IDLING_END', 'IDLING_CONTINUE']);
const HARSH = { HARSH_BRAKING: 'travagem', HARSH_ACCELERATION: 'aceleracao', HARSH_CORNERING: 'curva', HARSH_TURN: 'curva', HARSH_TURNING: 'curva' };
const POWER = /POWER|BATTERY|TAMPER|DISCONN|JAM|PANIC|TOW|UNPLUG|BACKUP|CUT/i;

export function limitFor(lat, lng, classe, zones, cfg) {
  let z = null;
  if (lat != null) for (const x of zones) { const d = distM(lat, lng, x.lat, x.lng); if (d <= x.raio_m && (!z || d < z.d)) z = { x, d }; }
  const heavy = classe === 'pesado';
  if (z) return { lim: heavy ? +z.x.lim_pesado : +z.x.lim_ligeiro, zona: z.x.nome };
  return { lim: heavy ? +cfg.lim_estrada_pesado : +cfg.lim_estrada_ligeiro, zona: 'Estrada' };
}
export const workingHours = (iso, cfg) => {
  const p = localParts(iso), days = String(cfg.dias_uteis || '1,2,3,4,5').split(',').map(Number);
  const hol = String(cfg.feriados || '').split(',').map(x => x.trim());
  return days.includes(p.dow) && !hol.includes(p.day.slice(5)) && p.hour >= +cfg.hora_ini && p.hour < +cfg.hora_fim;
};

// e: { id, ts, desc, speed, odo_km, lat, lng, local, ignition, vext }   (sorted by ts, id)
// veh: { reg, classe, place: fn(lat,lng)->place|null }
// returns { st, rows: frota_events rows, days: {day: {...}}, alerts: [...] }
export function processEvents(st0, evs, veh, zones, cfg, nowIso, live = true) {
  const st = JSON.parse(JSON.stringify(st0 || {})), rows = [], days = {}, alerts = [];
  const tol = +cfg.tol_kmh || 0, grave = +cfg.excesso_grave_kmh || 30;
  const D = d => (days[d] ||= { odo_min: null, odo_max: null, ign_n: 0, primeiro: null, ultimo: null, ralenti_min: 0, motor_min: 0 });
  const closeFh = () => {
    const f = st.fh; if (!f) return; st.fh = null;
    const km = f.odo != null && f.odo_end != null ? +(f.odo_end - f.odo).toFixed(1) : null;
    if ((km != null && km < 0.5) && f.motor < 5) return;            // engine on a moment in the parking: ignore
    rows.push({ tipo: 'fora_horario', inicio: f.inicio, fim: f.fim || f.inicio, dur_min: +f.motor.toFixed(1), speed: f.vmax || null, limite: null, zona: null, lat: f.lat, lng: f.lng, local: f.local,
      gravidade: km != null && km >= 20 ? 'media' : 'info', ext: veh.reg + '|fora|' + f.id, extra: { km, arranques: f.n, fim_local: f.fim_local } });
  };
  const closeSpd = () => {
    const s = st.spd; if (!s) return; st.spd = null;
    const over = s.max - s.lim;
    rows.push({ tipo: 'excesso', inicio: s.inicio, fim: s.fim, dur_min: +Math.max(mins(s.inicio, s.fim), 0).toFixed(1), speed: s.max, limite: s.lim, zona: s.zona, lat: s.lat, lng: s.lng, local: s.local,
      gravidade: over >= grave ? 'alta' : over >= tol + 10 ? 'media' : 'info', ext: veh.reg + '|excesso|' + s.inicio, extra: { pontos: s.n } });
    if (live && over >= grave) alerts.push({ t: 'excesso', ...s });
  };
  for (const e of evs) {
    if (st.last_ts && (e.ts < st.last_ts || (e.ts === st.last_ts && +e.id <= +(st.last_id || 0)))) continue;
    const d = D(localParts(e.ts).day);
    if (e.odo_km != null && e.odo_km > 0) { d.odo_min = d.odo_min == null ? e.odo_km : Math.min(d.odo_min, e.odo_km); d.odo_max = d.odo_max == null ? e.odo_km : Math.max(d.odo_max, e.odo_km); }
    // engine minutes: time between consecutive events while ignition was on (gaps > 30 min ignored)
    if (st.prev_ign && st.prev_ts) { const g = mins(st.prev_ts, e.ts); if (g > 0 && g <= 30) { d.motor_min += g; if (st.fh && st.fh.open) st.fh.motor += g; } }
    if (st.fh && st.fh.open && e.speed > (st.fh.vmax || 0)) st.fh.vmax = +e.speed;
    if (e.ignition) { st.last_on = e.ts; if (!d.primeiro || e.ts < d.primeiro) d.primeiro = e.ts; if (!d.ultimo || e.ts > d.ultimo) d.ultimo = e.ts; }
    // voltage: system (12/24 V), parked level (≥ 2 h after engine off), running level (≥ 5 min after engine on)
    if (e.vext != null && +e.vext > 1) {
      const v = +e.vext; if (v > 20) st.v24 = true;
      // charging: only while driving (engine surely running), max one sample per minute
      if (e.ignition && +e.speed >= 10 && (!st.v_run || !st.v_run.length || mins(st.v_run[st.v_run.length - 1][0], e.ts) >= 1)) st.v_run = (st.v_run || []).concat([[e.ts, v]]).slice(-20);
      if (!e.ignition && st.off_since && mins(st.off_since, e.ts) >= 120) st.v_park = [e.ts, v];
    }
    const desc = String(e.desc || '');
    if (desc === 'IGNITION_ON') {
      d.ign_n++; st.on_since = e.ts; st.off_since = null;
      if (st.fh && mins(st.fh.fim, e.ts) > 60) closeFh();
      if (!workingHours(e.ts, cfg)) {
        if (st.fh) { st.fh.open = true; st.fh.n++; }
        else st.fh = { id: e.id, inicio: e.ts, fim: e.ts, odo: e.odo_km, odo_end: e.odo_km, lat: e.lat, lng: e.lng, local: e.local, motor: 0, n: 1, open: true };
      } else closeFh();
    }
    if (desc === 'IGNITION_OFF') {
      st.off_since = e.ts; st.on_since = null;
      if (st.fh && st.fh.open) Object.assign(st.fh, { open: false, fim: e.ts, odo_end: e.odo_km ?? st.fh.odo_end, fim_local: e.local });
      if (st.idle) desc_idle_end(e);
    }
    // speeding episodes (consecutive points over limit + tolerance, gaps ≤ 3 min)
    if (st.spd && mins(st.spd.fim, e.ts) > 3) closeSpd();
    if (e.ignition && e.speed != null && e.lat != null) {
      const { lim, zona } = limitFor(e.lat, e.lng, veh.classe, zones, cfg);
      if (+e.speed > lim + tol) {
        if (!st.spd) st.spd = { inicio: e.ts, fim: e.ts, max: +e.speed, lim, zona, lat: e.lat, lng: e.lng, local: e.local, n: 1 };
        else { st.spd.fim = e.ts; st.spd.n++; if (+e.speed > st.spd.max) Object.assign(st.spd, { max: +e.speed, lim, zona, lat: e.lat, lng: e.lng, local: e.local }); }
      } else if (st.spd && desc === 'PERIODIC_EVENT') closeSpd();
    }
    if (HARSH[desc] || /^HARSH/.test(desc)) {
      rows.push({ tipo: HARSH[desc] || 'brusco', inicio: e.ts, fim: e.ts, dur_min: null, speed: e.speed, limite: null, zona: null, lat: e.lat, lng: e.lng, local: e.local, gravidade: 'media', ext: veh.reg + '|' + desc + '|' + e.id, extra: { evento: desc } });
    } else if (desc === 'IDLING_START') {
      st.idle = { inicio: e.ts, lat: e.lat, lng: e.lng, local: e.local, alerted: false };
    } else if (desc === 'IDLING_CONTINUE') {
      if (!st.idle) st.idle = { inicio: e.ts, lat: e.lat, lng: e.lng, local: e.local, alerted: false };   // start was before our window
    } else if (desc === 'IDLING_END') {
      if (st.idle) desc_idle_end(e);
    } else if (POWER.test(desc)) {
      rows.push({ tipo: 'energia', inicio: e.ts, fim: e.ts, dur_min: null, speed: e.speed, limite: null, zona: null, lat: e.lat, lng: e.lng, local: e.local, gravidade: 'alta', ext: veh.reg + '|' + desc + '|' + e.id, extra: { evento: desc, vext: e.vext } });
      if (live) alerts.push({ t: 'energia', desc, ts: e.ts, local: e.local, vext: e.vext });
    } else if (desc && !ROUTINE.has(desc)) {
      rows.push({ tipo: 'outro', inicio: e.ts, fim: e.ts, dur_min: null, speed: e.speed, limite: null, zona: null, lat: e.lat, lng: e.lng, local: e.local, gravidade: 'info', ext: veh.reg + '|' + desc + '|' + e.id, extra: { evento: desc } });
    }
    st.prev_ign = !!e.ignition; st.prev_ts = e.ts; st.last_ts = e.ts; st.last_id = e.id;
  }
  function desc_idle_end(e) {
    const i = st.idle; st.idle = null;
    const dur = Math.max(mins(i.inicio, e.ts), 0);
    D(localParts(i.inicio).day).ralenti_min += dur;
    const pl = veh.place ? veh.place(i.lat, i.lng) : null;
    const thr = pl && pl.tipo === 'oficina' ? +cfg.idle_min || 5 : +cfg.idle_min_geral || 10;
    if (dur >= 3) rows.push({ tipo: 'ralenti', inicio: i.inicio, fim: e.ts, dur_min: +dur.toFixed(1), speed: null, limite: null, zona: pl ? pl.nome : null, lat: i.lat, lng: i.lng, local: i.local,
      gravidade: dur >= thr ? 'media' : 'info', ext: veh.reg + '|ralenti|' + i.inicio, extra: null });
    if (live && dur >= thr && !i.alerted) alerts.push({ t: 'ralenti', inicio: i.inicio, fim: e.ts, min: Math.round(dur), local: pl ? pl.nome : i.local });
  }
  // still idling at the end of the batch → alert once when it passes the threshold
  if (live && st.idle && !st.idle.alerted) {
    const pl = veh.place ? veh.place(st.idle.lat, st.idle.lng) : null;
    const thr = pl && pl.tipo === 'oficina' ? +cfg.idle_min || 5 : +cfg.idle_min_geral || 10;
    const m = mins(st.idle.inicio, nowIso);
    if (m >= thr && m < 240) { alerts.push({ t: 'ralenti', inicio: st.idle.inicio, fim: null, min: Math.round(m), local: pl ? pl.nome : st.idle.local }); st.idle.alerted = true; }
  }
  if (st.fh && !st.fh.open && mins(st.fh.fim, nowIso) > 60) closeFh();
  // close a speeding episode only when we are sure it ended (no new point for 3 min)
  if (st.spd && mins(st.spd.fim, nowIso) > 5) closeSpd();
  for (const k in days) { const x = days[k]; x.ralenti_min = +x.ralenti_min.toFixed(1); x.motor_min = +x.motor_min.toFixed(1); }
  return { st, rows, days, alerts };
}

// working days between the day after `fromIso` and yesterday (inclusive), skipping weekends/holidays
export function workingDaysSince(fromIso, nowIso, cfg) {
  const days = String(cfg.dias_uteis || '1,2,3,4,5').split(',').map(Number);
  const hol = new Set(String(cfg.feriados || '').split(',').map(s => s.trim()).filter(Boolean));
  let d = localParts(fromIso).day; const today = localParts(nowIso).day; let n = 0;
  for (let i = 0; i < 400; i++) {
    d = new Date(Date.parse(d + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
    if (d >= today) break;
    const dow = new Date(d + 'T12:00:00Z').getUTCDay() || 7;
    if (days.includes(dow) && !hol.has(d.slice(5))) n++;
  }
  return n;
}
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// v: vehicle row; s: frota_state row (ts = last report); b: behaviour state (det.b); returns active conditions
export function checkHealth(v, s, b, cfg, nowIso, open = new Set()) {
  const out = [], v24 = !!(b && b.v24), k = v24 ? 2 : 1, V = x => (+x).toFixed(1) + ' V';
  const T = x => v24 ? 2 * x - 0.4 : x, TC = x => v24 ? 2 * x - 1 : x;   // 24 V trackers read a little lower
  const hrs = s && s.ts ? (Date.parse(nowIso) - Date.parse(s.ts)) / 3600e3 : null;
  const noSignal = hrs != null && hrs >= +cfg.sem_sinal_h;
  if (noSignal) out.push({ tipo: 'sem_sinal', nivel: 'alta', valor: Math.round(hrs), titulo: `no signal for ${hrs >= 48 ? Math.floor(hrs / 24) + ' days' : Math.round(hrs) + ' h'}`,
    texto: `Last report ${s.ts}${s.local ? ' · ' + s.local : ''}${b && b.v_park ? ' · battery was ' + V(b.v_park[1]) : ''}. Tracker, wiring or battery problem — check the car.` });
  const lastOn = s && s.ignition ? nowIso : b && b.last_on;
  if (!noSignal && lastOn) {
    const wd = workingDaysSince(lastOn, nowIso, cfg);
    if (wd >= +cfg.sem_uso_dias) out.push({ tipo: 'sem_uso', nivel: wd >= +cfg.sem_uso_dias_alta ? 'alta' : 'media', valor: wd, titulo: `not used for ${wd} working days`,
      texto: `Engine last on ${lastOn}. A parked car drains its battery (tracker + alarm); start it or check why it is not used.` });
  }
  if (b && b.v_park && (Date.parse(nowIso) - Date.parse(b.v_park[0])) / 3600e3 <= 36) {
    const v0 = +b.v_park[1];
    if (v0 < T(+cfg.bat_critica)) out.push({ tipo: 'bateria', nivel: 'alta', valor: v0, titulo: `battery critical ${V(v0)}`, texto: `Parked voltage ${V(v0)} (normal ≥ ${V(12.4 * k)}). The car may not start — charge or replace the battery.` });
    else if (v0 < T(+cfg.bat_baixa + (open.has('bateria') ? 0.2 : 0))) out.push({ tipo: 'bateria', nivel: 'media', valor: v0, titulo: `battery weak ${V(v0)}`, texto: `Parked voltage ${V(v0)} (normal ≥ ${V(12.4 * k)}). Battery losing charge — test it at Fares.` });
  }
  if (b && b.v_run && b.v_run.length >= 10 && mins(b.v_run[0][0], b.v_run[b.v_run.length - 1][0]) >= 20 && (Date.parse(nowIso) - Date.parse(b.v_run[b.v_run.length - 1][0])) / 3600e3 <= 24) {
    const m = median(b.v_run.map(x => x[1]));
    if (m < TC(+cfg.carga_min)) out.push({ tipo: 'carga', nivel: 'alta', valor: m, titulo: `not charging ${V(m)} with engine on`, texto: `Running voltage ${V(m)} (normal ${V(13.6 * k)}–${V(14.6 * k)}). Alternator, belt or battery fault — the car will die on the road.` });
    else if (m > TC(+cfg.carga_max) + (v24 ? 1.5 : 0)) out.push({ tipo: 'carga', nivel: 'alta', valor: m, titulo: `over-charging ${V(m)}`, texto: `Running voltage ${V(m)} is too high — voltage regulator fault, it can damage the battery and electronics.` });
  }
  if (v.sensor_combustivel && +v.tanque_l > 0 && s && s.fuel_l != null && !noSignal && +s.fuel_l <= 0.5 && (open.has('sensor_combustivel') || (b && b.fuel_zero_since && (Date.parse(nowIso) - Date.parse(b.fuel_zero_since)) / 3600e3 >= 24))) {
    out.push({ tipo: 'sensor_combustivel', nivel: 'media', valor: 0, titulo: 'fuel sensor reads 0 L', texto: `The fuel sensor shows 0 L for more than a day while the car is used — sensor or calibration fault. Fuel drops and refuels cannot be checked for this car until Cartrack fixes it.` });
  } else if (v.sensor_combustivel && +v.tanque_l > 0 && s && s.fuel_l != null && !noSignal && +s.fuel_l > 0.5) {
    const pct = 100 * +s.fuel_l / +v.tanque_l;
    if (pct < +cfg.combustivel_min_pct + (open.has('combustivel_baixo') ? 10 : 0)) out.push({ tipo: 'combustivel_baixo', nivel: 'media', valor: Math.round(pct), titulo: `fuel low ${Math.round(+s.fuel_l)} L (${Math.round(pct)}%)`, texto: `Running near empty pulls dirt into the fuel pump and injectors — refuel.` });
  }
  return out;
}
