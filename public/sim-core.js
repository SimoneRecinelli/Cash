// Logica del simulatore "posso permettermelo?" e del calendario dei desideri.
// Funzioni pure: ricevono il riepilogo (/api/summary) come argomento, nessuna dipendenza dal DOM.
// Si carica come script normale (window.SimCore) e nei test con vm.
(function (g) {
  const DAY = 86400000;
  const t0 = (iso) => Date.parse(iso + 'T12:00:00Z');
  const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10);
  const addDaysISO = (iso, k) => isoOf(t0(iso) + k * DAY);
  function addMonthsStr(iso, k) {
    const [y, m, d] = iso.split('-').map(Number);
    const t = y * 12 + (m - 1) + k, ny = Math.floor(t / 12), nm = (t % 12) + 1;
    const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
    return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
  }

  // Quanto resta da spendere da adesso per un obiettivo (con dati vecchi in cache: la cifra di partenza)
  const room = (x) => (x.left === undefined ? x.spendable : x.left);

  // Costo di un acquisto (prezzo in n rate dal giorno start) su ogni obiettivo ancora aperto
  function plan(data, price, n, start) {
    const goals = data.goals.filter((g) => !g.expired);
    const q = price / n;
    const dates = Array.from({ length: n }, (_, k) => addMonthsStr(start, k));
    const margin = (data.settings && data.settings.margin) || 0;
    const rows = goals.map((g) => {
      const cost = q * dates.filter((x) => x <= g.date).length;
      const before = room(g) - margin;
      return { g, cost, before, after: before - cost };
    });
    const worst = rows.length ? rows.reduce((a, r) => (r.after < a.after ? r : a), rows[0]) : null;
    return { q, dates, rows, worst, margin };
  }

  function analyse(data, price, n, first) {
    const start = addMonthsStr(data.today, first);
    const p = plan(data, price, n, start);
    const rem = Math.max(0, data.totals.remaining);
    const habitLeft = data.totals.habitLeft || 0;
    const nowCost = p.q * p.dates.filter((x) => x < data.period.end).length;
    const hasGoals = p.rows.length > 0;
    let level;
    if (hasGoals) level = p.worst.after < 0 ? 'no' : nowCost > rem ? 'warn' : 'ok';
    else level = nowCost > rem ? 'no' : 'ok';

    const alt = {};
    if (hasGoals) {
      const goals = p.rows.map((r) => r.g);
      alt.maxNow = Math.max(0, Math.min(...goals.map((g) => room(g) - p.margin)));
      if (level === 'no') {
        // prima data utile: ogni prossimo stipendio oppure il giorno dopo la scadenza di un obiettivo
        const lastG = goals[goals.length - 1].date;
        const cands = [];
        for (let k = 0; k < 24; k++) { const d = addMonthsStr(data.period.end, k); if (d > addDaysISO(lastG, 1)) break; cands.push(d); }
        goals.forEach((g) => cands.push(addDaysISO(g.date, 1)));
        for (const s of [...new Set(cands)].filter((x) => x > data.today).sort()) {
          const p2 = plan(data, price, n, s);
          const rest = p2.rows.filter((r) => r.g.date >= s);
          if (!rest.length || rest.every((r) => r.after >= 0)) { alt.when = { s, last: !rest.length }; break; }
        }
        for (let c = n + 1; c <= 60; c++) {
          if (plan(data, price, c, start).worst.after >= 0) { alt.rates = c; break; }
        }
      }
    }
    return { price, n, first, start, p, rem, habitLeft, nowCost, level, hasGoals, alt };
  }

  // Calendario dei desideri in ordine di priorità (1 = alta). Ogni acquisto prende la prima data in cui
  // regge insieme a quelli che lo precedono: i più importanti si prendono il margine per primi.
  //   status: 'now' (subito) | 'nextperiod' (dal prossimo stipendio) | 'later' (da una certa data) | 'free' (dopo l'ultimo obiettivo)
  function schedule(data, items) {
    const goals = data.goals.filter((g) => !g.expired);
    const margin = (data.settings && data.settings.margin) || 0;
    const periodEnd = data.period.end;
    const rem = Math.max(0, data.totals.remaining);
    const order = [...items].sort((a, b) => a.priority - b.priority || (a.created || '').localeCompare(b.created || '') || a.id - b.id);
    const committed = []; // {dates, q}
    const costOn = (g) => committed.reduce((s, c) => s + c.q * c.dates.filter((d) => d <= g.date).length, 0);
    const nowCostOf = () => committed.reduce((s, c) => s + c.q * c.dates.filter((d) => d < periodEnd).length, 0);
    // Possibili partenze: oggi, ogni prossimo stipendio (fino all'ultimo obiettivo) e il giorno dopo ogni scadenza
    const lastGoalDate = goals.length ? goals[goals.length - 1].date : periodEnd;
    const paydays = [];
    for (let k = 0; k < 24; k++) { const d = addMonthsStr(periodEnd, k); if (d > addDaysISO(lastGoalDate, 1)) break; paydays.push(d); }
    const starts = [data.today, periodEnd, ...paydays, ...goals.map((g) => addDaysISO(g.date, 1))]
      .filter((s, i, a) => a.indexOf(s) === i).sort();
    const out = new Map();
    for (const it of order) {
      // Un acquisto può avere più parti con rate diverse (es. iPad in 3 rate + cover pagata subito)
      const parts = (it.parts && it.parts.length ? it.parts : [{ price: it.price, n: it.installments }])
        .map((x) => ({ n: Math.max(1, x.n || 1), q: x.price / Math.max(1, x.n || 1) }));
      const datesOf = (s) => parts.map((x) => Array.from({ length: x.n }, (_, k) => addMonthsStr(s, k)));
      const costFor = (ds, test) => parts.reduce((t, x, i) => t + x.q * ds[i].filter(test).length, 0);
      let chosen = null;
      for (const s of starts) {
        const ds = datesOf(s);
        const worst = goals.length
          ? Math.min(...goals.map((g) => room(g) - margin - costOn(g) - costFor(ds, (d) => d <= g.date)))
          : Infinity;
        const nowCost = nowCostOf() + costFor(ds, (d) => d < periodEnd);
        if (worst >= 0 && nowCost <= rem) { chosen = { s, ds, worst }; break; }
      }
      if (!chosen) { // nemmeno così: dopo l'ultimo obiettivo e con il periodo libero
        const s = goals.length ? addDaysISO(goals[goals.length - 1].date, 1) : periodEnd;
        chosen = { s, ds: datesOf(s), worst: Infinity };
      }
      const lastGoal = goals.length ? goals[goals.length - 1].date : null;
      const status = chosen.s === data.today ? 'now'
        : chosen.s === periodEnd ? 'nextperiod'
        : !lastGoal || chosen.s > lastGoal ? 'free' : 'later';
      parts.forEach((x, i) => committed.push({ dates: chosen.ds[i], q: x.q }));
      const last = chosen.ds.map((d) => d[d.length - 1]).sort().pop();
      const maxN = Math.max(...parts.map((x) => x.n));
      out.set(it.id, { id: it.id, status, start: chosen.s, last, q: parts.reduce((t, x) => t + x.q, 0), n: maxN, margin: Number.isFinite(chosen.worst) ? chosen.worst : null });
    }
    return order.map((it) => ({ ...it, plan: out.get(it.id) }));
  }

  // Mese per mese: per ogni articolo (da solo) e ogni mese, se si può iniziare a comprarlo in quel mese e quanto avanza.
  // Per ogni mese provo le stesse date del calendario (oggi, stipendi, giorno dopo la scadenza di un obiettivo): vale la prima che regge. Come in schedule(): regge se nessun obiettivo scende sotto zero e le rate di questo periodo stanno nei soldi liberi.
  function monthGrid(data, items) {
    const goals = data.goals.filter((x) => !x.expired);
    const margin = (data.settings && data.settings.margin) || 0;
    const periodEnd = data.period.end;
    const rem = Math.max(0, data.totals.remaining);
    const lastGoalDate = goals.length ? goals[goals.length - 1].date : periodEnd;
    const paydays = [];
    for (let k = 0; k < 24; k++) { const d = addMonthsStr(periodEnd, k); if (d > addDaysISO(lastGoalDate, 1)) break; paydays.push(d); }
    const marks = [data.today, periodEnd, ...paydays, ...goals.map((x) => addDaysISO(x.date, 1))];
    const months = [];
    for (let m = data.today.slice(0, 7); m <= addDaysISO(lastGoalDate, 1).slice(0, 7) && months.length < 14; m = addMonthsStr(m + '-01', 1).slice(0, 7)) months.push(m);
    const rows = months.map((ym) => {
      const cands = [...new Set(marks.filter((d) => d.slice(0, 7) === ym))].sort();
      const cells = {};
      for (const it of items) {
        const parts = (it.parts && it.parts.length ? it.parts : [{ price: it.price, n: it.installments }])
          .map((x) => ({ n: Math.max(1, x.n || 1), q: x.price / Math.max(1, x.n || 1) }));
        cells[it.id] = { ok: false };
        for (const s of cands) {
          const ds = parts.map((x) => Array.from({ length: x.n }, (_, k) => addMonthsStr(s, k)));
          const costFor = (test) => parts.reduce((t, x, i) => t + x.q * ds[i].filter(test).length, 0);
          const worst = goals.length ? Math.min(...goals.map((x) => room(x) - margin - costFor((d) => d <= x.date))) : Infinity;
          if (worst >= 0 && costFor((d) => d < periodEnd) <= rem) {
            // spazio che resta sugli obiettivi toccati dalle rate (quelli che le rate non raggiungono non cambiano)
            const hit = goals.map((x) => ({ x, c: costFor((d) => d <= x.date) })).filter((o) => o.c > 0).map((o) => room(o.x) - margin - o.c);
            cells[it.id] = { ok: true, start: s, slack: hit.length ? Math.min(...hit) : null };
            break;
          }
        }
      }
      return { ym, cells };
    });
    return { items: items.map((it) => ({ id: it.id, name: it.name })), rows };
  }

  g.SimCore = { addMonthsStr, addDaysISO, plan, analyse, schedule, monthGrid, room };
})(typeof window !== 'undefined' ? window : globalThis);
