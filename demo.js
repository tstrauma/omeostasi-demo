// Omeostasi demo: 4 agenti, 4 portafogli finti da 1000 euro. Nessun ordine vero, nessuna chiave.
const fs = require('fs');
const HOUR = 36e5, SIZE = 100, SLOTS = 3, HOLD = 4 * HOUR, COST = .0012;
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
    meta.universe.forEach((a, i) => { const px = +ctx[i].midPx; if (!a.isDelisted && px) all.push({ coin: a.name, vol: +ctx[i].dayNtlVlm, px }); });
  }
  const top = all.sort((a, b) => b.vol - a.vol).slice(0, 40), now = Date.now();
  for (const m of top) {
    const d = await info({ type: 'candleSnapshot', req: { coin: m.coin, interval: '1h', startTime: now - 200 * HOUR, endTime: now } });
    const c = d.filter(k => k.t + HOUR <= now).map(k => +k.c);
    m.r = c.slice(1).map((x, i) => Math.log(x / c[i]));
    m.sd = Math.sqrt(sum(m.r.slice(-48).map(x => x * x)) / 48);
    await sleep(500);
  }
  return { px: Object.fromEntries(all.map(a => [a.coin, a.px])), top: top.filter(m => m.r.length > 100 && m.sd > 0) };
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

(async () => {
  let S = { agents: {} };
  try { S = JSON.parse(fs.readFileSync('stato.json')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const { px, top } = await market(), now = Date.now();

  for (const [name, think] of Object.entries(AGENTS)) {
    const a = S.agents[name] ??= { pnl: 0, n: 0, wins: 0, open: [], b: { n: 0, sum: 0, sq: 0 } };
    const done = [];
    a.open = a.open.filter(p => {
      if (now - p.t < HOLD - 6e5 || !px[p.coin]) return true;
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
    think(top).filter(x => !held.has(x.m.coin)).sort((x, y) => Math.abs(y.s) - Math.abs(x.s))
      .slice(0, SLOTS - a.open.length)
      .forEach(x => a.open.push({ coin: x.m.coin, dir: Math.sign(x.s), entry: x.m.px, t: now }));
  }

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
  fs.writeFileSync('REPORT.md', `# Demo Omeostasi (soldi finti)\n\nAggiornato: ${new Date().toISOString()} (ora UTC)\n\n| Agente | Trade chiusi | Vinti | PnL € | t | Aperti | Giudizio |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`);
  console.log(rows.join('\n'));
})().catch(e => { console.error(e); process.exit(1); });
