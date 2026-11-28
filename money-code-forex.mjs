import { LOOKBACK, REVIEW_INTERVAL, maxDrawdown } from './money-code-autobot-engine.mjs';

const WARMUP = 50;
const DAY_MS = 86400000;
export const PAIRS = {
  'EUR/USD': { key: 'EUR', pip: 0.0001, inverse: true },
  'GBP/USD': { key: 'GBP', pip: 0.0001, inverse: true },
  'USD/JPY': { key: 'JPY', pip: 0.01, inverse: false },
};
const NAMES = { cash: 'ถือเงินบาท', ma20: 'MA20', cdc: 'CDC แบบพื้นฐาน' };

export function pairRates(raw, pairName) {
  const pair = PAIRS[pairName];
  const byDate = new Map();
  if (!Array.isArray(raw) || !pair) throw new Error('Invalid exchange-rate data');
  for (const row of raw) {
    if (row?.base !== 'USD' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
        !Number.isFinite(row.rate) || row.rate <= 0 || ![pair.key, 'THB'].includes(row.quote)) continue;
    if (!byDate.has(row.date)) byDate.set(row.date, {});
    byDate.get(row.date)[row.quote] = row.rate;
  }
  return [...byDate].sort(([a], [b]) => a.localeCompare(b))
    .filter(([, rates]) => rates.THB && rates[pair.key])
    .map(([date, rates]) => ({
      date,
      mid: pair.inverse ? 1 / rates[pair.key] : rates[pair.key],
      quoteToTHB: pair.inverse ? rates.THB : rates.THB / rates[pair.key],
    }));
}

function strategySignals(rates) {
  let ema12 = rates[0].mid;
  let ema26 = ema12;
  let cdc = 0;
  let sum = 0;
  return rates.map(({ mid }, i) => {
    ema12 += (mid - ema12) * 2 / 13;
    ema26 += (mid - ema26) * 2 / 27;
    if (ema12 > ema26 && mid > ema12) cdc = 1;
    if (ema12 < ema26 && mid < ema12) cdc = -1;
    sum += mid;
    if (i >= 20) sum -= rates[i - 20].mid;
    const difference = mid - sum / 20;
    return { cash: 0, ma20: i < 19 || Math.abs(difference) < mid * 1e-12 ? 0 : Math.sign(difference), cdc };
  });
}

function account(capital) {
  return { balance: capital, position: null, events: [], funding: 0 };
}

function positionValue(position, bar, halfSpread) {
  return position.side * position.units *
    (bar.mid - position.side * halfSpread - position.entry) * bar.quoteToTHB;
}

function step(state, target, bar, elapsedDays, config, record = false) {
  const { leverage, marginFraction, halfSpread, fundingRate } = config;
  let forced = false;
  const open = state.position;
  if (open) {
    const charge = open.margin * leverage * fundingRate * elapsedDays;
    state.balance -= charge;
    state.funding += charge;
    open.funding += charge;
    const pnl = positionValue(open, bar, halfSpread);
    forced = state.balance + pnl <= open.margin * 0.5;
    if (forced || target !== open.side) {
      state.balance += pnl;
      state.position = null;
      if (record) state.events.push({
        date: bar.date, side: open.side, action: forced ? 'บังคับปิด' : 'ปิด',
        price: bar.mid - open.side * halfSpread, pnl: pnl - open.funding,
      });
    }
  }

  if (!forced && !state.position && target && state.balance > 0) {
    const margin = state.balance * marginFraction;
    const entry = bar.mid + target * halfSpread;
    const units = margin * leverage / (entry * bar.quoteToTHB);
    state.position = { side: target, units, entry, margin, funding: 0 };
    if (record) state.events.push({
      date: bar.date, side: target, action: 'เปิด', price: entry, pnl: null,
    });
  }
  return state.balance + (state.position ? positionValue(state.position, bar, halfSpread) : 0);
}

export function simulateForex(rates, inputs) {
  const { capital, start, mode, leverage, marginFraction, spreadPips, fundingRate, pair } = inputs;
  const first = rates.findIndex(bar => bar.date >= start);
  if (first < WARMUP + LOOKBACK) throw new Error('ข้อมูลย้อนหลังไม่พอก่อนวันเริ่ม');
  const settings = { leverage, marginFraction, halfSpread: spreadPips * PAIRS[pair].pip / 2, fundingRate };
  if (rates.some(bar => bar.mid <= settings.halfSpread)) throw new Error('Spread สูงกว่าที่แบบจำลองรองรับ');
  const signals = strategySignals(rates);
  const bank = account(capital);
  const strategies = Object.keys(NAMES).map(id => ({ id, bank: account(capital), history: [] }));
  const series = [];
  const reviews = [];
  let selected = 'cash';
  for (let i = WARMUP; i < rates.length; i++) {
    const bar = rates[i];
    const previous = rates[i - 1];
    const days = (Date.parse(bar.date) - Date.parse(previous.date)) / DAY_MS;
    if (i >= first) {
      if ((i - first) % REVIEW_INTERVAL === 0) {
        const rankings = strategies.map(({ id, history }) => {
          const values = history.slice(-LOOKBACK);
          const score = values.at(-1) / values[0] - 1 - 0.5 * maxDrawdown(values);
          return { id, score: Number.isFinite(score) && values[0] > 0 ? score : -Infinity };
        }).sort((a, b) => b.score - a.score);
        selected = mode === 'adaptive' ? rankings[0].id : mode;
        reviews.push({ date: bar.date, through: previous.date, selected, rankings });
      }
      series.push({ date: bar.date, value: step(bank, signals[i - 1][selected], bar, days, settings, true) });
    }
    for (const strategy of strategies) {
      strategy.history.push(step(strategy.bank, signals[i - 1][strategy.id], bar, days, settings));
    }
  }
  return { bank, reviews, series, drawdown: maxDrawdown([capital, ...series.map(row => row.value)]) };
}

const $ = id => document.getElementById(id);
const fmt = new Intl.NumberFormat('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rateFmt = new Intl.NumberFormat('th-TH', { maximumFractionDigits: 5 });
const pct = new Intl.NumberFormat('th-TH', { style: 'percent', maximumFractionDigits: 2 });
const sideName = side => side > 0 ? 'Long' : 'Short';
const signed = value => (value > 0 ? '+' : '') + fmt.format(value);
const storageKey = 'moneycode.forex.settings.v1';
let plotted;

function cellRows(tbody, rows) {
  tbody.replaceChildren(...rows.map(values => {
    const tr = document.createElement('tr');
    for (const value of values) tr.insertCell().textContent = value;
    return tr;
  }));
}

function draw() {
  if (!plotted) return;
  const { series, capital } = plotted;
  const canvas = $('plot');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 140) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(scale, scale);
  const css = getComputedStyle(canvas);
  const values = [capital, ...series.map(row => row.value)];
  const max = Math.max(...values);
  const min = Math.min(...values);
  const pad = Math.max((max - min) * 0.08, capital * 0.002);
  const top = 12, bottom = height - 25, right = width - 8;
  ctx.font = '12px system-ui';
  const left = Math.max(ctx.measureText(fmt.format(min - pad)).width, ctx.measureText(fmt.format(max + pad)).width) + 10;
  const y = value => bottom - (value - min + pad) / (max - min + 2 * pad) * (bottom - top);
  const muted = css.getPropertyValue('--muted').trim();
  ctx.fillStyle = muted;
  ctx.strokeStyle = css.getPropertyValue('--line').trim();
  for (let i = 0; i <= 4; i++) {
    const value = min - pad + (max - min + 2 * pad) * i / 4;
    ctx.beginPath();
    ctx.moveTo(left, y(value));
    ctx.lineTo(right, y(value));
    ctx.stroke();
    ctx.fillText(fmt.format(value), 0, y(value) + 4);
  }
  ctx.strokeStyle = muted;
  ctx.setLineDash([5, 5]);
  ctx.beginPath();
  ctx.moveTo(left, y(capital));
  ctx.lineTo(right, y(capital));
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = css.getPropertyValue('--accent').trim();
  ctx.lineWidth = 2;
  ctx.beginPath();
  values.forEach((value, i) => {
    const x = left + (right - left) * i / (values.length - 1);
    if (i === 0) ctx.moveTo(x, y(value));
    else ctx.lineTo(x, y(value));
  });
  ctx.stroke();
  ctx.fillText(series[0].date, left, height - 5);
  if (series.length > 1 && right - left > 175) {
    const end = series.at(-1).date;
    ctx.fillText(end, right - ctx.measureText(end).width, height - 5);
  }
}

function render(result, options) {
  const { bank, reviews, series, drawdown } = result;
  const { capital, pair } = options;
  const current = series.at(-1);
  const latest = reviews.at(-1);
  const pnl = current.value - capital;
  const open = bank.position;
  const set = (id, value) => { $(id).textContent = value; };
  set('pairTitle', pair);
  set('range', series[0].date + ' ถึง ' + current.date + ' · ' + series.length.toLocaleString('th-TH') + ' จุดราคา');
  set('equity', fmt.format(current.value) + ' ฿');
  set('pnl', signed(pnl) + ' ฿ · ' + pct.format(pnl / capital));
  set('drawdown', pct.format(drawdown));
  set('marginUsed', fmt.format(open?.margin ?? 0) + ' ฿');
  set('holding', open ? 'ถือ ' + sideName(open.side) + ' · ขนาด ' + rateFmt.format(open.units) + ' ' + pair.slice(0, 3) : 'ไม่มีสถานะเปิด');
  set('strategy', 'ใช้ ' + NAMES[latest.selected] + ' ตั้งแต่ ' + latest.date + ' · ข้อมูลให้คะแนนถึง ' + latest.through);
  set('ledgerStats', bank.events.length + ' รายการ · บังคับปิด ' +
    bank.events.filter(e => e.action === 'บังคับปิด').length + ' ครั้ง · ต้นทุนถือข้ามวัน ' + fmt.format(bank.funding) + ' บาท');
  cellRows($('ranking'), latest.rankings.map(({ id, score }) => [
    NAMES[id], Number.isFinite(score) ? pct.format(score) : '–', id === latest.selected ? 'กำลังใช้' : '',
  ]));
  cellRows($('trades'), bank.events.slice(-10).reverse().map(event => [
    event.date, event.action + ' ' + sideName(event.side), rateFmt.format(event.price),
    event.pnl === null ? '–' : signed(event.pnl),
  ]));
  $('results').hidden = false;
  plotted = { series, capital };
  draw();
}

async function run(event) {
  event?.preventDefault();
  const form = $('controls');
  if (!form.reportValidity()) return;
  const fields = [...form.querySelectorAll('input,select')];
  const raw = Object.fromEntries(fields.map(field => [field.id, field.value]));
  const currentDate = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
  const { pair, start, mode } = raw;
  const options = {
    pair, start, mode, capital: Number(raw.capital), leverage: Number(raw.leverage),
    marginFraction: Number(raw.marginFraction) / 100, spreadPips: Number(raw.spreadPips),
    fundingRate: Number(raw.fundingRate) / 100,
  };
  const sourceStart = new Date(start + 'T00:00:00Z');
  sourceStart.setUTCDate(sourceStart.getUTCDate() - 380);
  const query = new URLSearchParams({
    base: 'USD', quotes: PAIRS[pair].key + ',THB', providers: 'ecb',
    from: sourceStart.toISOString().slice(0, 10), to: currentDate,
  });
  $('run').disabled = true;
  $('status').textContent = 'กำลังโหลดเรทและจำลองคำสั่ง…';
  try {
    const response = await fetch('https://api.frankfurter.dev/v2/rates?' + query, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('โหลดเรทอ้างอิงไม่สำเร็จ');
    const rates = pairRates(await response.json(), pair);
    if (!rates.some(bar => bar.date >= start)) throw new Error('ยังไม่มีเรทตั้งแต่วันเริ่มที่เลือก');
    const result = simulateForex(rates, options);
    render(result, options);
    try { localStorage.setItem(storageKey, JSON.stringify(raw)); } catch {}
    $('status').textContent = 'จำลองแล้ว · ข้อมูลถึง ' + result.series.at(-1).date;
  } catch (error) {
    $('status').textContent = (error.message && /^[ก-๙]/.test(error.message) ? error.message : 'โหลดข้อมูลไม่สำเร็จ โปรดลองอีกครั้ง') +
      ($('results').hidden ? '' : ' · ขณะนี้แสดงผลครั้งก่อน');
  } finally {
    $('run').disabled = false;
  }
}

if (typeof document !== 'undefined') {
  $('start').max = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
  try {
    const prior = JSON.parse(localStorage.getItem(storageKey) || '{}');
    for (const field of $('controls').querySelectorAll('input,select')) {
      const initial = field.value;
      if (typeof prior[field.id] === 'string') field.value = prior[field.id];
      if (!field.value || !field.validity.valid) field.value = initial;
    }
  } catch {}
  $('controls').addEventListener('submit', run);
  new ResizeObserver(draw).observe($('plot'));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);
  run();
}
