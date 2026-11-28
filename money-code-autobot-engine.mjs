export const RULES = [
  { id: 'cash', label: 'ถือเงินบาท', signal: () => false },
  { id: 'ma20', label: 'เหนือเส้นค่าเฉลี่ย 20 วัน', signal: (p, i) => p[i] > mean(p, i, 20) },
  { id: 'ma50', label: 'เหนือเส้นค่าเฉลี่ย 50 วัน', signal: (p, i) => p[i] > mean(p, i, 50) },
  { id: 'momentum', label: 'โมเมนตัม 20 วัน', signal: (p, i) => p[i] > p[i - 20] },
];

export const REVIEW_INTERVAL = 21;
export const LOOKBACK = 126;
const WARMUP = 50;
const DRAWDOWN_WEIGHT = 0.5;

function mean(prices, end, size) {
  let sum = 0;
  for (let i = end - size + 1; i <= end; i++) sum += prices[i];
  return sum / size;
}

function newAccount(capital) {
  return { cash: capital, units: 0, fees: 0 };
}

function mark(account, price, cost) {
  return account.cash + account.units * price * (1 - cost);
}

function trade(account, shouldHold, price, allocation, cost) {
  if (shouldHold && account.units === 0) {
    const budget = account.cash * allocation;
    account.units = budget / (price * (1 + cost));
    account.cash -= budget;
    const fee = account.units * price * cost;
    account.fees += fee;
    return { side: 'buy', units: account.units, fee };
  }
  if (!shouldHold && account.units > 0) {
    const units = account.units;
    const fee = units * price * cost;
    account.cash += units * price - fee;
    account.units = 0;
    account.fees += fee;
    return { side: 'sell', units, fee };
  }
  return null;
}

export function maxDrawdown(values) {
  let peak = 0;
  let worst = 0;
  for (const value of values) {
    peak = Math.max(peak, value);
    if (peak > 0) worst = Math.max(worst, (peak - value) / peak);
  }
  return worst;
}

function score(values) {
  return values.at(-1) / values[0] - 1 - DRAWDOWN_WEIGHT * maxDrawdown(values);
}

export function parseRates(rows) {
  if (!Array.isArray(rows)) throw new Error('Invalid reference-rate response');
  const dates = new Map();
  for (const row of rows) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(row?.date) && Number.isFinite(row.rate) && row.rate > 0) {
      dates.set(row.date, row.rate);
    }
  }
  return [...dates]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rate]) => ({ date, rate }));
}

export function simulate(rates, { capital, allocation, cost, start }) {
  if (!Number.isFinite(capital) || capital <= 0 ||
      !Number.isFinite(allocation) || allocation <= 0 || allocation > 1 ||
      !Number.isFinite(cost) || cost < 0 || cost >= 1) {
    throw new Error('Invalid simulation parameters');
  }
  const first = rates.findIndex(row => row.date >= start);
  if (first < WARMUP + LOOKBACK) {
    throw new Error('Insufficient price history before the starting date');
  }

  const prices = rates.map(row => row.rate);
  const candidates = RULES.map(rule => ({ rule, account: newAccount(capital), values: [] }));
  const account = newAccount(capital);
  const fixed = newAccount(capital);
  const fixedRule = RULES.find(rule => rule.id === 'ma20');
  const series = [];
  const decisions = [];
  const trades = [];
  let selected = RULES[0];

  for (let i = WARMUP; i < rates.length; i++) {
    const { date, rate } = rates[i];
    if (i >= first) {
      if ((i - first) % REVIEW_INTERVAL === 0) {
        // Candidate histories end at the previous observation when today's rule is chosen.
        const rankings = candidates.map(({ rule, values }) => ({
          id: rule.id,
          score: score(values.slice(-LOOKBACK)),
        })).sort((a, b) => b.score - a.score);
        selected = RULES.find(rule => rule.id === rankings[0].id);
        decisions.push({ date, through: rates[i - 1].date, id: selected.id, rankings });
      }
      const execution = trade(account, selected.signal(prices, i - 1), rate, allocation, cost);
      if (execution) trades.push({ date, rate, id: selected.id, ...execution });
      trade(fixed, fixedRule.signal(prices, i - 1), rate, allocation, cost);
      series.push({ date, value: mark(account, rate, cost) });
    }
    for (const { rule, account: shadow, values } of candidates) {
      trade(shadow, rule.signal(prices, i - 1), rate, allocation, cost);
      values.push(mark(shadow, rate, cost));
    }
  }

  return {
    series, decisions, trades, account,
    value: series.at(-1).value,
    drawdown: maxDrawdown([capital, ...series.map(row => row.value)]),
    cashValue: capital,
    fixedValue: mark(fixed, prices.at(-1), cost),
    lastRule: selected.id,
  };
}
