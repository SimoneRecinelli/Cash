import {
  period, diffDays, salaryDates, dueInPeriod,
  yearlyDates, monthlyCount, addDaysStr, nextOccurrence,
} from './_lib.js';

const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);

// Calcolo puro del riepilogo: nessun accesso a database né all'orologio (today è un parametro).
export function computeSummary({ s, today, transactions, recurring, bonuses, delta, goalRows, overrides, history = [], skips = [] }) {
  // Sabati in cui non vai a cena: non hanno quota nel budget delle cene
  const skip = new Set(skips);
  const p = period(today, s.salary_day);

  // Movimenti "rimborsati da altri" (es. biglietti pagati da te e ridati da tuo padre): sono come se non esistessero,
  // né per il budget né per il saldo stimato (che quindi resta quello "di prima", senza questi movimenti).
  const allTx = transactions;
  transactions = allTx.filter((x) => !x.refund);

  // Stipendio di una data: quello indicato per quel mese, altrimenti lo standard
  const ovr = new Map(overrides.map((o) => [o.date, o.amount]));
  const salaryOf = (d) => (ovr.has(d) ? ovr.get(d) : s.salary);
  const salarySum = (after, upto) => sum(salaryDates(after, upto, s.salary_day), salaryOf);

  // ---- Saldo stimato: saldo inserito + movimenti + stipendi e mensilità arrivati da allora ----
  let balance = null;
  if (s.balance_ref !== null && s.balance_date) {
    const bonusIn = sum(bonuses, (b) => b.amount * yearlyDates(b.month, b.day, s.balance_date, today).length);
    balance = s.balance_ref + delta[0].d + salarySum(s.balance_date, today) + bonusIn;
  }

  // ---- Modalità: con obiettivo (serve saldo + data futura) oppure semplice ----
  const hasGoal = goalRows.length > 0 && balance !== null;
  const active = hasGoal ? goalRows.filter((g) => g.date > today) : [];
  const goalMode = active.length > 0;
  // Se il saldo è stato inserito in questo periodo, si parte da quel momento (le spese prima sono già nel saldo).
  const entry = goalMode && s.balance_date >= p.start;
  const s0 = entry ? s.balance_date : p.start;
  const afterB = entry ? s0 : addDaysStr(s0, -1); // le mensilità del giorno s0 contano solo nei periodi "normali"

  const win = transactions.filter((x) => !entry || x.fresh);
  const spent = sum(win.filter((x) => x.type === 'expense'), (x) => x.amount);
  const extra = sum(win.filter((x) => x.type === 'income'), (x) => x.amount);
  const spentToday = sum(win.filter((x) => x.type === 'expense' && x.date === today), (x) => x.amount);
  // Spese abituali (es. cene): quota mensile attesa; le spese in "Ristoranti" la consumano
  const habit = s.habit || 0;
  // Quota di spese abituali del periodo corrente: indicata da te (cene ancora previste) oppure,
  // se il saldo è stato inserito a metà periodo, la parte proporzionale ai giorni che restano.
  const frac = entry ? diffDays(s0, p.end) / diffDays(p.start, p.end) : 1;
  const leftSet = s.habit_left !== null && s.habit_left_for === p.start;
  // Cene del sabato: quota = importo a sabato × sabati del periodo (se non impostato, vale la quota mensile fissa)
  const weekly = s.habit_weekly || 0;
  const satCount = (a, b) => { let n = 0; for (let d = a; d < b; d = addDaysStr(d, 1)) if (new Date(d + 'T00:00:00Z').getUTCDay() === 6 && !skip.has(d)) n++; return n; };
  const habitMonths = (from, D) => {
    // mesi (frazionari) di periodo di stipendio compresi tra from e D
    const first = period(from, s.salary_day);
    let m = diffDays(from, D < first.end ? D : first.end) / diffDays(first.start, first.end);
    let ps = first.end;
    while (ps < D) {
      const q = period(ps, s.salary_day);
      m += diffDays(ps, D < q.end ? D : q.end) / diffDays(q.start, q.end);
      ps = q.end;
    }
    return Math.max(0, m);
  };
  const arrivedBonus = sum(bonuses, (b) => b.amount * yearlyDates(b.month, b.day, afterB, today).length);

  // ---- Spese ricorrenti: "verificata" se un SMS/movimento la conferma, altrimenti riservata ----
  const used = new Set();
  const recOf = new Map(); // movimento → nome della ricorrente che conferma
  const matched = [];
  let earlyPaid = 0; // pagate in questo periodo ma con data di inizio futura: le scadenze previste non le contano
  const rec = [];
  for (const r of recurring) {
    if (r.until && r.until < p.start) continue; // conclusa
    const flex = !!r.flex;
    const item = { id: r.id, name: r.name, amount: r.amount, day: r.day, match: r.match, starts: r.starts, until: r.until, flex, installment: !!r.installment };
    // A giorno variabile: nessuna data prevista, vale per tutto il periodo (ai fini delle date: ultimo giorno)
    const dueNow = flex ? addDaysStr(p.end, -1) : dueInPeriod(r.day, p.start, p.end);
    // Pagamento fatto prima della data di inizio (es. ultima seduta prima della pausa): lo riconosco comunque
    const early = r.starts && dueNow < r.starts && !(r.until && dueNow > r.until);
    const findMatch = () => {
      const keys = (r.match || r.name).toLowerCase().split('|').map((k) => k.trim()).filter(Boolean);
      const tol = Math.max(5, r.amount * 0.3);
      let best = null;
      for (const x of transactions) {
        if (x.type !== 'expense' || used.has(x.id)) continue;
        const hay = `${x.note} ${x.category}`.toLowerCase();
        if (!keys.some((k) => hay.includes(k))) continue;
        const diff = Math.abs(x.amount - r.amount);
        if (diff <= tol && (!best || diff < best.diff)) best = { x, diff };
      }
      return best;
    };
    const earlyBest = early ? findMatch() : null;
    if (((r.starts && dueNow < r.starts) || (r.until && dueNow > r.until)) && !earlyBest) {
      // Non cade in questo periodo: se deve ancora iniziare la mostro come programmata
      if (r.starts && r.starts > p.start) {
        rec.push({ ...item, due: nextOccurrence(r.day, r.starts), status: 'scheduled', overdue: false, paid: null });
      }
      continue;
    }
    // Addebito di questo periodo caduto prima del saldo inserito: è già nel saldo, il prossimo è quello del periodo dopo
    if (entry && dueNow < s0) {
      rec.push({ ...item, due: nextOccurrence(r.day, s0), status: 'scheduled', overdue: false, paid: null });
      continue;
    }
    const best = earlyBest || findMatch();
    if (best) {
      used.add(best.x.id);
      recOf.set(best.x.id, r.name);
      if (earlyBest && (!entry || best.x.fresh)) earlyPaid += best.x.amount;
      matched.push({ amount: best.x.amount, date: best.x.date, inWin: !entry || best.x.fresh });
    }
    rec.push({
      ...item,
      due: dueNow,
      status: best ? 'verified' : 'pending',
      overdue: !flex && !best && dueNow < today,
      paid: best ? { amount: best.x.amount, date: best.x.date } : null,
    });
  }
  const reserved = sum(rec.filter((r) => r.status === 'pending' && (!goalMode || r.due >= s0)), (r) => r.amount);

  // ---- Cene: ogni sabato ha la sua quota; si "conferma" con i movimenti di quel giorno ----
  // Una spesa fatta di sabato conta come cena (salvo categorie chiaramente diverse, come la benzina: te lo chiedo);
  // una spesa in "Ristoranti" fuori dal sabato la conto come cena ma te lo chiedo. Le ricorrenti non sono cene.
  // Sabato già passato: la quota riservata è quello che hai davvero speso (max l'importo del sabato), il resto si libera.
  const NON_DINNER = new Set(['Benzina', 'Salute', 'Casa', 'Abbonamenti', 'Capelli', 'Trasporti']);
  const isSat = (d) => new Date(d + 'T00:00:00Z').getUTCDay() === 6 && !skip.has(d);
  const dinnerState = (x) => {
    if (x.type !== 'expense' || x.refund || used.has(x.id)) return 'no';
    if (x.dinner === true) return 'yes';
    if (x.dinner === false) return 'no';
    if (isSat(x.date)) return NON_DINNER.has(x.category) ? 'ask' : 'yes';
    return x.category === 'Ristoranti' ? 'ask' : 'no';
  };
  const countsAsDinner = (x) => { const st = dinnerState(x); return st === 'yes' || (st === 'ask' && x.category === 'Ristoranti'); };
  const dinnerSpend = weekly > 0 ? win.filter(countsAsDinner) : win.filter((x) => x.type === 'expense' && x.category === 'Ristoranti');
  // Quota di un sabato: se è già passato vale quello che hai speso davvero
  const satQuota = (d) => (d < today ? Math.min(weekly, sum(dinnerSpend.filter((x) => x.date === d), (x) => x.amount)) : weekly);
  let curHabit;
  if (leftSet) curHabit = s.habit_left;
  else if (weekly > 0) {
    curHabit = 0;
    for (let d = s0; d < p.end; d = addDaysStr(d, 1)) {
      if (!isSat(d)) continue;
      curHabit += satQuota(d);
    }
  } else curHabit = habit * frac;
  const habitSpent = Math.min(curHabit, sum(dinnerSpend, (x) => x.amount));
  const habitLeft = Math.max(0, curHabit - habitSpent);
  const dinnerAsk = win.filter((x) => weekly > 0 && dinnerState(x) === 'ask').map((x) => ({ id: x.id, note: x.note, category: x.category, amount: x.amount, date: x.date, sat: isSat(x.date) }));

  // ---- Calcolo del budget del periodo ----
  let remaining, budget, spentBar, goal = null, base = null, projection = [];
  let savings = s.savings_goal;

  let goals = [];
  if (goalMode) {
    // Saldo a inizio finestra: non cambia se spendi o incassi dopo (così spendere riduce il budget 1:1)
    base = balance + spent - extra - arrivedBonus;
    const paidRec = sum(matched.filter((m) => m.inWin), (m) => m.amount);
    spentBar = spent - paidRec - habitSpent;
    const lp = Math.max(1, diffDays(s0, p.end));
    const satsTo = (D1) => { let t = 0; for (let d = s0; d < D1; d = addDaysStr(d, 1)) if (isSat(d)) t += satQuota(d); return t; };
    // Cosa entra e cosa esce tra l'inizio finestra e la data D → saldo previsto a D (senza spese libere)
    const proj = (D) => {
      const futBonus = sum(bonuses, (b) => b.amount * yearlyDates(b.month, b.day, afterB, D).length);
      const futureIncome = salarySum(s0, D) + futBonus;
      const recurringTotal = sum(recurring, (r) => {
        const from = r.starts && r.starts > s0 ? r.starts : s0;
        const to = r.until && r.until < D ? r.until : D;
        if (from > to) return 0;
        if (!r.flex) return r.amount * monthlyCount(r.day, from, to);
        // Giorno variabile: una volta per periodo di stipendio. Il periodo di partenza conta intero
        // (è ancora in attesa); l'ultimo, se la scadenza cade a metà, conta in proporzione ai giorni.
        let n = 0;
        for (let q = period(from, s.salary_day); q.start <= to; q = period(q.end, s.salary_day)) {
          n += q.start <= from ? 1 : Math.min(1, diffDays(q.start, to) / diffDays(q.start, q.end));
        }
        return r.amount * n;
      }) + earlyPaid;
      const D1 = addDaysStr(D, 1); // le cene del giorno D contano
      const habitTotal = D <= p.end
        ? (weekly > 0 && !leftSet ? satsTo(D1) : curHabit * (diffDays(s0, D) / Math.max(1, diffDays(s0, p.end))))
        : curHabit + (weekly > 0 ? weekly * satCount(p.end, D1) : habit * habitMonths(p.end, D));
      return { futBonus, futureIncome, recurringTotal, habitTotal, end: base + futureIncome - recurringTotal - habitTotal };
    };
    goals = active.map((g) => {
      const D = g.date;
      const paydays = salaryDates(s0, D, s.salary_day).length;
      const { futBonus, futureIncome, recurringTotal, habitTotal, end } = proj(D);
      const A = end - g.amount; // quanto puoi spendere in tutto fino alla data
      const n = Math.max(1, diffDays(s0, D));
      const L = Math.min(lp, n);
      const perDay = (A - (s.margin || 0)) / n; // il margine di sicurezza resta fuori dal budget
      return {
        id: g.id, amount: g.amount, date: D, balance, expired: false,
        // left: quanto resta da spendere DA ADESSO (A è la cifra di partenza, prima delle spese libere già fatte)
        feasible: A >= 0, spendable: A, left: A + extra - spentBar, spentFree: spentBar, extraIn: extra, since: s0, perDay, income: futureIncome, bonus: futBonus,
        paydays, days: n, need: g.amount - base, recurring: recurringTotal, habit: habitTotal, budget: perDay * L, margin: s.margin || 0,
      };
    });
    // Percorso del saldo previsto: a ogni stipendio, mensilità e scadenza di un obiettivo
    const last = active[active.length - 1].date;
    const dates = new Set([...salaryDates(s0, last, s.salary_day), ...active.map((g) => g.date)]);
    for (const b of bonuses) for (const d of yearlyDates(b.month, b.day, afterB, last)) dates.add(d);
    projection = [{ date: today, balance }, ...[...dates].sort().filter((d) => d > today).map((d) => ({ date: d, balance: proj(d).end + extra - spentBar }))];
    // L'obiettivo che stringe di più decide il budget del periodo
    const bind = goals.reduce((m, g) => (g.budget < m.budget ? g : m), goals[0]);
    bind.binding = true;
    goal = bind;
    budget = bind.budget;
    remaining = budget + extra - spentBar;
    savings = 0;
  } else {
    if (hasGoal) {
      const last = goalRows[goalRows.length - 1];
      goal = { id: last.id, amount: last.amount, date: last.date, balance, expired: true };
      goals = goalRows.map((g) => ({ id: g.id, amount: g.amount, date: g.date, balance, expired: true }));
    }
    budget = salaryOf(p.start) + extra + arrivedBonus - savings;
    spentBar = spent;
    remaining = budget - spent - reserved;
  }

  const dl = Math.max(p.daysLeft, 1);
  const paidRecToday = goalMode ? sum(matched.filter((m) => m.inWin && m.date === today), (m) => m.amount) : 0;
  const spentTodayFree = spentToday - paidRecToday;
  const perDayNow = Math.max(0, (remaining + spentTodayFree) / dl);
  const todayLeft = (remaining + spentTodayFree) / dl - spentTodayFree;

  // ---- Mensilità aggiuntive: arrivata in questo periodo oppure prossima data ----
  const bon = bonuses.map((b) => {
    const arrived = yearlyDates(b.month, b.day, addDaysStr(p.start, -1), today)[0];
    const next = yearlyDates(b.month, b.day, today, addDaysStr(today, 400))[0];
    return {
      id: b.id, name: b.name, month: b.month, day: b.day, amount: b.amount,
      date: arrived || next, status: arrived ? 'arrived' : 'upcoming',
    };
  });

  // Cosa ha fatto ogni movimento al budget, per spiegarlo in parole nell'app
  const isDinner = (x) => (weekly > 0 ? countsAsDinner(x) : x.type === 'expense' && x.category === 'Ristoranti');
  const effectOf = (x) => {
    if (x.refund) return 'refund';
    if (entry && !x.fresh) return 'old';
    if (recOf.has(x.id)) return 'rec';
    if (x.type === 'income') return 'income';
    if (isDinner(x)) return 'dinner';
    if (weekly > 0 && dinnerState(x) === 'ask') return 'ask';
    return 'free';
  };

  const catMap = new Map();
  for (const x of transactions) {
    if (x.type === 'expense') catMap.set(x.category, (catMap.get(x.category) || 0) + x.amount);
  }
  const categories = [...catMap].map(([category, total]) => ({ category, total })).sort((a, b) => b.total - a.total);

  return {
    today,
    settings: { salary: s.salary, salary_day: s.salary_day, habit: s.habit, habit_weekly: weekly, margin: s.margin, habit_left: leftSet ? s.habit_left : null, dinnerSkips: [...skip].sort() },
    period: p,
    totals: {
      income: salaryOf(p.start) + extra + arrivedBonus,
      extra,
      bonus: arrivedBonus,
      spent,
      spentToday,
      spentBar,
      savings,
      toGoal: goalMode ? Math.max(0, goal.amount - balance) : 0,
      reserved,
      habitLeft: goalMode ? habitLeft : 0,
      budget,
      remaining,
      perDay: perDayNow,
      todayLeft,
    },
    balance,
    goal,
    goals,
    salaries: overrides.filter((o) => o.date >= p.start).map((o) => ({ ...o, standard: s.salary })),
    nextPayday: p.end,
    projection,
    closed: closedPeriods(history, p, s.salary_day),
    monthlyTarget: monthlyTarget(goalRows),
    recurring: rec,
    bonuses: bon,
    // Entrate automatiche del periodo (non sono movimenti registrati): stipendio e mensilità arrivate
    incomeItems: [
      { kind: 'salary', name: 'Stipendio', date: p.start, amount: salaryOf(p.start) },
      ...bon.filter((b) => b.status === 'arrived').map((b) => ({ kind: 'bonus', name: b.name, date: b.date, amount: b.amount })),
    ],
    categories,
    transactions: allTx.map((x) => ({ ...x, dn: weekly > 0 ? dinnerState(x) : 'no', eff: effectOf(x), rec: recOf.get(x.id) || null })),
    dinnerAsk,
 };
}

// Obiettivo di risparmio mensile dedotto dagli obiettivi: la differenza tipica tra due scadenze consecutive
export function monthlyTarget(goalRows) {
  const d = [];
  for (let i = 1; i < goalRows.length; i++) d.push(goalRows[i].amount - goalRows[i - 1].amount);
  if (!d.length) return null;
  d.sort((a, b) => a - b);
  return d[Math.floor(d.length / 2)];
}

// Ultimi periodi chiusi: quanto è cambiato il saldo tra la fine del periodo precedente e la fine di questo.
// Usa le fotografie giornaliere del saldo; senza una fotografia vicina al confine il mese non viene mostrato.
export function closedPeriods(history, p, salaryDay, max = 6) {
  if (!history.length) return [];
  const at = (day) => {
    let best = null;
    for (const h of history) if (h.date <= day && diffDays(h.date, day) <= 4) best = h;
    return best;
  };
  const out = [];
  let cur = period(addDaysStr(p.start, -1), salaryDay);
  for (let i = 0; i < max; i++) {
    const endB = at(addDaysStr(cur.end, -1));
    const prev = period(addDaysStr(cur.start, -1), salaryDay);
    const startB = at(addDaysStr(cur.start, -1));
    if (endB && startB && endB.date > startB.date) out.push({ start: cur.start, end: cur.end, from: startB.balance, to: endB.balance, change: endB.balance - startB.balance });
    cur = prev;
  }
  return out;
}
