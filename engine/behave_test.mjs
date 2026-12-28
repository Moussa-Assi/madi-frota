import { processEvents, checkHealth, workingDaysSince } from './behave.js';
import fs from 'fs';
const cfg = { tol_kmh: 10, excesso_grave_kmh: 30, lim_estrada_ligeiro: 100, lim_estrada_pesado: 80, idle_min: 5, idle_min_geral: 10, dias_uteis: '1,2,3,4,5', hora_ini: 6, hora_fim: 20,
  feriados: '01-01,12-25', sem_sinal_h: 26, sem_uso_dias: 2, sem_uso_dias_alta: 5, bat_baixa: 12.2, bat_critica: 11.8, carga_min: 13, carga_max: 15, combustivel_min_pct: 15 };
const zones = [{ nome: 'Maputo / Matola (cidade)', lat: -25.935, lng: 32.535, raio_m: 15000, lim_ligeiro: 60, lim_pesado: 60 }];
const ts = s => s.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00');
const load = f => JSON.parse(fs.readFileSync('./testdata/' + f)).map(a => ({ id: a[0], ts: new Date(ts(a[1])).toISOString(), desc: a[2], speed: a[3], odo_km: a[4] / 1000, lat: a[5], lng: a[6], local: a[7], ignition: a[8], vext: a[9] }))
  .sort((x, y) => x.ts < y.ts ? -1 : x.ts > y.ts ? 1 : x.id - y.id);
function run(name, evs, classe) {
  const veh = { reg: name, classe, place: () => null };
  const full = processEvents({}, evs, veh, zones, cfg, new Date(Date.parse(evs.at(-1).ts) + 3600e3).toISOString(), true);
  // live: 3-minute windows, with overlap (re-sent events must be skipped)
  let st = {}, rows = [], alerts = [];
  const t0 = Date.parse(evs[0].ts), t1 = Date.parse(evs.at(-1).ts) + 3600e3;
  for (let t = t0; t <= t1; t += 180e3) {
    const win = evs.filter(e => Date.parse(e.ts) >= t - 240e3 && Date.parse(e.ts) < t);
    const r = processEvents(st, win, veh, zones, cfg, new Date(t + 30e3).toISOString(), true); st = r.st; rows.push(...r.rows); alerts.push(...r.alerts);
  }
  const key = r => r.ext;
  const a = full.rows.map(key).sort().join(), b = [...new Map(rows.map(r => [r.ext, r])).keys()].sort().join();
  console.log(`\n== ${name}: ${evs.length} events → ${full.rows.length} episodes; live windows same: ${a === b}`);
  for (const r of full.rows.filter(r => r.tipo !== 'outro')) console.log(r.tipo.padEnd(12), r.inicio.slice(5, 19), 'v=' + (r.speed ?? ''), 'lim=' + (r.limite ?? ''), 'dur=' + (r.dur_min ?? ''), r.gravidade, (r.local || '').slice(0, 40));
  console.log('days', JSON.stringify(full.days));
  console.log('alerts(live)', alerts.map(x => x.t + ' ' + (x.min ?? x.max ?? '')).join(' | '));
  console.log('state v24', full.st.v24, 'v_park', full.st.v_park, 'v_run n', full.st.v_run?.length, 'last_on', full.st.last_on);
  return full.st;
}
const s1 = run('AOV306MC', load('ev24870.json'), 'ligeiro');
run('AKT109MC-22oct', load('ev24822.json'), 'pesado');
run('AKT109MC-9nov', load('ev24872.json'), 'pesado');
console.log('\nworking days since Fri 26 Dec → Wed 31 Dec:', workingDaysSince('2026-12-26T10:00:00Z', '2026-12-31T08:00:00Z', cfg));
console.log('working days since Wed 24 Dec → Mon 29 Dec (25 Dec holiday):', workingDaysSince('2026-12-24T10:00:00Z', '2026-12-29T08:00:00Z', cfg));
console.log(checkHealth({ sensor_combustivel: true, tanque_l: 42 }, { ts: '2026-12-25T14:00:00Z', fuel_l: 3, ignition: false }, { last_on: '2026-12-22T10:00:00Z', v_park: ['2026-12-27T10:00:00Z', 11.9], v_run: Array(6).fill(['2026-12-27T09:00:00Z', 12.6]) }, cfg, '2026-12-27T12:00:00Z'));
console.log(checkHealth({ sensor_combustivel: true, tanque_l: 42 }, { ts: '2026-12-27T11:50:00Z', fuel_l: 3, ignition: false }, { last_on: '2026-12-22T10:00:00Z', v_park: ['2026-12-27T10:00:00Z', 11.6], v_run: Array(6).fill(['2026-12-27T09:00:00Z', 12.6]) }, cfg, '2026-12-27T12:00:00Z').map(x=>x.tipo+':'+x.nivel+' '+x.titulo));
