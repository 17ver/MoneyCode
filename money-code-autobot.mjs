import { RULES, LOOKBACK, REVIEW_INTERVAL, parseRates, simulate } from './money-code-autobot-engine.mjs';

const el = id => document.getElementById(id);
const number = new Intl.NumberFormat('th-TH', { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat('th-TH', { style: 'percent', maximumFractionDigits: 2 });
const quote = new Intl.NumberFormat('th-TH', { maximumFractionDigits: 5 });
const labels = Object.fromEntries(RULES.map(rule => [rule.id, rule.label]));
const fields = ['currency', 'start', 'capital', 'allocation', 'cost'];
const key = 'moneycode.autobot.settings.v1';
const settings = el('settings');
const result = el('results');
const canvas = el('chart');
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
let chartData;

function set(id, value) {
  el(id).textContent = value;
}

function rows(id, values) {
  el(id).replaceChildren(...values.map(columns => {
    const tr = document.createElement('tr');
    for (const value of columns) tr.insertCell().textContent = value;
    return tr;
  }));
}

function renderChart() {
  if (!chartData) return;
  const { series, cashValue } = chartData;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 100 || height < 80) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  const css = getComputedStyle(canvas);
  const accent = css.getPropertyValue('--accent').trim();
  const muted = css.getPropertyValue('--muted').trim();
  const grid = css.getPropertyValue('--line').trim();
  const data = [cashValue, ...series.map(row => row.value)];
  const low = Math.min(...data);
  const high = Math.max(...data);
  const padding = Math.max((high - low) * 0.08, cashValue * 0.002);
  const min = low - padding;
  const max = high + padding;
  const top = 10;
  const bottom = height - 28;
  const right = width - 7;
  ctx.font = '12px system-ui';
  const left = Math.max(ctx.measureText(number.format(min)).width, ctx.measureText(number.format(max)).width) + 12;
  const y = value => bottom - (value - min) / (max - min) * (bottom - top);
  for (let i = 0; i <= 4; i++) {
    const value = min + (max - min) * i / 4;
    ctx.beginPath();
    ctx.strokeStyle = grid;
    ctx.moveTo(left, y(value));
    ctx.lineTo(right, y(value));
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.fillText(number.format(value), 0, y(value) + 4);
  }
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = muted;
  ctx.beginPath();
  ctx.moveTo(left, y(cashValue));
  ctx.lineTo(right, y(cashValue));
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(left, y(cashValue));
  series.forEach((row, i) => ctx.lineTo(left + (right - left) * (i + 1) / series.length, y(row.value)));
  ctx.stroke();
  ctx.fillText(series[0].date, left, height - 7);
  if (series.length > 1) {
    const end = series.at(-1).date;
    ctx.fillText(end, right - ctx.measureText(end).width, height - 7);
  }
}

function render(data, currency) {
  const { series, decisions, trades, account, value, cashValue, fixedValue, drawdown, lastRule } = data;
  const recent = decisions.at(-1);
  const difference = value - cashValue;
  const sign = difference > 0 ? '+' : '';
  set('pair', currency + '/THB');
  set('range', series[0].date + ' ถึง ' + series.at(-1).date + ' · ' + number.format(series.length) + ' จุดราคา');
  set('value', number.format(value) + ' ฿');
  set('profit', sign + number.format(difference) + ' ฿ (' + sign + percent.format(difference / cashValue) + ')');
  set('fixed', (value > fixedValue ? '+' : '') + number.format(value - fixedValue) + ' ฿');
  set('drawdown', percent.format(drawdown));
  set('fees', number.format(account.fees) + ' ฿');
  set('position', 'ยอดคงเหลือ ' + number.format(account.cash) + ' บาท · ' + quote.format(account.units) + ' ' + currency);
  set('review', 'ใช้ ' + labels[lastRule] + ' ตั้งแต่ ' + recent.date +
    ' · คำนวณจาก ' + LOOKBACK + ' จุดราคาถึง ' + recent.through +
    ' · ทบทวนทุก ' + REVIEW_INTERVAL + ' จุดราคา');
  set('tradeCount', trades.length ? 'ทั้งหมด ' + number.format(trades.length) + ' รายการ · แสดงล่าสุดไม่เกิน 8 รายการ' : 'ยังไม่มีรายการ');
  rows('ranking', recent.rankings.map(entry => [labels[entry.id], percent.format(entry.score), entry.id === lastRule ? 'กำลังใช้' : '']));
  rows('decisions', decisions.slice(-8).reverse().map(entry => [entry.date, entry.through, labels[entry.id]]));
  rows('trades', trades.slice(-8).reverse().map(entry => [
    entry.date, entry.side === 'buy' ? 'ซื้อ ' + currency : 'ขาย ' + currency, quote.format(entry.rate), number.format(entry.fee),
  ]));
  chartData = data;
  result.hidden = false;
  renderChart();
}

async function run(event) {
  event?.preventDefault();
  if (!settings.reportValidity()) return;
  el('run').disabled = true;
  const inputs = Object.fromEntries(fields.map(id => [id, el(id).value]));
  const { currency, start } = inputs;
  set('status', 'กำลังโหลดข้อมูลและรันพอร์ตจำลอง…');
  try {
    const warmup = new Date(start + 'T00:00:00Z');
    warmup.setUTCDate(warmup.getUTCDate() - 380);
    const query = new URLSearchParams({
      base: currency, quotes: 'THB', providers: 'ecb', from: warmup.toISOString().slice(0, 10), to: today,
    });
    const response = await fetch('https://api.frankfurter.dev/v2/rates?' + query, {
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Reference-rate request failed');
    const rates = parseRates(await response.json());
    if (!rates.some(row => row.date >= start)) {
      set('status', 'ยังไม่มีเรทอ้างอิงตั้งแต่วันที่เลือก ลองเลือกวันเริ่มที่เก่ากว่า');
      return;
    }
    const data = simulate(rates, {
      capital: Number(inputs.capital), allocation: Number(inputs.allocation) / 100,
      cost: Number(inputs.cost) / 100, start,
    });
    render(data, currency);
    try { localStorage.setItem(key, JSON.stringify(inputs)); } catch {}
    set('status', 'อัปเดตแล้ว · ข้อมูลถึง ' + data.series.at(-1).date);
  } catch {
    set('status', result.hidden
      ? 'โหลดข้อมูลไม่สำเร็จ โปรดลองอีกครั้งหรือเลือกวันเริ่มอื่น'
      : 'อัปเดตไม่สำเร็จ ขณะนี้แสดงผลการรันครั้งก่อน');
  } finally {
    el('run').disabled = false;
  }
}

el('start').max = today;
try {
  const saved = JSON.parse(localStorage.getItem(key) || '{}');
  for (const id of fields) {
    const field = el(id);
    const initial = field.value;
    if (typeof saved[id] === 'string') field.value = saved[id];
    if (!field.value || !field.validity.valid) field.value = initial;
  }
} catch {}
settings.addEventListener('submit', run);
new ResizeObserver(renderChart).observe(canvas);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', renderChart);
run();
