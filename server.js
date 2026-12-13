import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "node:fs/promises";
import path from "node:path";
import { reviewSignal, smartMoneyAgent } from "./signal-guards.js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 10000);
const TWELVE_DATA_API_KEY = process.env.TWELVE_DATA_API_KEY || process.env.TWELVEDATA_API_KEY || "";
const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID || "";
const ONESIGNAL_API_KEY = process.env.ONESIGNAL_API_KEY || "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
const SCAN_CACHE_MS = 5 * 60_000; // Cache market data for five minutes to protect the 800-credit daily plan.
const SIGNAL_COOLDOWN_MS = 10 * 60_000;
const LOSS_COOLDOWN_MS = 45 * 60_000;
const MAX_DAILY_ENTRIES = 10;
const MIN_SIGNAL_SCORE = 70;
// M5 BALANCED is the default. Set SIGNAL_MODE=STRICT in Render to restore strict entries.
const SIGNAL_MODE = process.env.SIGNAL_MODE === "STRICT" ? "STRICT" : "BALANCED";
const BALANCED_MODE = SIGNAL_MODE === "BALANCED";
const BACKGROUND_SCAN_MS = 5 * 60_000; // Keep M5 cadence during active session.
const BIT_DAILY_REQUEST_LIMIT = 500; // Together with ADAMS OPTION 150: at most 650 scheduled requests/day.
const USAGE_FILE = process.env.TWELVE_DATA_USAGE_FILE || "/data/bit-adams-api-usage.json";
const HISTORY_FILE = process.env.TRADE_HISTORY_FILE || "/data/bit-adams-trade-history.json";
let historyWritePromise = Promise.resolve();

app.use(cors());
app.use(express.json({ limit: "100kb" }));
app.use(express.text({ type: ["text/plain", "application/text"], limit: "100kb" }));

let scanCache = null;
let scanCacheAt = 0;
let scanPromise = null;
let dailyLimitResetAt = 0;
let lastProviderError = "";
let lastSuccessfulScanAt = 0;
let usageDay = "";
let usageRequests = 0;
let usageWritePromise = Promise.resolve();
function todayUtc(){return new Date().toISOString().slice(0,10)}
async function loadUsage() {
  usageDay=todayUtc();usageRequests=0;
  try {
    const loaded=JSON.parse(await fs.readFile(USAGE_FILE,"utf8"));
    if(loaded.date===usageDay && Number.isFinite(Number(loaded.requests))) usageRequests=Math.max(0,Number(loaded.requests));
  }catch(error){if(error.code!=="ENOENT") console.warn("API budget load:",error.message)}
}
function persistUsage(){
  const snapshot=JSON.stringify({date:usageDay,requests:usageRequests});
  usageWritePromise=usageWritePromise.catch(()=>{}).then(async()=>{
    try {
      await fs.mkdir(path.dirname(USAGE_FILE),{recursive:true});
      const file=USAGE_FILE+".tmp";
      await fs.writeFile(file,snapshot,"utf8");
      await fs.rename(file,USAGE_FILE);
    }catch(error){console.error("API budget persistence error:",error.message)}
  });
}
function reserveRequest(){
  if(usageDay!==todayUtc()){usageDay=todayUtc();usageRequests=0}
  if(usageRequests>=BIT_DAILY_REQUEST_LIMIT){
    dailyLimitResetAt=nextUtcMidnight();
    throw new Error("BIT ADAMS daily request budget reached. Paused to protect shared Twelve Data allowance.");
  }
  usageRequests++;
  persistUsage();
}
function activeUkSession(){return isSignalWindowOpen()}
function waitingMarketSnapshot(){
  const assets={};
  for(const symbol of ["XAUUSD","BTCUSD"]){
    const previous=scanCache?.assets?.[symbol]||{};
    const open=liveTrades.get(symbol)||null;
    assets[symbol]={...previous,symbol,name:symbolLabel(symbol),signal:"WAIT",confirmed:false,status:"WAIT",confidence:0,levels:{},
      setupReason:"Paused outside 08:00–22:00 UK to save API credits",trade:open};
  }
  return {ok:true,version:"8.27 M5 SMC TP5",updatedAt:new Date().toISOString(),cacheSeconds:SCAN_CACHE_MS/1000,
    marketSession:"PAUSED",assets};
}

const liveTrades = new Map();
const tradeHistory = new Map();
const lastSignalAt = new Map();
const lastLossAt = new Map();

const clean = value => value == null ? "" : String(value).trim();
const round = (value, digits = 2) => Number(Number(value).toFixed(digits));

function normalizePayload(body) {
  if (!body) return {};
  if (typeof body === "object") return body;
  try { return JSON.parse(String(body).trim()); }
  catch { return { message: String(body).trim() }; }
}

function normalizeSymbol(value) {
  const symbol = clean(value).toUpperCase().replace(/OANDA:|FOREXCOM:|BINANCE:|TVC:|\//g, "");
  if (symbol.includes("XAUUSD") || symbol === "GOLD") return "XAUUSD";
  if (symbol.includes("BTCUSD") || symbol.includes("BTCUSDT") || symbol === "BITCOIN") return "BTCUSD";
  return symbol || "MARKET";
}

const symbolLabel = symbol => symbol === "XAUUSD" ? "GOLD" : symbol === "BTCUSD" ? "BITCOIN" : symbol;

function isSignalWindowOpen(date = new Date()) {
  // UK local time follows GMT/BST automatically.
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone:"Europe/London", hour:"2-digit", minute:"2-digit", hourCycle:"h23" }).formatToParts(date);
  const hour = Number(parts.find(part => part.type === "hour")?.value ?? 0);
  return hour >= 8 && hour < 22;
}

function isClosedM5Candle(datetime) {
  const value = String(datetime || "").trim().replace(" ", "T");
  const iso = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + "Z";
  const start = Date.parse(iso);
  return Number.isFinite(start) && start + 5 * 60_000 <= Date.now();
}

function detectEvent(payload) {
  const raw = clean(payload.event || payload.action || payload.signal || payload.type || payload.side || payload.status || payload.message).toUpperCase();
  if (/BREAK[ -]?EVEN|\bBE\b/.test(raw)) return "BREAK_EVEN";
  if (/STOP[ -]?LOSS|\bSL\b/.test(raw)) return "SL";
  if (raw.includes("TP5")) return "TP5";
  if (raw.includes("TP4")) return "TP4";
  if (raw.includes("TP3")) return "TP3";
  if (raw.includes("TP2")) return "TP2";
  if (raw.includes("TP1")) return "TP1";
  if (/WIN|PROFIT/.test(raw)) return "WIN";
  if (/BUY|LONG/.test(raw)) return "BUY";
  if (/SELL|SHORT/.test(raw)) return "SELL";
  return "";
}

function eventTitle(event, symbol) {
  const name = symbolLabel(symbol);
  return ({ BUY:`🟢 BUY ${name}`, SELL:`🔴 SELL ${name}`, TP1:`✅ TP1 HIT • ${name}`, TP2:`✅ TP2 HIT • ${name}`, TP3:`✅ TP3 HIT • ${name}`, TP4:`✅ TP4 HIT • ${name}`, TP5:`🏆 TP5 / WIN • ${name}`, WIN:`🏆 WIN • ${name}`, SL:`⛔ STOP LOSS • ${name}`, BREAK_EVEN:`🟡 BREAK-EVEN • ${name}` })[event] || `BIT ADAMS • ${name}`;
}

function eventMessage(event, symbol, payload = {}) {
  const tf = clean(payload.timeframe || payload.tf || payload.interval);
  const lines = [`${symbolLabel(symbol)}${tf ? ` • ${tf}` : ""}`];
  const setupType = clean(payload.setupType);
  if (setupType) lines.push(`SETUP: ${setupType}`);
  if (Number.isFinite(Number(payload.qualityScore))) {
    lines.push(`SETUP QUALITY: ${Number(payload.qualityScore)}/99 (NOT win probability)`);
  }
  if (payload.agentReview?.approved === true && ["BUY","SELL"].includes(event)) {
    lines.push(`✅ M5: ${payload.agentReview.votes ?? 2}/${payload.agentReview.totalAgents ?? 5} REVIEWERS APPROVED (TREND + RISK REQUIRED)`);
    lines.push("⏰ Check the chart before entering. Demo first.");
  }
  if(payload.smartMoney?.sweep?.level) lines.push(`LIQUIDITY SWEEP: ${payload.smartMoney.sweep.level}`);
  if(payload.smartMoney?.orderBlock) lines.push(`ORDER BLOCK: ${payload.smartMoney.orderBlock.low}–${payload.smartMoney.orderBlock.high}`);
  const labels = { BUY:"🟢 SIGNAL: BUY", SELL:"🔴 SIGNAL: SELL", TP1:"✅ TAKE PROFIT 1 HIT\nMOVE SL TO ENTRY", TP2:"✅ TAKE PROFIT 2 HIT", TP3:"✅ TAKE PROFIT 3 HIT", TP4:"✅ TAKE PROFIT 4 HIT", TP5:"🏆 TAKE PROFIT 5 HIT\nTRADE WIN", WIN:"🏆 TRADE WIN", SL:"⛔ STOP LOSS HIT", BREAK_EVEN:"🟡 BREAK-EVEN\nTRADE CLOSED AT ENTRY" };
  if (labels[event]) lines.push(labels[event]);
  for (const [label, value] of [["ENTRY",payload.entry ?? payload.entryPrice],["SL",payload.sl ?? payload.stopLoss],["TP1",payload.tp1],["TP2",payload.tp2],["TP3",payload.tp3],["TP4",payload.tp4],["TP5",payload.tp5],["PRICE",payload.price ?? payload.close]]) if (clean(value)) lines.push(`${label}: ${clean(value)}`);
  const originalMessage = clean(payload.message);
  if (originalMessage && !lines.some(line => line.includes(originalMessage))) lines.push(originalMessage);
  return lines.join("\n");
}

async function sendOneSignal(title, message, data = {}) {
  if (!ONESIGNAL_APP_ID || !ONESIGNAL_API_KEY) {
    console.warn("OneSignal skipped: environment keys missing");
    return { skipped: true };
  }
  const response = await fetch("https://api.onesignal.com/notifications", {
    method: "POST",
    signal: AbortSignal.timeout(8_000),
    headers: { "Content-Type":"application/json", Authorization:`Key ${ONESIGNAL_API_KEY}` },
    body: JSON.stringify({ app_id:ONESIGNAL_APP_ID, target_channel:"push", included_segments:["Subscribed Users"], headings:{ en:title }, contents:{ en:message }, data, name:`BIT ADAMS ${Date.now()}` })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`OneSignal error ${response.status}: ${JSON.stringify(result)}`);
  return result;
}

async function sendTelegram(title, message) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.warn("Telegram skipped: environment keys missing");
    return { skipped: true };
  }
  const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    signal: AbortSignal.timeout(8_000),
    headers: { "Content-Type":"application/json" },
    body: JSON.stringify({
      chat_id: TELEGRAM_CHAT_ID,
      text: `${title}\n\n${message}`,
      disable_web_page_preview: true
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok === false) throw new Error(`Telegram error ${response.status}: ${JSON.stringify(result)}`);
  return result;
}

function ema(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1); const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function rsi(values, period = 14) {
  if (values.length <= period) return 50;
  let gains = 0, losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  if (!losses) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

function atr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const ranges = [];
  for (let i = Math.max(1, candles.length - period); i < candles.length; i++) ranges.push(Math.max(candles[i].high - candles[i].low, Math.abs(candles[i].high - candles[i-1].close), Math.abs(candles[i].low - candles[i-1].close)));
  return ranges.reduce((a,b) => a+b, 0) / Math.max(1, ranges.length);
}

function analyse(candles) {
  const closes = candles.map(x => x.close);
  const e9 = ema(closes, 9), e21 = ema(closes, 21);
  const last = closes.at(-1), prev = closes.at(-4) ?? closes[0];
  const lastE9 = e9.at(-1), lastE21 = e21.at(-1);
  const r = rsi(closes), a = atr(candles), momentum = prev ? ((last - prev) / prev) * 100 : 0;
  let bull = 0, bear = 0;
  if (lastE9 > lastE21) bull += 32; else bear += 32;
  if (last > lastE9) bull += 18; else bear += 18;
  if (r >= 52) bull += 25; else if (r <= 48) bear += 25; else { bull += 10; bear += 10; }
  if (momentum > 0) bull += 25; else if (momentum < 0) bear += 25;
  const confidence = Math.round(Math.max(bull, bear));
  const signal = confidence >= 55 ? (bull > bear ? "BUY" : "SELL") : "WAIT";
  const latest = candles.at(-1) || {};
  return { signal, confidence, price:last, datetime:latest.datetime, open:latest.open, high:latest.high, low:latest.low, ema9:lastE9, ema21:lastE21, rsi:round(r,1), atr:a, momentum:round(momentum,3) };
}

function nextUtcMidnight() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
}

async function candles(symbol) {
  if (!TWELVE_DATA_API_KEY) throw new Error("TWELVE_DATA_API_KEY missing in Render");
  reserveRequest();
  const pair = symbol === "XAUUSD" ? "XAU/USD" : "BTC/USD";
  const url = new URL("https://api.twelvedata.com/time_series");
  url.search = new URLSearchParams({ symbol:pair, interval:"5min", outputsize:"80", order:"ASC", timezone:"UTC", apikey:TWELVE_DATA_API_KEY });
  const response = await fetch(url, { signal:AbortSignal.timeout(10_000) });
  const data = await response.json();
  if (!response.ok || data.status === "error" || !Array.isArray(data.values)) {
    const message = data.message || `Twelve Data ${response.status}`;
    lastProviderError = message;
    if (/credits for the day|daily limit|quota.*day/i.test(message)) {
      const now = new Date();
      dailyLimitResetAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    }
    throw new Error(message);
  }
  return data.values.map(v => ({ datetime:v.datetime, open:Number(v.open), high:Number(v.high), low:Number(v.low), close:Number(v.close) })).filter(v => Number.isFinite(v.close) && isClosedM5Candle(v.datetime));
}

function aggregateTo15m(candles5m) {
  const groups = new Map();
  const now = Date.now();
  for (const candle of candles5m) {
    const datetime = String(candle.datetime || "").replace(" ", "T");
    const normalized = /(?:Z|[+-]\\d{2}:?\\d{2})$/i.test(datetime) ? datetime : `${datetime}Z`;
    const timestamp = Date.parse(normalized);
    if (!Number.isFinite(timestamp)) continue;
    const bucket = Math.floor(timestamp / 900_000) * 900_000;
    if (bucket + 900_000 > now) continue;
    const group = groups.get(bucket);
    if (!group) {
      groups.set(bucket, { timestamp:bucket, datetime:candle.datetime, open:candle.open, high:candle.high, low:candle.low, close:candle.close, times:new Set([timestamp]) });
      continue;
    }
    if (group.times.has(timestamp)) continue;
    group.times.add(timestamp);
    group.high = Math.max(group.high, candle.high);
    group.low = Math.min(group.low, candle.low);
    group.close = candle.close;
  }
  return [...groups.values()]
    .filter(group => group.times.size === 3)
    .sort((a,b) => a.timestamp - b.timestamp)
    .map(({datetime,open,high,low,close}) => ({datetime,open,high,low,close}));
}

function levels(symbol, direction, price, a, candles5m = []) {
  // ATR keeps levels volatility-scaled. Nearby opposing swing liquidity can
  // refine a target, while five ordered targets leave the final exit explicit.
  const digits = 2;
  const unit = Math.max(a, price * (symbol === "BTCUSD" ? 0.002 : 0.0008));
  const buy = direction === "BUY", sign = buy ? 1 : -1;
  const stopDistance = 1.8 * unit;
  const pivots=[];
  for(let i=2;i<candles5m.length-2;i++){
    const c=candles5m[i], left=candles5m.slice(i-2,i), right=candles5m.slice(i+1,i+3);
    const pivot=buy
      ? c.high>=Math.max(...left.map(x=>x.high),...right.map(x=>x.high))
      : c.low<=Math.min(...left.map(x=>x.low),...right.map(x=>x.low));
    const level=buy?c.high:c.low;
    if(pivot && sign*(level-price)>0.7*unit) pivots.push(level);
  }
  const multipliers=[1.8,2.6,3.5,4.4,5.3];
  let previous=0;
  const targets=multipliers.map(multiplier=>{
    const raw=price+sign*multiplier*unit;
    const nearby=pivots.filter(level=>sign*(level-price)>previous+0.2*unit &&
      Math.abs(Math.abs(level-price)-multiplier*unit)<=0.4*unit)
      .sort((x,y)=>Math.abs(x-raw)-Math.abs(y-raw))[0];
    const target=nearby??raw;
    previous=Math.abs(target-price);
    return round(target,digits);
  });
  return {
    entry:round(price,digits),
    sl:round(price-sign*stopDistance,digits),
    tp1:targets[0],tp2:targets[1],tp3:targets[2],tp4:targets[3],tp5:targets[4],
    targetBasis:"ATR with nearby swing-liquidity alignment"
  };
}

function saveTradeSnapshot(trade) {
  if (!trade || !trade.createdAt) return;
  trade.updatedAt = new Date().toISOString();
  tradeHistory.set(`${trade.symbol}:${trade.createdAt}`, { ...trade });
  persistTradeHistory();
}

async function loadTradeHistory() {
  try {
    const raw = await fs.readFile(HISTORY_FILE, "utf8");
    const saved = JSON.parse(raw);
    const trades = Array.isArray(saved) ? saved : Array.isArray(saved?.trades) ? saved.trades : [];
    for (const trade of trades) {
      if (trade?.symbol && trade?.createdAt) tradeHistory.set(`${trade.symbol}:${trade.createdAt}`, trade);
    }
    console.log(`Loaded ${tradeHistory.size} persisted trades from ${HISTORY_FILE}`);
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Trade history load error:", error.message);
  }
}

function persistTradeHistory() {
  const snapshot = getTradeHistory();
  historyWritePromise = historyWritePromise
    .catch(() => {})
    .then(async () => {
      try {
        await fs.mkdir(path.dirname(HISTORY_FILE), { recursive: true });
        const tempFile = `${HISTORY_FILE}.tmp`;
        await fs.writeFile(tempFile, JSON.stringify(snapshot, null, 2), "utf8");
        await fs.rename(tempFile, HISTORY_FILE);
      } catch (error) {
        console.error("Trade history persistence error:", error.message);
      }
    });
  return historyWritePromise;
}
function getTradeHistory() {
  return [...tradeHistory.values()]
    .sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0,250);
}

function londonDate(value) {
  return new Intl.DateTimeFormat("sv-SE", {timeZone:"Europe/London",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(value));
}
function dailyLossPause(symbol) {
  const today=londonDate(Date.now());
  const stopped=[...tradeHistory.values()].filter(trade => trade.status === "LOST" && trade.closedAt && londonDate(trade.closedAt) === today);
  if (stopped.length >= 3) return "Daily safety pause: three stopped trades";
  if (stopped.filter(trade=>trade.symbol === symbol).length >= 2) return "Daily safety pause: two stopped trades on this asset";
  return "";
}
function dailyEntryCount() {
  const today=londonDate(Date.now());
  return [...tradeHistory.values()].filter(trade => trade.createdAt && londonDate(trade.createdAt)===today).length;
}
function signalPauseReason(symbol) {
  if (dailyEntryCount() >= MAX_DAILY_ENTRIES) return `Daily safety pause: ${MAX_DAILY_ENTRIES} entries reached`;
  const daily=dailyLossPause(symbol);
  if (daily) return daily;
  const now = Date.now();
  const lossRemaining = LOSS_COOLDOWN_MS - (now - (lastLossAt.get(symbol) || 0));
  if (lossRemaining > 0) return `Paused after stop loss · ${Math.ceil(lossRemaining / 60_000)} min left`;
  const signalRemaining = SIGNAL_COOLDOWN_MS - (now - (lastSignalAt.get(symbol) || 0));
  if (signalRemaining > 0) return `Signal cooldown · ${Math.ceil(signalRemaining / 60_000)} min left`;
  return "";
}

async function notifyEvent(event, symbol, payload) {
  const title = eventTitle(event,symbol);
  const message = eventMessage(event,symbol,payload);
  const [oneSignal, telegram] = await Promise.allSettled([
    sendOneSignal(title, message, { source:"BIT ADAMS", event, symbol, ...payload }),
    sendTelegram(title, message)
  ]);
  if (oneSignal.status === "rejected") console.error("OneSignal error:", oneSignal.reason?.message);
  if (telegram.status === "rejected") console.error("Telegram error:", telegram.reason?.message);
  return {
    oneSignal: oneSignal.status === "fulfilled" ? oneSignal.value : { error:oneSignal.reason?.message },
    telegram: telegram.status === "fulfilled" ? telegram.value : { error:telegram.reason?.message }
  };
}

async function updateTrade(symbol, analysis) {
  let trade=liveTrades.get(symbol);
  const price=analysis.price;
  const high=Number.isFinite(analysis.m5?.high)?analysis.m5.high:price;
  const low=Number.isFinite(analysis.m5?.low)?analysis.m5.low:price;
  if(!trade && ["BUY","SELL"].includes(analysis.signal) && analysis.confirmed) {
    const cooldown=Date.now()-(lastSignalAt.get(symbol)||0);
    const lossCooldown=Date.now()-(lastLossAt.get(symbol)||0);
    if(cooldown>=SIGNAL_COOLDOWN_MS&&lossCooldown>=LOSS_COOLDOWN_MS&&dailyEntryCount()<MAX_DAILY_ENTRIES) {
      trade={symbol,direction:analysis.signal,timeframe:"M5",setupType:analysis.setupType,
        confidence:analysis.confidence,qualityScore:analysis.qualityScore,
        agentReview:analysis.agentReview,smartMoney:analysis.smartMoney,status:"OPEN",
        createdAt:new Date().toISOString(),openedOnCandle:analysis.m5?.datetime||null,
        lastTargetIndex:0,...analysis.levels};
      liveTrades.set(symbol,trade);saveTradeSnapshot(trade);lastSignalAt.set(symbol,Date.now());
      await notifyEvent(trade.direction,symbol,trade);
      return trade;
    }
  }
  if(!trade)return null;
  if(trade.openedOnCandle&&analysis.m5?.datetime===trade.openedOnCandle)return trade;
  const buy=trade.direction==="BUY";
  const hit=target=>buy?high>=target:low<=target;
  let reached=Number(trade.lastTargetIndex)||0;
  if(!reached) reached=({TP1:1,TP2:2,TP3:3,TP4:4}[trade.status]||0);
  const stop=buy?low<=trade.sl:high>=trade.sl;
  if(stop) {
    trade.status=reached===0?"LOST":"BREAK-EVEN";
    trade.closedAt=new Date().toISOString();
    if(trade.status==="LOST")lastLossAt.set(symbol,Date.now());
    saveTradeSnapshot(trade);
    await notifyEvent(trade.status==="LOST"?"SL":"BREAK_EVEN",symbol,{...trade,price});
    liveTrades.delete(symbol);
    return trade;
  }
  const targets=[trade.tp1,trade.tp2,trade.tp3,trade.tp4,trade.tp5];
  let changed=false;
  for(let i=reached;i<targets.length;i++) {
    if(!targets[i]||!hit(targets[i]))break;
    const index=i+1;
    trade.lastTargetIndex=index;
    trade.status=index===5?"WIN":`TP${index}`;
    if(index===1)trade.sl=trade.entry;
    if(index===5)trade.closedAt=new Date().toISOString();
    saveTradeSnapshot(trade);
    await notifyEvent(`TP${index}`,symbol,{...trade,price});
    changed=true;
    if(index===5) {
      liveTrades.delete(symbol);
      return trade;
    }
  }
  if(!changed)saveTradeSnapshot(trade);
  return trade;
}

async function analyseAsset(symbol) {
  // M5-only mode: all decisions use completed 5-minute candles.
  const m5Candles = await candles(symbol);
  if (m5Candles.length < 30) throw new Error("Not enough completed M5 candles");
  const m5 = analyse(m5Candles);
  const m15Candles = aggregateTo15m(m5Candles);
  if (m15Candles.length < 22) throw new Error("Not enough completed M15 candles for confirmation");
  const m15 = analyse(m15Candles);
  const latest = m5Candles.at(-1);
  const structureDirection=["BUY","SELL"].includes(m5.signal)?m5.signal:
    (["BUY","SELL"].includes(m15.signal)?m15.signal:null);
  const smartMoneyContext=structureDirection
    ? smartMoneyAgent(structureDirection,m5,m5Candles) : null;
  // Entries are triggered on M5 only when the completed M15 trend agrees.
  let signal = m5.signal;
  let setupReason = "";
  if (signal !== "WAIT" && (m15.signal !== signal || m15.confidence < 55)) {
    signal = "WAIT";
    setupReason = `M15 confirmation does not agree with M5 (M15: ${m15.signal}, score ${m15.confidence})`;
  }
  const candleRange = Math.max(0, Number(latest.high) - Number(latest.low));
  const candleBody = Math.abs(Number(latest.close) - Number(latest.open));
  const bodyRatio = candleRange > 0 ? candleBody / candleRange : 0;
  const buyCandle = Number(latest.close) > Number(latest.open);
  const sellCandle = Number(latest.close) < Number(latest.open);
  const previous = m5Candles.at(-2) || {};
  // Do not chase an extended move: require price to be close to EMA9
  // and the last completed candle to show a pullback/rejection.
  const nearTrend = m5.atr > 0 && Math.abs(m5.price - m5.ema9) <= m5.atr * (BALANCED_MODE ? 0.70 : 0.55);
  const cleanCandle = bodyRatio >= (BALANCED_MODE ? 0.36 : 0.40) && candleRange <= m5.atr * (BALANCED_MODE ? 1.55 : 1.40);
  const buyMomentum = m5.rsi >= 50 && m5.rsi <= (BALANCED_MODE ? 70 : 68) && m5.momentum > 0;
  const sellMomentum = m5.rsi <= 50 && m5.rsi >= (BALANCED_MODE ? 30 : 32) && m5.momentum < 0;
  const buyPullback = Number.isFinite(previous.low) &&
    previous.low <= m5.ema9 + m5.atr * (BALANCED_MODE ? 0.35 : 0.25) &&
    Number(latest.close) > Number(latest.open) &&
    Number(latest.close) > Number(previous.close) &&
    Number(latest.close) >= m5.ema9;
  const sellPullback = Number.isFinite(previous.high) &&
    previous.high >= m5.ema9 - m5.atr * (BALANCED_MODE ? 0.35 : 0.25) &&
    Number(latest.close) < Number(latest.open) &&
    Number(latest.close) < Number(previous.close) &&
    Number(latest.close) <= m5.ema9;
  // Balanced mode also recognises controlled trend continuations after an M5
  // close beyond the previous candle's extreme. Prevent chasing price by
  // retaining a strict ATR limit and all M15, momentum and dual-agent guards.
  const continuationBand = BALANCED_MODE && m5.atr > 0 &&
    Math.abs(m5.price - m5.ema9) <= m5.atr * 1.10;
  const buyContinuation = continuationBand &&
    m5.ema9 > m5.ema21 && Number(latest.close) > Number(previous.high);
  const sellContinuation = continuationBand &&
    m5.ema9 < m5.ema21 && Number(latest.close) < Number(previous.low);
  // Additional controlled breakout route, subject to all M15, Risk,
  // cooldown and closed-candle checks.
  const breakoutBand = BALANCED_MODE && m5.atr > 0 &&
    Math.abs(m5.price - m5.ema9) <= m5.atr * 1.30;
  const buyBreakout = breakoutBand && m5.ema9 > m5.ema21 &&
    Number(latest.close) > Number(previous.high);
  const sellBreakout = breakoutBand && m5.ema9 < m5.ema21 &&
    Number(latest.close) < Number(previous.low);
  const buyStructure = (nearTrend && buyPullback) || buyContinuation || buyBreakout;
  const sellStructure = (nearTrend && sellPullback) || sellContinuation || sellBreakout;
  if (signal === "BUY" && (m5.confidence < MIN_SIGNAL_SCORE || !buyCandle || !cleanCandle || !buyMomentum || !buyStructure)) {
    signal = "WAIT";
    setupReason = m5.confidence < MIN_SIGNAL_SCORE ? `M5 score below minimum ${MIN_SIGNAL_SCORE}` : !buyCandle ? "Wait for a completed bullish M5 candle" : !cleanCandle ? "M5 candle is weak or oversized — wait" : !buyMomentum ? "BUY momentum/RSI is stretched — wait" : "Waiting for safe M5 BUY pullback or controlled continuation";
  } else if (signal === "SELL" && (m5.confidence < MIN_SIGNAL_SCORE || !sellCandle || !cleanCandle || !sellMomentum || !sellStructure)) {
    signal = "WAIT";
    setupReason = m5.confidence < MIN_SIGNAL_SCORE ? `M5 score below minimum ${MIN_SIGNAL_SCORE}` : !sellCandle ? "Wait for a completed bearish M5 candle" : !cleanCandle ? "M5 candle is weak or oversized — wait" : !sellMomentum ? "SELL momentum/RSI is stretched — wait" : "Waiting for safe M5 SELL pullback or controlled continuation";
  } else if (signal === "WAIT") {
    setupReason = "Waiting for clear M5 trend and momentum";
  }
  const candidateLevels = signal === "WAIT" ? {} : levels(symbol,signal,m5.price,m5.atr,m5Candles);
  const agentReview = signal === "WAIT" ? null : reviewSignal(signal,m5,m15,m5Candles,candidateLevels,SIGNAL_MODE);
  if (agentReview && !agentReview.approved) {
    signal = "WAIT";
    setupReason = agentReview.reason;
  }
  if (signal !== "WAIT" && !liveTrades.has(symbol)) {
    const pauseReason = signalPauseReason(symbol);
    if (pauseReason) {
      signal = "WAIT";
      setupReason = pauseReason;
    }
  }
  if (signal !== "WAIT" && !isSignalWindowOpen()) {
    signal = "WAIT";
    setupReason = "Signal schedule is 08:00–22:00 UK time";
  }
  if (liveTrades.has(symbol)) {
    signal = "WAIT";
    setupReason = "Trade already open — monitoring TP/SL; no duplicate entry";
  }
  const continuationSetup = (signal === "BUY" && (buyContinuation || buyBreakout) && !(nearTrend && buyPullback)) ||
    (signal === "SELL" && (sellContinuation || sellBreakout) && !(nearTrend && sellPullback));
  const smartMoney=agentReview?.smartMoney ?? null;
  const setupType = signal === "WAIT" ? "WAIT" :
    `M5 ${SIGNAL_MODE} ${smartMoney?.approved ? "LIQUIDITY SWEEP + ORDER BLOCK RETEST" : (continuationSetup ? "TREND CONTINUATION" : "PULLBACK")} FIVE-REVIEWER`;
  const result = {
    symbol, name:symbolLabel(symbol), price:m5.price, signal,
    confidence:signal === "WAIT" ? 0 : agentReview.qualityScore,
    qualityScore:agentReview?.qualityScore ?? null, agentReview,
    smartMoney:agentReview?.smartMoney ?? smartMoneyContext,
    setupType, setupReason, status:signal === "WAIT" ? "WAIT" : "CONFIRMED",
    confirmed:signal !== "WAIT", m5, m15, timeframes:{ M5:m5, M15:m15 },
    chartCandles:m5Candles.slice(-60)
  };
  result.levels = signal === "WAIT" ? {} : candidateLevels;
  result.trade = await updateTrade(symbol,result);
  if (!liveTrades.has(symbol)) {
    const pauseReason = signalPauseReason(symbol);
    if (pauseReason && ["BUY","SELL"].includes(result.signal)) {
      result.signal = "WAIT";
      result.status = "WAIT";
      result.confirmed = false;
      result.setupType = "WAIT";
      result.setupReason = pauseReason;
      result.levels = {};
    }
  }
  return result;
}

function isGoldWeekendClosed(date = new Date()) {
  // Spot XAU/USD does not trade in the Saturday/Sunday daytime weekend.
  // Monday-Friday M5 scanning continues normally; BTCUSD stays 24/7.
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone:"Europe/London",weekday:"short"
  }).format(date);
  return day === "Sat" || day === "Sun";
}

async function performScan() {
  const gold = isGoldWeekendClosed()
    ? Promise.resolve({
        symbol:"XAUUSD",name:"GOLD",price:null,signal:"WAIT",
        confidence:0,confirmed:false,status:"MARKET_CLOSED",
        setupType:"WAIT",setupReason:"Gold market closed for the weekend",
        levels:{},timeframes:{},chartCandles:[],trade:liveTrades.get("XAUUSD")||null
      })
    : analyseAsset("XAUUSD");
  const settled = await Promise.allSettled([gold,analyseAsset("BTCUSD")]);
  const assets = {};
  for (let i=0;i<settled.length;i++) {
    const symbol = i === 0 ? "XAUUSD" : "BTCUSD";
    assets[symbol] = settled[i].status === "fulfilled" ? settled[i].value : { symbol, name:symbolLabel(symbol), signal:"WAIT", confidence:0, status:"ERROR", error:settled[i].reason?.message || "Data unavailable", timeframes:{} };
  }
  return { ok:true, version:"8.27 M5 SMC TP5", updatedAt:new Date().toISOString(), cacheSeconds:SCAN_CACHE_MS / 1000, assets };
}

async function getScan(force = false) {
  // Never spend credits just because the dashboard is opened outside signal hours.
  // Preserve live-trade monitoring until any existing position is settled.
  if(!activeUkSession() && liveTrades.size===0) return waitingMarketSnapshot();
  if (dailyLimitResetAt > Date.now()) {
    if (scanCache) return scanCache;
    const error = `Twelve Data daily credits exhausted. Retry after ${new Date(dailyLimitResetAt).toISOString()}.`;
    return { ok:true, version:"8.27 M5 SMC TP5", updatedAt:new Date().toISOString(), cacheSeconds:SCAN_CACHE_MS/1000, assets:{
      XAUUSD:{symbol:"XAUUSD",name:"GOLD",signal:"WAIT",confidence:0,status:"ERROR",error,timeframes:{}},
      BTCUSD:{symbol:"BTCUSD",name:"BITCOIN",signal:"WAIT",confidence:0,status:"ERROR",error,timeframes:{}}
    }};
  }
  if (!force && scanCache && Date.now()-scanCacheAt < SCAN_CACHE_MS) return scanCache;
  if (scanPromise) return scanPromise;
  scanPromise = performScan().then(data => {
    scanCache=data;
    scanCacheAt=Date.now();
    const errors=Object.values(data.assets || {}).filter(asset => asset.status === "ERROR").map(asset => asset.error).filter(Boolean);
    if (errors.length) lastProviderError=errors[0];
    else { lastProviderError=""; lastSuccessfulScanAt=scanCacheAt; }
    return data;
  }).finally(() => { scanPromise=null; });
  return scanPromise;
}

app.get("/health", (req,res) => {
  const dailyLimit = dailyLimitResetAt > Date.now();
  const fresh = lastSuccessfulScanAt > 0 && Date.now() - lastSuccessfulScanAt < SCAN_CACHE_MS * 2;
  const marketDataStatus = !TWELVE_DATA_API_KEY ? "NOT_CONFIGURED" : dailyLimit ? "DAILY_LIMIT" : fresh ? "CONNECTED" : scanCache ? "UNAVAILABLE" : "CHECKING";
  res.json({ ok:true, service:"BIT ADAMS SERVER", version:"8.27 M5 SMC TP5", status:"UP", signalMode:SIGNAL_MODE, twelveDataConfigured:Boolean(TWELVE_DATA_API_KEY), marketDataStatus, marketDataError:lastProviderError || null, marketDataUpdatedAt:lastSuccessfulScanAt ? new Date(lastSuccessfulScanAt).toISOString() : null, activeSession:activeUkSession(), signalHoursUk:"08:00–22:00", requestBudget:BIT_DAILY_REQUEST_LIMIT, requestsToday:usageRequests, sharedBudgetNote:"Shared Twelve Data account may have other consumers; request counts are approximate credits", oneSignalConfigured:Boolean(ONESIGNAL_APP_ID && ONESIGNAL_API_KEY), telegramConfigured:Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID), time:new Date().toISOString() });
});
app.get("/", (req,res) => res.json({ app:"BIT ADAMS", version:"8.27 M5 SMC TP5", status:"ONLINE", endpoints:{ health:"/health", scan:"/api/scan", market:"/api/market", testTelegram:"/api/test-telegram", tradingview:"/tradingview-webhook" } }));
app.get(["/api/scan","/api/market"], async (req,res) => { try { res.json(await getScan()); } catch(error) { res.status(503).json({ ok:false,error:error.message }); } });
app.get("/api/history", (req,res) => {
  res.json({ ok:true, updatedAt:new Date().toISOString(), trades:getTradeHistory() });
});
app.get("/api/test-telegram", async (req,res) => {
  try {
    const telegram = await sendTelegram("✅ BIT ADAMS TEST", "Notificările Telegram funcționează.");
    if (telegram.skipped) return res.status(503).json({ok:false,error:"Telegram environment keys missing"});
    res.json({ok:true,telegram});
  } catch(error) { res.status(500).json({ok:false,error:error.message}); }
});

app.post("/api/notify", async (req,res) => {
  try {
    const payload = normalizePayload(req.body);
    const event = detectEvent(payload);
    if (!event) return res.status(400).json({ok:false,error:"Unknown notification event"});
    const trade = payload.trade && typeof payload.trade === "object" ? payload.trade : {};
    const symbol = normalizeSymbol(trade.asset || trade.symbol || payload.symbol || payload.asset);
    const notification = await notifyEvent(event, symbol, {
      ...trade,
      ...payload,
      source:"BIT ADAMS APP",
      timeframe:clean(trade.timeframe || payload.timeframe)
    });
    res.json({ok:true,event,symbol,notification});
  } catch(error) {
    console.error("App notification error:",error);
    res.status(500).json({ok:false,error:error.message});
  }
});

async function tradingViewWebhook(req,res) {
  try {
    const payload=normalizePayload(req.body);
    if (WEBHOOK_SECRET && clean(payload.secret)!==WEBHOOK_SECRET) return res.status(401).json({ok:false,error:"Invalid webhook secret"});
    const event=detectEvent(payload); if(!event) return res.status(400).json({ok:false,error:"Unknown event",received:payload});
    const symbol=normalizeSymbol(payload.symbol || payload.ticker || payload.asset);
    const notification=await notifyEvent(event,symbol,{...payload,source:"TradingView",timeframe:clean(payload.timeframe||payload.tf||payload.interval)});
    res.json({ok:true,event,symbol,notification});
  } catch(error) { console.error("Webhook error:",error); res.status(500).json({ok:false,error:error.message}); }
}

app.post(["/tradingview-webhook","/webhook"],tradingViewWebhook);
app.use((req,res) => res.status(404).json({ok:false,error:"Route not found"}));
app.listen(PORT,"0.0.0.0",async () => {
  console.log(`BIT ADAMS 8.27 M5 SMC TP5 running on port ${PORT}`);
  await loadTradeHistory();
  await loadUsage();
  for (const trade of tradeHistory.values()) {
    if (trade.status === "OPEN" || trade.status === "TP1" || trade.status === "TP2") liveTrades.set(trade.symbol, trade);
  }
  getScan(true).catch(error => console.error("Initial scan error:", error.message));
  setInterval(() => {
    getScan(true).catch(error => console.error("Background scan error:", error.message));
  }, BACKGROUND_SCAN_MS);
});
