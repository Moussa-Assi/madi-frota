// frota-sync — Fleet Control engine (Madi Group).
// Every minute (pg_cron → pg_net, key FROTA_KEY): reads /vehicles/status from every Cartrack account,
// keeps the live state, stores readings on change, opens/closes workshop visits (Fares geofence),
// detects sudden fuel drops while parked and idling at the workshop; every 10 min reads Cartrack refuels (/fuel/fills).
// Alerts go to frota_alerts (in-app) and to Telegram (same bot as HR / Provider Payments).
// Cartrack credentials: private.props CARTRACK_USER/PASS and CARTRACK{2..9}_USER/PASS (saved in HR → Settings → Cartrack).
import postgres from 'npm:postgres@3.4.5';
import { step } from './detect.js';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { prepare: false, max: 3, idle_timeout: 20 });
const SB_URL = Deno.env.get('SUPABASE_URL')!, SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const TG = Deno.env.get('TELEGRAM_BOT_TOKEN') ?? '';
const API = 'https://fleetapi-mz.cartrack.com/rest';
const APP = 'https://moussa-assi.github.io/madi-frota/';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const J = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } });

const ts = (s: string | null | undefined) => (s ? String(s).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00') : null);   // "2026-12-11 15:43:46+02" → ISO
const loc = (iso: string) => new Date(Date.parse(iso) + 2 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');   // Maputo time
const hm = (iso: string) => loc(iso).slice(11);
const dmy = (iso: string) => { const s = loc(iso); return s.slice(8, 10) + '/' + s.slice(5, 7) + ' ' + s.slice(11); };
const L = (v: number | null | undefined) => (v == null ? '—' : (Math.round(+v * 10) / 10).toLocaleString('en-US') + ' L');
const esc = (s: unknown) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));

type Acc = { n: number; u: string; p: string; label: string };
async function accounts(): Promise<Acc[]> {
  const P = Object.fromEntries((await sql`select key, value from private.props where key like 'CARTRACK%'`).map((r: any) => [r.key, r.value]));
  const out: Acc[] = [];
  for (let n = 1; n <= 9; n++) { const k = 'CARTRACK' + (n === 1 ? '' : n); if (P[k + '_USER'] && P[k + '_PASS']) out.push({ n, u: P[k + '_USER'], p: P[k + '_PASS'], label: P[k + '_LABEL'] || (n === 1 ? 'Grupo' : 'Conta ' + n) }); }
  return out;
}
async function ct(a: Acc, path: string) {
  const r = await fetch(API + path, { headers: { Authorization: 'Basic ' + btoa(a.u + ':' + a.p) } });
  if (r.status === 429) throw new Error('Cartrack 429 (' + a.label + ')');
  if (!r.ok) throw new Error('Cartrack ' + r.status + ' (' + a.label + ') ' + (await r.text()).slice(0, 150));
  return await r.json();
}
async function ctAll(a: Acc, path: string) {
  let out: any[] = [];
  for (let pg = 1; pg <= 10; pg++) { const j = await ct(a, path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + pg); out = out.concat(j.data || []); if (!j.meta || pg >= (j.meta.last_page || 1)) break; }
  return out;
}

/* ---------- vehicles register (from Cartrack; user fields are never overwritten) ---------- */
async function syncVehicles(accs: Acc[]) {
  let n = 0;
  for (const a of accs) {
    let list: any[] = []; try { list = await ctAll(a, '/vehicles'); } catch (e) { console.error(e); continue; }
    for (const v of list) {
      if (!v.registration) continue;
      const s = v.sensors || {}, sensor = !!(s.fuel_analog_level || s.fuel_canbus_level);
      await sql`insert into public.frota_vehicles (reg, cartrack_id, acc, conta, nome, marca, modelo, ano, cor, chassis, motor, tanque_l, sensor_combustivel, ativo)
        values (${v.registration}, ${v.vehicle_id}, ${a.n}, ${a.label}, ${String(v.vehicle_name || '').trim()}, ${v.manufacturer}, ${v.model}, ${v.model_year}, ${v.colour}, ${v.chassis_number}, ${v.engine_number}, ${v.fuel_capacity}, ${sensor}, ${!/elite/i.test(a.label)})
        on conflict (reg) do update set cartrack_id = excluded.cartrack_id, acc = excluded.acc, conta = excluded.conta, nome = excluded.nome, marca = excluded.marca, modelo = excluded.modelo,
          ano = excluded.ano, cor = excluded.cor, chassis = excluded.chassis, motor = excluded.motor, tanque_l = excluded.tanque_l, sensor_combustivel = excluded.sensor_combustivel, updated_at = now()`;
      n++;
    }
  }
  await sql`select private.frota_merge_vehicles()`;   // Grupo FT copies → mirrors; sector/driver from HR
  return n;
}

/* ---------- alerts ---------- */
async function alert(reg: string | null, tipo: string, grav: string, titulo: string, texto: string, ref = '') {
  await sql`insert into public.frota_alerts (reg, tipo, gravidade, titulo, texto, ref) values (${reg}, ${tipo}, ${grav}, ${titulo}, ${texto}, ${ref})`;
}
async function sendTelegram() {
  const s = (await sql`select coalesce(nullif(f.alert_chat, ''), p.alert_chat) chat from public.frota_settings f left join public.prest_settings p on p.id = 1 where f.id = 1`)[0];
  const chats = String(s?.chat || '').split(',').map(x => x.trim()).filter(Boolean);
  const rows = await sql`select id, reg, gravidade, titulo, texto from public.frota_alerts where not enviado order by id limit 20`;
  if (!rows.length) return 0;
  if (TG && chats.length) for (const a of rows) {
    const ic = a.gravidade === 'alta' ? '🔴' : a.gravidade === 'media' ? '🟠' : '🔵';
    const text = `${ic} <b>Fleet · ${esc(a.titulo)}</b>\n${esc(a.texto)}\n<a href="${APP}">Open Fleet Control</a>`;
    for (const c of chats) await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: c, text, parse_mode: 'HTML', disable_web_page_preview: true }) });
  }
  await sql`update public.frota_alerts set enviado = true where id = any(${rows.map((r: any) => r.id)})`;
  return rows.length;
}

/* ---------- one status pass ---------- */
async function syncStatus(accs: Acc[], cfg: any) {
  const places = (await sql`select id, nome, tipo, lat, lng, raio_m from public.frota_places where ativo`).map((p: any) => ({ ...p, lat: +p.lat, lng: +p.lng, raio_m: +p.raio_m }));
  const veh = Object.fromEntries((await sql`select reg, coalesce(placa, reg) placa, responsavel, ativo, sensor_combustivel, acc from public.frota_vehicles`).map((v: any) => [v.reg, v]));
  const states = Object.fromEntries((await sql`select reg, det from public.frota_state`).map((s: any) => [s.reg, s.det || {}]));
  let n = 0, unknown = 0, errs: string[] = [];
  for (const a of accs) {
    let list: any[] = [];
    try { list = await ctAll(a, '/vehicles/status'); } catch (e) { errs.push(String((e as Error).message)); continue; }
    for (const d of list) {
      const reg = d.registration; if (!reg) continue;
      const v = veh[reg]; if (!v) { unknown++; continue; }
      if (!v.ativo) continue;
      const r = {
        ts: ts(d.event_ts) || new Date().toISOString(), lat: d.location?.latitude ?? null, lng: d.location?.longitude ?? null,
        speed: +d.speed || 0, ignition: !!d.ignition, idling: !!d.idling, km: d.odometer != null ? +d.odometer / 1000 : null,
        fuel: v.sensor_combustivel && d.fuel?.level != null ? +d.fuel.level : null, fuel_ts: ts(d.fuel?.updated), local: d.location?.position_description || '',
      };
      const st0 = states[reg] || {};
      if (st0.ts && Date.parse(r.ts) <= Date.parse(st0.ts)) continue;   // no new data from the unit
      const { st, acts } = step(st0, r, places, cfg);
      const name = v.placa + (v.responsavel ? ' (' + v.responsavel + ')' : '');
      for (const x of acts as any[]) {
        if (x.t === 'reading') await sql`insert into public.frota_readings (reg, ts, lat, lng, speed, ignition, idling, odometer_km, fuel_l, place_id) values (${reg}, ${r.ts}, ${r.lat}, ${r.lng}, ${r.speed}, ${r.ignition}, ${r.idling}, ${r.km}, ${r.fuel}, ${st.place_id ?? null})`;
        if (x.t === 'visit_open') {
          const row = (await sql`insert into public.frota_visits (reg, place_id, entrada, km_entrada, fuel_entrada) values (${reg}, ${x.place.id}, ${x.entrada}, ${x.km}, ${x.fuel}) returning id`)[0];
          st.visit_id = row.id;
          await alert(reg, 'oficina_entrada', 'media', `${name} entered ${x.place.nome}`, `🕒 arrived ${dmy(x.entrada)} · ${x.why === 'motor' ? 'engine off ' + hm(r.ts) : 'stopped ' + (+cfg.visita_min || 10) + ' min with engine on'}\n🛣️ ${x.km != null ? Math.round(x.km).toLocaleString('en-US') + ' km' : '—'}\n⛽ ${L(x.fuel)}`, 'visit:' + row.id);
        }
        if (x.t === 'left' && st.visit_id) await alert(reg, 'oficina_saida_temp', 'info', `${name} left the workshop`, `🕒 ${dmy(r.ts)} · ⛽ ${L(x.fuel)}\nIf it does not come back within ${cfg.saida_min} min, the visit is closed.`, 'visit:' + st.visit_id);
        if (x.t === 'test_drive' && st.visit_id) await sql`update public.frota_visits set test_drives = test_drives + 1, test_km = test_km + ${x.km || 0} where id = ${st.visit_id}`;
        if (x.t === 'visit_close' && st.visit_id) {
          const vi = (await sql`update public.frota_visits set saida = ${x.saida}, km_saida = ${x.km}, fuel_saida = ${x.fuel}, estado = 'Concluída' where id = ${st.visit_id} returning *`)[0];
          const drops = await sql`select coalesce(sum(litros), 0) s, count(*) n from public.frota_fuel_events where visit_id = ${vi.id} and tipo = 'queda'`;
          const kmIn = vi.km_saida != null && vi.km_entrada != null ? +vi.km_saida - +vi.km_entrada : null;
          const usado = vi.fuel_entrada != null && vi.fuel_saida != null ? +vi.fuel_entrada + +vi.abastecido_l - +vi.fuel_saida : null;
          const esperado = kmIn != null ? kmIn * +cfg.consumo_ref_l100 / 100 + 2 : null;
          const bad = usado != null && esperado != null && usado - esperado >= +cfg.queda_min_l;
          const days = (Date.parse(vi.saida) - Date.parse(vi.entrada)) / 864e5;
          await sql`update public.frota_visits set usado_l = ${usado}, esperado_l = ${esperado}, perdido_parado_l = ${+drops[0].s}, alerta = ${bad ? 'Combustível em falta' : null} where id = ${vi.id}`;
          await alert(reg, 'oficina_saida', bad || +drops[0].n ? 'alta' : 'info', `${name} left ${places.find((p: any) => p.id === vi.place_id)?.nome || 'workshop'}${bad ? ' — fuel missing' : ''}`,
            `🕒 In ${dmy(vi.entrada)} → out ${dmy(vi.saida)} (${days >= 1 ? days.toFixed(1) + ' days' : Math.round(days * 24) + ' h'})\n` +
            `⛽ In ${L(vi.fuel_entrada)}${+vi.abastecido_l ? ' + refuel ' + L(vi.abastecido_l) : ''} → out ${L(vi.fuel_saida)} = used ${L(usado)}\n` +
            `🛣️ Driven ${kmIn != null ? kmIn.toFixed(1) + ' km' : '—'}${vi.test_drives ? ' (' + vi.test_drives + ' test drive(s))' : ''} → normal use ≈ ${L(esperado)}\n` +
            (+drops[0].n ? `🔴 ${drops[0].n} sudden drop(s) while parked: ${L(drops[0].s)}\n` : '') +
            (bad ? `🔴 Missing ≈ ${L(usado! - esperado!)}` : '✅ Fuel consistent'), 'visit:' + vi.id);
          st.visit_id = null;
        }
        if (x.t === 'drop_new') {
          const pl = places.find((p: any) => p.id === st.place_id);
          const ev = (await sql`insert into public.frota_fuel_events (reg, tipo, inicio, fim, litros, fuel_antes, fuel_depois, km, lat, lng, local, place_id, visit_id, fonte)
            values (${reg}, 'queda', ${x.inicio}, ${x.fim}, ${x.litros}, ${x.antes}, ${x.depois}, ${r.km}, ${r.lat}, ${r.lng}, ${pl ? pl.nome : r.local}, ${st.place_id ?? null}, ${st.visit_id ?? null}, 'detetado') returning id`)[0];
          st.drop_event_id = ev.id;
          await alert(reg, 'queda', 'alta', `${name}: fuel drop ${L(x.litros)} while parked`,
            `⛽ ${L(x.antes)} → ${L(x.depois)}\n🕒 between ${hm(x.inicio)} and ${hm(x.fim)} (${dmy(x.fim).slice(0, 5)})\n📍 ${pl ? pl.nome : r.local || '—'}\n🔑 Engine ${x.ignition ? 'on' : 'off'} · not moving`, 'fuel:' + ev.id);
        }
        if (x.t === 'drop_update' && st.drop_event_id) await sql`update public.frota_fuel_events set litros = ${x.litros}, fuel_depois = ${x.depois}, fim = ${x.fim} where id = ${st.drop_event_id}`;
        if (x.t === 'idle') await alert(reg, 'ralenti', 'media', `${name} idling ${x.min} min${x.place ? ' at ' + x.place.nome : ''}`, `🕒 since ${hm(st.idle_since)} · ⛽ ${L(r.fuel)}`, '');
      }
      if (!st.drop_open) st.drop_event_id = null;
      await sql`insert into public.frota_state (reg, ts, lat, lng, local, speed, ignition, idling, odometer_km, fuel_l, fuel_ts, place_id, visit_id, idle_since, det, updated_at)
        values (${reg}, ${r.ts}, ${r.lat}, ${r.lng}, ${r.local}, ${r.speed}, ${r.ignition}, ${r.idling}, ${r.km}, ${st.fuel_l ?? null}, ${st.fuel_ts ?? null}, ${st.place_id ?? null}, ${st.visit_id ?? null}, ${st.idle_since ?? null}, ${sql.json(st)}, now())
        on conflict (reg) do update set ts = excluded.ts, lat = excluded.lat, lng = excluded.lng, local = excluded.local, speed = excluded.speed, ignition = excluded.ignition, idling = excluded.idling,
          odometer_km = excluded.odometer_km, fuel_l = excluded.fuel_l, fuel_ts = excluded.fuel_ts, place_id = excluded.place_id, visit_id = excluded.visit_id, idle_since = excluded.idle_since, det = excluded.det, updated_at = now()`;
      n++;
    }
  }
  return { n, unknown, errs };
}

/* ---------- refuels from Cartrack (/fuel/fills, max 1 day per call) ---------- */
async function syncFills(accs: Acc[], cfg: any, fromDay: string, toDay: string) {
  let added = 0;
  const veh = Object.fromEntries((await sql`select reg, coalesce(placa, reg) placa, responsavel from public.frota_vehicles where ativo`).map((v: any) => [v.reg, v]));
  for (let d = fromDay; d <= toDay; d = new Date(Date.parse(d + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10)) {
    const next = new Date(Date.parse(d + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
    for (const a of accs) {
      let list: any[] = []; try { list = await ctAll(a, `/fuel/fills?start_timestamp=${encodeURIComponent(d + ' 00:00:00')}&end_timestamp=${encodeURIComponent(next + ' 00:00:00')}`); } catch (e) { console.error(e); continue; }
      for (const f of list) {
        const reg = f.registration; if (!reg || !veh[reg] || +f.fill_amount_litres < +cfg.abast_min_l) continue;
        const t = ts(f.fill_timestamp)!;
        const vis = (await sql`select id, place_id from public.frota_visits where reg = ${reg} and entrada <= ${t} and (saida is null or saida >= ${t}) order by entrada desc limit 1`)[0];
        const ins = await sql`insert into public.frota_fuel_events (reg, tipo, inicio, fim, litros, km, lat, lng, local, visit_id, place_id, fonte, ext_id)
          values (${reg}, 'abastecimento', ${t}, ${t}, ${+f.fill_amount_litres}, ${f.fill_odometer != null ? +f.fill_odometer / 1000 : null}, ${f.latitude}, ${f.longitude}, ${f.fill_location}, ${vis?.id ?? null}, ${vis?.place_id ?? null}, 'cartrack', ${reg + '|' + f.fill_timestamp})
          on conflict (ext_id) do nothing returning id`;
        if (!ins.length) continue;
        added++;
        if (vis) await sql`update public.frota_visits set abastecido_l = abastecido_l + ${+f.fill_amount_litres} where id = ${vis.id}`;
        if (Date.now() - Date.parse(t) < 2 * 864e5) {
          const name = veh[reg].placa + (veh[reg].responsavel ? ' (' + veh[reg].responsavel + ')' : '');
          await alert(reg, 'abastecimento', vis ? 'media' : 'info', `${name} refuelled ${L(+f.fill_amount_litres)}${vis ? ' — at the workshop' : ''}`, `🕒 ${dmy(t)}\n📍 ${f.fill_location || '—'}\n🛣️ ${f.fill_odometer ? Math.round(+f.fill_odometer / 1000).toLocaleString('en-US') + ' km' : '—'}`, 'fuel:' + ins[0].id);
        }
      }
    }
  }
  return added;
}

async function run(force = false) {
  const t0 = Date.now();
  const cfg = (await sql`select * from public.frota_settings where id = 1`)[0];
  const info = cfg.sync_info || {};
  const accs = await accounts();
  if (!accs.length) return { error: 'Cartrack credentials missing' };
  const now = Date.now(), today = new Date(now + 2 * 3600e3).toISOString().slice(0, 10);
  const out: any = {};
  if (force || !info.veh_at || now - info.veh_at > 6 * 3600e3) { out.vehicles = await syncVehicles(accs); info.veh_at = now; }
  out.status = await syncStatus(accs, cfg);
  if (out.status.unknown && now - (info.veh_at || 0) > 600e3) { out.vehicles = await syncVehicles(accs); info.veh_at = now; }
  if (force || !info.fills_at || now - info.fills_at > 10 * 60e3) {
    const from = info.fills_day && info.fills_day < today ? info.fills_day : today;
    out.fills = await syncFills(accs, cfg, from, today); info.fills_at = now; info.fills_day = today;
  }
  if (!info.prune_day || info.prune_day < today) { await sql`delete from public.frota_readings where ts < now() - make_interval(days => ${+cfg.retencao_dias})`; info.prune_day = today; }
  out.sent = await sendTelegram();
  info.last_ms = Date.now() - t0; info.last_err = out.status.errs?.length ? out.status.errs.join(' | ') : null;
  await sql`update public.frota_settings set sync_at = now(), sync_info = ${sql.json(info)} where id = 1`;
  return out;
}

async function isAdmin(req: Request) {
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer /i, '');
  if (!tok) return false;
  const r = await fetch(SB_URL + '/auth/v1/user', { headers: { Authorization: 'Bearer ' + tok, apikey: SB_KEY } });
  if (!r.ok) return false;
  const u = await r.json();
  return (await sql`select 1 from public.frota_users where user_id = ${u.id} and role = 'admin'`).length > 0;
}

let BUSY = false;
Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const b = await req.json().catch(() => ({}));
  try {
    const key = (await sql`select value from private.props where key = 'FROTA_KEY'`)[0]?.value;
    const byKey = !!b.key && b.key === key;
    if (!byKey && !(await isAdmin(req))) return J({ error: 'No access' }, 403);
    if (b.op === 'fills') {   // backfill refuels: { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }
      const cfg = (await sql`select * from public.frota_settings where id = 1`)[0];
      return J({ added: await syncFills(await accounts(), cfg, String(b.from), String(b.to || b.from)) });
    }
    if (b.op === 'probe' && byKey) {   // diagnostics: raw Cartrack GET
      const a = (await accounts()).find(x => x.n === (+b.acc || 1))!;
      return J(await ct(a, String(b.path)));
    }
    if (BUSY && !b.force) return J({ skipped: 'busy' });
    BUSY = true;
    try { return J(await run(!!b.force)); } finally { BUSY = false; }
  } catch (e) { console.error(e); return J({ error: String((e as Error).message || e) }, 500); }
});
