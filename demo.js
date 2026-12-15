// Omeostasi demo v2: 4 agenti, 4 portafogli finti da 1000 euro. Nessun ordine vero, nessuna chiave.
// Ripassa ogni ora mancante: i risultati non dipendono da quanti giri GitHub salta.
const fs = require('fs');
const HOUR = 36e5, SIZE = 100, SLOTS = 3, HOLD = 4, COST = .0015;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sum = a => a.reduce((x, y) => x + y, 0);

async function info(body) {
  for (let i = 0; i < 5; i++) {
    const r = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (r.ok) return r.json();
    if (r.status !== 429) throw new Error('errore ' + r.status);
    await sleep(15000);
  }
  throw new Error('troppe richieste');
}

async function market() {
  const all = [];
  for (const dex of ['', 'xyz']) {
    const [meta, ctx] = await info({ type: 'metaAndAssetCtxs', dex });
    meta.universe.forEach((a, i) => { if (!a.isDelisted) all.push({ coin: a.name, vol: +ctx[i].dayNtlVlm }); });
  }
  const top = all.sort((a, b) => b.vol - a.vol).slice(0, 40), now = Date.now();
  for (const m of top) {
    const d = await info({ type: 'candleSnapshot', req: { coin: m.coin, interval: '1h', startTime: now - 220 * HOUR, endTime: now } });
    const k = d.filter(x => x.t + HOUR <= now);
    m.t = k.map(x => x.t); m.c = k.map(x => +x.c);
    await sleep(500);
  }
  return top.filter(m => m.c.length > 150);
}

// cosa si vedeva alla fine dell'ora T: solo candele gia' chiuse
function view(m, T) {
  const i = m.t.indexOf(T - HOUR);
  if (i < 110) return null;
  const c = m.c.slice(Math.max(0, i - 150), i + 1);
  const r = c.slice(1).map((x, j) => Math.log(x / c[j]));
  const sd = Math.sqrt(sum(r.slice(-48).map(x => x * x)) / 48);
  return sd ? { coin: m.coin, px: m.c[i], r, sd } : null;
}

// confronto di forme: le 100 sequenze di 10 ore piu' simili, e le 4 ore successive
function shape(top) {
  const past = [];
  for (const m of top) for (let i = 48; i + 4 <= m.r.length; i++) {
    const v = Math.sqrt(sum(m.r.slice(i - 48, i).map(x => x * x)) / 48);
    if (v) past.push({ x: m.r.slice(i - 10, i).map(z => z / v), y: sum(m.r.slice(i, i + 4)) / (v * 2) });
  }
  return top.map(m => {
    const q = m.r.slice(-10).map(z => z / m.sd);
    const near = past.map(p => [p.x.reduce((a, z, j) => a + (z - q[j]) ** 2, 0), p.y]).sort((a, b) => a[0] - b[0]).slice(0, 100);
    return { m, s: sum(near.map(n => n[1])) / near.length };
  }).filter(x => Math.abs(x.s) > .15);
}

// ogni agente propone: punteggio positivo = long, negativo = short
const AGENTS = {
  Trend: top => top.map(m => ({ m, s: sum(m.r.slice(-24)) / (m.sd * Math.sqrt(24)) })).filter(x => Math.abs(x.s) > 1),
  Rimbalzo: top => top.map(m => ({ m, s: -sum(m.r.slice(-4)) / (m.sd * 2) })).filter(x => Math.abs(x.s) > 2),
  Forma: shape,
  Caso: top => top.map(m => ({ m, s: Math.random() - .5 })) // controllo: chi non lo batte non vale niente
};

function step(S, markets, T) {
  const views = markets.map(m => view(m, T)).filter(Boolean);
  const px = Object.fromEntries(views.map(v => [v.coin, v.px]));
  for (const [name, think] of Object.entries(AGENTS)) {
    const a = S.agents[name] ??= { pnl: 0, n: 0, wins: 0, open: [], b: { n: 0, sum: 0, sq: 0 } };
    const done = [];
    a.open = a.open.filter(p => {
      if (T - p.t < HOLD * HOUR || !px[p.coin]) return true;
      done.push(SIZE * (p.dir * (px[p.coin] / p.entry - 1) - COST));
      return false;
    });
    if (done.length) {
      const m = sum(done) / done.length;
      a.pnl += sum(done); a.n += done.length; a.wins += done.filter(x => x > 0).length;
      a.b.n++; a.b.sum += m; a.b.sq += m * m;
    }
    if (a.pnl <= -100) continue; // Omeostato: chi perde il 10% si ferma
    const held = new Set(a.open.map(p => p.coin));
    think(views).filter(x => !held.has(x.m.coin)).sort((x, y) => Math.abs(y.s) - Math.abs(x.s))
      .slice(0, SLOTS - a.open.length)
      .forEach(x => a.open.push({ coin: x.m.coin, dir: Math.sign(x.s), entry: x.m.px, t: T }));
  }
}

(async () => {
  let S = { agents: {} };
  try { S = JSON.parse(fs.readFileSync('stato.json')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const markets = await market(), latest = Math.floor(Date.now() / HOUR) * HOUR;
  S.start ??= new Date(latest).toISOString();
  S.last ??= latest - HOUR; // primo giro: solo l'ora attuale, niente passato
  let hours = 0;
  for (let T = Math.max(S.last + HOUR, latest - 100 * HOUR); T <= latest; T += HOUR) { step(S, markets, T); hours++; }
  S.last = latest;

  const tStat = b => {
    if (b.n < 2) return 0;
    const m = b.sum / b.n, v = (b.sq - b.n * m * m) / (b.n - 1);
    return v > 0 ? m / Math.sqrt(v / b.n) : 0;
  };
  const avg = a => a.n ? a.pnl / a.n : 0;
  const rows = Object.entries(S.agents).map(([name, a]) => {
    const verdict = a.pnl <= -100 ? 'FERMATO' : name === 'Caso' ? 'controllo' : a.n < 100 ? 'troppo presto'
      : tStat(a.b) > 2 && avg(a) > avg(S.agents.Caso ?? a) ? 'batte il caso' : 'non batte il caso';
    return `| ${name} | ${a.n} | ${a.n ? Math.round(100 * a.wins / a.n) : 0}% | ${a.pnl.toFixed(2)} | ${tStat(a.b).toFixed(2)} | ${a.open.length} | ${verdict} |`;
  });
  fs.writeFileSync('stato.json', JSON.stringify(S));
  fs.writeFileSync('REPORT.md', `# Demo Omeostasi (soldi finti)\n\nAvviato: ${S.start} | Ultima ora elaborata: ${new Date(latest).toISOString()} (UTC), ore ripassate in questo giro: ${hours}\n\n| Agente | Trade chiusi | Vinti | PnL € | t | Aperti | Giudizio |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`);
  console.log(rows.join('\n'));
})().catch(e => { console.error(e); process.exit(1); });
