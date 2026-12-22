// 已自動填入你的 Worker URL
const WORKER_URL = "https://stock-proxy.honggu0212.workers.dev";

const urlParams = new URLSearchParams(window.location.search);
let currentAccount = urlParams.get("account") || localStorage.getItem("currentAccount") || "user1";

// 持股資料結構：
// holdings = [{ symbol, name, market, lots: [{ id, cost, qty, date }] }]
let holdings = [];
let realizedList = [];
let usdTwdRate = 32.25;
let fxReceived=false, fxMeta=null;
try {
  const cached=JSON.parse(localStorage.getItem("fxRateV31")||"null");
  if(cached && Number.isFinite(cached.price) && cached.price>0 && Number.isFinite(cached.fetchedAt)) {
    usdTwdRate=cached.price; fxMeta=cached;
  }
} catch{}
function applyFxQuote(q){
  const price=Number(q.regularMarketPrice);
  if(!Number.isFinite(price)||price<=0)return false;
  usdTwdRate=price; fxReceived=true;
  fxMeta={price,source:q.source||"匯率行情",quoteTime:Number(q.quoteTime)||null,fetchedAt:Date.now()};
  try{localStorage.setItem("fxRateV31",JSON.stringify(fxMeta));}catch{}
  return true;
}
let liveQuotes = {}; // 最新價
let livePrev = {};   // 前一日收盤價 (算今日漲跌幅用)
let liveMeta = {};   // 每檔最近一次更新：{ ts, delayed }
let liveStale = {};  // true = 目前顯示的不是即時成交價 (昨收 / 延遲價)
let expandedSet = new Set(); // 目前展開「分批成本」的股票

let countdownSeconds = 3;
let lastFetchAt = 0;
let timerInterval = null;

// 若上次同步失敗，先重試同步，避免被雲端舊資料覆蓋
let pendingSync = false;
let accountGeneration=0, dataRevision=0, loadingRemote=false;
let syncInFlight=0, accountLoaded=false;

// ---------- 小工具 ----------
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function codeOf(s) {
  return String(s || "").replace(/\.(TWO|TW)$/i, "").toUpperCase();
}

function posQty(h) {
  return h.lots.reduce((s, l) => s + l.qty, 0);
}

function posCostTotal(h) {
  return h.lots.reduce((s, l) => s + l.cost * l.qty, 0);
}

function avgCost(h) {
  const q = posQty(h);
  return q > 0 ? posCostTotal(h) / q : 0;
}

// 台股顯示成「X 張 Y 股」，美股顯示「X 股」
function fmtQty(h, qty) {
  if (h.market === "FUT") return `${+qty.toFixed(4)} 口`;
  if (h.market === "US") return `${+qty.toFixed(4)} 股`;
  const lots = Math.floor(qty / 1000 + 1e-9);
  const odd = Math.round((qty - lots * 1000) * 10000) / 10000;
  const parts = [];
  if (lots > 0) parts.push(`${lots} 張`);
  if (odd > 0 || lots === 0) parts.push(`${odd} 股`);
  return parts.join(" ");
}

// ---------- 期貨小工具 ----------
// mult = 每點價值 (台指期是 NT$/點；個股期貨是每口股數，價格就是股價)
const FUT_PRODUCTS = {
  TXF:  { name: "大台",       cid: "TXF", mult: 200 },
  MXF:  { name: "小台",       cid: "MXF", mult: 50 },
  TMF:  { name: "微台",       cid: "TMF", mult: 10 },
  STK:  { name: "個股期貨",   custom: true, mult: 2000 },
  STKM: { name: "小型個股期貨", custom: true, mult: 100 },
};
const isFut = h => h.market === "FUT";
const dirOf = h => (h.side === "S" ? -1 : 1);                 // 多 +1 / 空 -1
const multOf = h => (isFut(h) ? (Number(h.mult) || 1) : 1);
const qsymOf = h => h.qsym || h.symbol; // 空單的 symbol 帶 #S，查報價要用原本的代號
const marketLabel = h =>
  isFut(h) ? `期貨·${h.side === "S" ? "空" : "多"}` : h.side === "S" ? `${h.market}·空` : h.market;

function fmtPct(v) {
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}

// 把舊格式 {symbol,name,market,cost,qty} 轉成新格式，並合併重複代號
function normalizeHoldings(list) {
  const map = new Map();
  (Array.isArray(list) ? list : []).forEach(h => {
    if (!h || !h.symbol) return;

    let lots;
    if (Array.isArray(h.lots)) {
      lots = h.lots
        .filter(l => l && Number(l.qty) > 0)
        .map(l => ({ id: l.id || uid(), cost: Number(l.cost), qty: Number(l.qty), date: l.date || "" }));
    } else {
      lots = Number(h.qty) > 0
        ? [{ id: uid(), cost: Number(h.cost), qty: Number(h.qty), date: "" }]
        : [];
    }

    if (map.has(h.symbol)) {
      map.get(h.symbol).lots.push(...lots);
    } else {
      const extra = h.market === "FUT"
        ? { fkey: h.fkey, side: h.side === "S" ? "S" : "L", mult: Number(h.mult) || 1 }
        : h.side === "S"
        ? { side: "S", qsym: h.qsym || String(h.symbol).split("#")[0] }
        : {};
      map.set(h.symbol, { symbol: h.symbol, name: h.name || "", market: h.market || "US", lots, ...extra });
    }
  });
  return [...map.values()].filter(h => h.lots.length > 0);
}

// ---------- 記住今天最後一次的成交價 (存在瀏覽器，換頁/重開也還在) ----------
function todayStr() {
  return new Date().toLocaleDateString("zh-TW");
}

function loadSavedQuotes() {
  try {
    const saved = JSON.parse(localStorage.getItem("savedQuotes") || "{}");
    const today = todayStr();
    for (const [sym, v] of Object.entries(saved)) {
      if (v && v.d === today && v.p > 0) {
        liveQuotes[sym] = v.p;
        if (v.prev > 0) livePrev[sym] = v.prev;
        liveStale[sym] = true;
        liveMeta[sym] = {quoteTime: v.t || null, source:"local-cache", fetchedAt:0, stale:true};
      }
    }
  } catch (e) {}
}

function saveQuote(symbol, price, prev, quoteTime) {
  try {
    const saved = JSON.parse(localStorage.getItem("savedQuotes") || "{}");
    saved[symbol] = { p: price, prev: prev || null, d: todayStr(), t:quoteTime || null };
    localStorage.setItem("savedQuotes", JSON.stringify(saved));
  } catch (e) {}
}

// ---------- 啟動 ----------
document.addEventListener("DOMContentLoaded", async () => {
  const accountInput = document.getElementById("accountInput");
  if (accountInput) accountInput.value = currentAccount;

  updateAccountTitle();
  loadSavedQuotes();
  updateQtyInputs();
  setupFormEvents();

  // 1. 載入雲端資料
  await loadDataFromRemote();

  // 各市場非同步載入，互不等待；先啟動計時器與事件。
  startCountdown();
  fetchData();

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      for(const state of Object.values(pollStates)) state.next=0;
      fetchData(); refreshCloud(); if(chartView) loadChartHistory();
    } else {
      document.getElementById("countdownText").textContent="背景暫停";
    }
  });
  document.getElementById("quoteDialog").addEventListener("close",disposeChart);
  document.getElementById("chartFit").addEventListener("click",()=>{
    if(chartView?.chart){chartView.chart.timeScale().fitContent();chartView.chart.priceScale("right").applyOptions({autoScale:true});}
  });
  document.getElementById("chartClose").addEventListener("click",()=>{disposeChart();document.getElementById("quoteDialog").close();});
  document.getElementById("chartInterval").addEventListener("change",()=>{ if(chartView && window.LightweightCharts){chartView.interval=document.getElementById("chartInterval").value; resetChart(); loadChartHistory();} });
});

// ---------- 表單：代號 / 名稱自動帶入 ----------
function updateQtyInputs() {
  const market = document.getElementById("market")?.value;
  const lotsEl = document.getElementById("qtyLots");
  const oddEl = document.getElementById("qtyOdd");
  const symEl = document.getElementById("symbol");
  const costEl = document.getElementById("cost");
  const futBox = document.getElementById("futFields");
  const sideEl = document.getElementById("stockSide");
  if (!lotsEl || !oddEl) return;

  const fut = market === "FUT";
  const short = !fut && sideEl?.value === "S";
  if (sideEl) sideEl.style.display = fut ? "none" : "";
  if (futBox) futBox.style.display = fut ? "contents" : "none";
  if (symEl) {
    symEl.style.display = fut ? "none" : "";
    symEl.required = !fut; // 隱藏的必填欄位會讓瀏覽器擋住送出
  }

  lotsEl.style.display = (market === "US" || fut) ? "none" : "";
  if (market === "US" || fut) lotsEl.value = "";
  oddEl.style.display = fut ? "none" : "";
  if (fut) oddEl.value = "";
  oddEl.placeholder = market === "US" ? "持有股數" : "零股股數 (可留空)";
  if (costEl) costEl.placeholder = fut ? "進場價 (點數；個股期貨填股價)" : short ? "放空價 (每股)" : "買入成本 (每股)";

  if (fut) {
    updateFutFields();
    setHint("📈 期貨損益 = 價差 × 每點價值 × 口數 (做空反向)，未計手續費與期交稅。");
  } else if (short) {
    setHint("🔻 放空損益 = (放空價 − 現價) × 股數；未計借券費/融券利息、保證金、手續費與證交稅。");
  } else if (typeof DEFAULT_HINT !== "undefined") {
    setHint(DEFAULT_HINT);
  }
}

// 選商品時：帶入每點價值、個股期貨才顯示代號欄、月份預設當月
function updateFutFields() {
  const p = FUT_PRODUCTS[document.getElementById("futProduct")?.value];
  if (!p) return;
  const cidEl = document.getElementById("futCid");
  if (cidEl) cidEl.style.display = p.custom ? "" : "none";
  const multEl = document.getElementById("futMult");
  if (multEl) multEl.value = p.mult;
  const monthEl = document.getElementById("futMonth");
  if (monthEl && !monthEl.value) {
    const d = new Date();
    monthEl.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
}
window.updateQtyInputs = updateQtyInputs;

// 依市場補上 .TW / .TWO 後綴
function buildSymbol(symbol, market) {
  let s = symbol.toUpperCase();
  if (market === "TW" && !s.includes(".")) s += ".TW";
  if (market === "TWO" && !s.includes(".")) s += ".TWO";
  return s;
}

function addLot(symbol, name, market, cost, qty, extra = {}) {
  const lot = { id: uid(), cost, qty, date: new Date().toLocaleDateString("zh-TW") };
  const existing = holdings.find(h => h.symbol === symbol);
  if (existing) {
    existing.lots.push(lot); // 同一檔股票：加一批，成本自動合併計算
    if (!existing.name && name) existing.name = name;
  } else {
    holdings.push({ symbol, name, market, lots: [lot], ...extra });
  }
}

// ---------- 新增期貨部位 ----------
async function submitFuture(form) {
  const prodKey = document.getElementById("futProduct").value;
  const p = FUT_PRODUCTS[prodKey];
  const cid = p.custom
    ? document.getElementById("futCid").value.trim().toUpperCase()
    : p.cid;
  const ym = document.getElementById("futMonth").value.replace(/\D/g, ""); // 2026-11 -> 202611
  const side = document.getElementById("futSide").value === "S" ? "S" : "L";
  const mult = parseFloat(document.getElementById("futMult").value);
  const qty = parseFloat(document.getElementById("futQty").value);
  const cost = parseFloat(document.getElementById("cost").value);

  if (!cid) { alert("請輸入個股期貨代號 (例如 CDF)"); return; }
  if (!/^\d{6}$/.test(ym)) { alert("請選擇到期月份"); return; }
  if (isNaN(cost) || cost <= 0) { alert("請輸入正確的進場價"); return; }
  if (!(qty > 0)) { alert("請輸入口數"); return; }
  if (!(mult > 0)) { alert("請輸入每點價值"); return; }

  const fkey = `${cid}:${ym}`;
  const symbol = `${fkey}:${side}`; // 同合約的多單、空單分開記
  const userName = document.getElementById("name").value.trim();
  const name = userName || `${p.custom ? cid : p.name} ${ym.slice(0, 4)}/${ym.slice(4)}`;

  addLot(symbol, name, "FUT", cost, qty, { fkey, side, mult });
  await saveAndSync();

  form.reset();
  autoFilledName = false;
  updateQtyInputs();
}

// ---------- 台股代號 → 名稱 自動帶入 ----------
// 這只是「輔助」：查不到、太慢、失敗都不會擋住任何操作，名稱隨時可以自己打
const DEFAULT_HINT = "💡 台股輸入代號後會自動帶出名稱；查不到時請自行輸入。";
let autoFilledName = false; // 名稱欄目前的內容是系統自動填的
let lookupSeq = 0;          // 用來丟棄過期的查詢結果
let lookupTimer = null;

function setHint(text) {
  const el = document.getElementById("lookupHint");
  if (el) el.textContent = text;
}

// 最多等 4 秒，逾時就當作查不到
async function lookupTwName(code) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(`${WORKER_URL}?action=lookup&q=${encodeURIComponent(code)}`, { signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const matches = Array.isArray(data.matches) ? data.matches : [];
    return matches.find(m =>
      (m.market === "TW" || m.market === "TWO") &&
      String(m.symbol).split(".")[0].toUpperCase() === code
    ) || null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function autoFillName() {
  const symEl = document.getElementById("symbol");
  const nameEl = document.getElementById("name");
  const marketEl = document.getElementById("market");

  const code = symEl.value.trim().toUpperCase().replace(/\.(TWO|TW)$/, "");
  if (!/^\d{4,6}[A-Z]?$/.test(code)) return; // 不是台股代號格式 (例如美股)，不查

  // 使用者自己打了名稱，就不要覆蓋
  if (nameEl.value.trim() && !autoFilledName) return;

  const seq = ++lookupSeq;
  setHint("🔍 查詢名稱中... (查不到也可以自己輸入)");

  const hit = await lookupTwName(code);
  if (seq !== lookupSeq) return; // 這次查詢已過期 (使用者又改了代號 / 自己打了名稱 / 已送出)

  if (hit) {
    nameEl.value = hit.name;
    autoFilledName = true;
    marketEl.value = hit.market; // 順便自動選對上市 / 上櫃
    updateQtyInputs();
    setHint(`✅ 已自動帶入：${hit.name}（可自行修改）`);
  } else {
    if (autoFilledName) { nameEl.value = ""; autoFilledName = false; }
    setHint("⚠️ 查不到名稱，請自行輸入");
  }
}

function setupFormEvents() {
  const symEl = document.getElementById("symbol");
  const nameEl = document.getElementById("name");
  const marketEl = document.getElementById("market");
  const form = document.getElementById("addForm");

  if (marketEl) marketEl.addEventListener("change", updateQtyInputs);
  const futProductEl = document.getElementById("futProduct");
  if (futProductEl) futProductEl.addEventListener("change", updateFutFields);
  const stockSideEl = document.getElementById("stockSide");
  if (stockSideEl) stockSideEl.addEventListener("change", updateQtyInputs);

  if (symEl) {
    // 打字停下 0.6 秒後自動查；離開欄位時立刻查
    symEl.addEventListener("input", () => {
      clearTimeout(lookupTimer);
      lookupTimer = setTimeout(autoFillName, 600);
    });
    symEl.addEventListener("change", () => {
      clearTimeout(lookupTimer);
      autoFillName();
    });
  }

  if (nameEl) {
    // 使用者自己動手改名稱 → 取消進行中的查詢，之後不再覆蓋
    nameEl.addEventListener("input", () => {
      autoFilledName = false;
      lookupSeq++;
    });
  }

  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if(!accountLoaded)return;

    // 送出時：取消所有進行中的查詢，絕不等待查詢結果
    clearTimeout(lookupTimer);
    lookupSeq++;

    if (marketEl.value === "FUT") {
      await submitFuture(form);
      return;
    }

    const symbolRaw = symEl.value.trim();
    const market = marketEl.value;
    const cost = parseFloat(document.getElementById("cost").value);
    const lotCount = parseFloat(document.getElementById("qtyLots").value) || 0;
    const oddCount = parseFloat(document.getElementById("qtyOdd").value) || 0;
    const qty = market === "US" ? oddCount : lotCount * 1000 + oddCount;

    if (!symbolRaw) {
      alert("請輸入股票代號");
      return;
    }
    if (isNaN(cost) || cost <= 0) {
      alert("請輸入正確的買入成本");
      return;
    }
    if (!(qty > 0)) {
      alert(market === "US" ? "請輸入持有股數" : "請輸入張數或零股股數");
      return;
    }

    // 名稱沒填 (查不到又沒自己打) 就先用代號當名稱，不擋住使用者
    const name = nameEl.value.trim() || symbolRaw.toUpperCase();
    const symbol = buildSymbol(symbolRaw, market);

    const isShort = document.getElementById("stockSide")?.value === "S";
    // 空單另立一筆 (symbol 加 #S)，不會跟同檔的多單混在一起
    addLot(isShort ? `${symbol}#S` : symbol, name, market, cost, qty, isShort ? { side: "S", qsym: symbol } : {});
    await saveAndSync();

    form.reset();
    autoFilledName = false;
    setHint(DEFAULT_HINT);
    updateQtyInputs();
  });
}

// ---------- 帳號切換 ----------
async function switchAccount() {
  const accountInput = document.getElementById("accountInput");
  const newAccount = accountInput.value.trim().toLowerCase();

  if (!newAccount) {
    alert("請輸入有效的帳號名稱");
    return;
  }

  if(syncInFlight || pendingSync){alert("請先完成目前帳號的雲端同步，再切換帳號。");return;}
  accountGeneration++;
  for(const key of Object.keys(quoteChecks))delete quoteChecks[key];
  if(chartView) {disposeChart();document.getElementById("quoteDialog").close();}
  currentAccount = newAccount;
  accountLoaded=false;
  document.querySelector("#addForm button[type=submit]").disabled=true;
  holdings=[];realizedList=[];renderAll();
  for(const state of Object.values(pollStates)){state.next=0;state.slowAt=Date.now()+3000;state.missing=true;}
  pendingSync = false;
  liveQuotes = {};
  livePrev = {};
  liveStale = {};
  liveMeta = {};
  expandedSet = new Set();
  loadSavedQuotes();
  localStorage.setItem("currentAccount", currentAccount);
  updateAccountTitle();

  await loadDataFromRemote();
  await fetchData();
}
window.switchAccount = switchAccount;

function updateAccountTitle() {
  document.querySelectorAll(".accountTitle").forEach(el => el.textContent = currentAccount);
}

// ---------- 摺疊 / 分批成本 ----------
function toggleLots(symbol) {
  if (expandedSet.has(symbol)) expandedSet.delete(symbol);
  else expandedSet.add(symbol);
  renderAll();
}
window.toggleLots = toggleLots;

function deleteLot(symbol, lotId) {
  const item = holdings.find(h => h.symbol === symbol);
  if (!item) return;
  if (!confirm("確定刪除這一筆買入紀錄？")) return;

  item.lots = item.lots.filter(l => l.id !== lotId);
  if (item.lots.length === 0) {
    holdings = holdings.filter(h => h.symbol !== symbol);
  }
  saveAndSync();
}
window.deleteLot = deleteLot;

// ---------- 賣出 (先進先出：先賣最早買進的那批) ----------
function sellStock(symbol) {
  const item = holdings.find(h => h.symbol === symbol);
  if (!item) return;

  const totalQty = posQty(item);
  const currentPrice = liveQuotes[symbol] || avgCost(item);
  const fut = isFut(item);
  const short = !fut && dirOf(item) < 0;
  const verb = fut ? "平倉" : short ? "回補" : "賣出";
  const unitHint = fut ? "（口）" : item.market === "US" ? "" : "（1 張 = 1000 股）";

  const sellQtyStr = prompt(
    fut
      ? `【平倉 ${item.name || item.symbol}】\n目前持有：${fmtQty(item, totalQty)}（${item.side === "S" ? "空單" : "多單"}）\n請輸入平倉口數${unitHint}：`
      : `【${verb} ${item.name || qsymOf(item)}】\n目前${short ? "空單" : "持有"}：${fmtQty(item, totalQty)}（共 ${totalQty} 股）\n請輸入${verb}股數${unitHint}：`,
    totalQty
  );
  if (sellQtyStr === null) return;

  const sellQty = parseFloat(sellQtyStr);
  if (isNaN(sellQty) || sellQty <= 0 || sellQty > totalQty + 1e-9) {
    alert("請輸入有效的賣出股數！");
    return;
  }

  const sellPriceStr = prompt(fut ? `請輸入平倉價格 (點)：` : short ? `請輸入回補價格 (原幣)：` : `請輸入賣出單價 (原幣)：`, currentPrice);
  if (sellPriceStr === null) return;

  const sellPrice = parseFloat(sellPriceStr);
  if (isNaN(sellPrice) || sellPrice <= 0) {
    alert("請輸入有效的賣出單價！");
    return;
  }

  // 先進先出，逐批扣除
  let remain = sellQty;
  let costSum = 0;
  let pnlOrig = 0;
  const newLots = [];

  for (const lot of item.lots) {
    if (remain <= 1e-9) {
      newLots.push(lot);
      continue;
    }
    const take = Math.min(lot.qty, remain);
    pnlOrig += dirOf(item) * (sellPrice - lot.cost) * take * multOf(item);
    costSum += lot.cost * take;
    remain -= take;
    if (lot.qty - take > 1e-9) newLots.push({ ...lot, qty: lot.qty - take });
  }

  const rate = item.market === "US" ? usdTwdRate : 1;
  const pnlTwd = pnlOrig * rate;

  realizedList.unshift({
    id: Date.now(),
    date: new Date().toLocaleDateString("zh-TW"),
    symbol: item.symbol,
    name: item.name,
    market: item.market,
    side: item.side || "",
    cost: costSum / sellQty, // 被賣出部分的加權平均成本
    sellPrice: sellPrice,
    qty: sellQty,
    pnlOrig: pnlOrig,
    pnlTwd: pnlTwd
  });

  item.lots = newLots;
  if (item.lots.length === 0) {
    holdings = holdings.filter(h => h.symbol !== symbol);
  }

  saveAndSync();
}
window.sellStock = sellStock;

// 刪除已實現紀錄
function deleteRealized(id) {
  if (confirm("確定刪除這筆賣出紀錄？")) {
    realizedList = realizedList.filter(r => r.id !== id);
    saveAndSync();
  }
}
window.deleteRealized = deleteRealized;

// ---------- 雲端資料 ----------
async function loadDataFromRemote(silent=false) {
  const generation=accountGeneration, revision=dataRevision;
  if(loadingRemote===generation || pendingSync || syncInFlight) return;
  loadingRemote=generation;
  try {
    const res = await fetch(`${WORKER_URL}?action=get_holdings&account=${encodeURIComponent(currentAccount)}&_=${Date.now()}`, { cache: "no-store" });

    if (!res.ok) {
      throw new Error(`Cloudflare Worker HTTP ${res.status}`);
    }

    const data = await res.json();
    if(generation!==accountGeneration || revision!==dataRevision || pendingSync || syncInFlight) return;
    const rawHoldings = Array.isArray(data.holdings) ? data.holdings : [];
    const needMigrate = rawHoldings.some(h => !Array.isArray(h.lots));

    const oldSymbols=holdings.map(h=>h.symbol).join("|");
    accountLoaded=true;
    document.querySelector("#addForm button[type=submit]").disabled=false;
    holdings = normalizeHoldings(rawHoldings);
    realizedList = Array.isArray(data.realized) ? data.realized : [];
    if(oldSymbols!==holdings.map(h=>h.symbol).join("|"))for(const st of Object.values(pollStates))st.next=0;


    renderAll();

    // 舊格式資料：自動轉成新格式並存回雲端，讓每批紀錄的 id 固定
    if (needMigrate && holdings.length > 0) saveAndSync(true);
  } catch (e) {
    console.error("❌ 讀取雲端失敗:", e);
    if(!silent && generation===accountGeneration) alert(`無法讀取雲端資料，請檢查網路連線與 Cloudflare Worker。\n錯誤: ${e.message}`);
    renderAll();
  } finally {if(loadingRemote===generation) loadingRemote=false;}
}

// 重新整理全部資料 (同步優先 → 讀雲端 → 抓報價)
async function refreshCloud(){
  if(document.hidden || syncInFlight) return;
  if(pendingSync) await saveAndSync(true);
  else await loadDataFromRemote(true);
}
let nextCloud=0;
function startCountdown(){
  if(timerInterval) clearInterval(timerInterval);
  nextCloud=Date.now()+60000;
  timerInterval=setInterval(()=>{
    if(document.hidden) return;
    const now=Date.now();
    for(const market of Object.keys(pollStates)) if(now>=pollStates[market].next) pollMarket(market);
    pollTwBackup();
    if(now>=nextCloud){nextCloud=now+60000;refreshCloud();}
    if(chartView && now>=chartView.nextHistory && !chartView.loading) loadChartHistory();
    const el=document.getElementById("countdownText");
    const active=Object.keys(pollStates).filter(k=>marketSymbols(k).length);
    if(el) el.textContent=active.some(k=>pollStates[k].busy)?"行情查詢中":active.length?
      `下次查詢 ${Math.max(0,Math.ceil((Math.min(...active.map(k=>pollStates[k].next))-now)/1000))} 秒`:"尚無持股";
  },500);
}
async function refreshAll(){
  await Promise.all([fetchData(),refreshCloud()]);
}
async function manualRefresh(){
  const btn=document.querySelector(".btn-refresh"); if(btn) btn.disabled=true;
  try {await refreshAll();if(chartView) await loadChartHistory();} finally {if(btn) btn.disabled=false;}
}
window.manualRefresh=manualRefresh;

// 同步資料至 Cloudflare Worker
async function saveAndSync(silent = false) {
  if(!accountLoaded){alert("雲端資料尚未成功載入，為避免覆蓋舊資料，請重新整理網站。");return;}
  dataRevision++;
  renderAll();
  if(syncInFlight){pendingSync=true;return;}
  const revision=dataRevision;syncInFlight++;

  const payload = {
    holdings: holdings,
    realized: realizedList
  };

  try {
    const res = await fetch(`${WORKER_URL}?action=sync_holdings&account=${encodeURIComponent(currentAccount)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errorText = await res.text();
      throw new Error(`HTTP ${res.status}: ${errorText}`);
    }

    const result = await res.json();
    pendingSync = revision!==dataRevision;
    console.log("☁️ 雲端同步成功");
  } catch (e) {
    pendingSync = true;
    console.error("❌ 同步到 Cloudflare 失敗:", e);
    if (!silent) {
      alert(`⚠️ 雲端同步失敗！系統會在下次更新時自動重試。\n錯誤: ${e.message}`);
    }
    return;
  } finally {syncInFlight--;}

  if(pendingSync) return saveAndSync(true);
  await fetchData();
}

function deleteStock(symbol) {
  if (confirm(`確定刪除未實現持股 ${symbol}？（所有批次都會一起刪除）`)) {
    holdings = holdings.filter(h => h.symbol !== symbol);
    saveAndSync();
  }
}
window.deleteStock = deleteStock;

// ---------- 抓取即時價格 ----------
const quoteChecks=Object.create(null);
const TW_BACKUP_AFTER=45000, TW_BACKUP_INTERVAL=60000;
const twBackupState={busy:false,next:new Map(),generation:-1};
function twBackupNeeded(h,now=Date.now()){
  const m=liveMeta[h.symbol];
  return !m?.quoteTime || now-m.quoteTime>=TW_BACKUP_AFTER || !!m.referenceOnly;
}
async function pollTwBackup(force=false){
  if(document.hidden||twBackupState.busy||(!force&&!tradingWindow("TW")))return;
  const generation=accountGeneration,now=Date.now();
  if(twBackupState.generation!==generation){twBackupState.generation=generation;twBackupState.next.clear();}
  const due=[...new Set(holdings.filter(h=>["TW","TWO"].includes(h.market)&&twBackupNeeded(h,now)).map(qsymOf))]
    .filter(sym=>now>=(twBackupState.next.get(sym)||0));
  if(!due.length)return;
  // 一批最多六檔，每檔一分鐘最多查一次，避免 Yahoo 限流。與 MIS 輪詢互不等待。
  const batch=due.slice(0,6);
  for(const symbol of batch)twBackupState.next.set(symbol,now+TW_BACKUP_INTERVAL);
  twBackupState.busy=true;
  try{
    const params=new URLSearchParams({action:"quote_backup",symbols:batch.join(","),_:String(now)});
    const res=await fetch(WORKER_URL+"?"+params,{cache:"no-store",signal:AbortSignal.timeout(8000)});
    if(!res.ok||generation!==accountGeneration)return;
    const data=await res.json();
    if(generation!==accountGeneration)return;
    let updated=false;
    for(const q of data.quoteResponse?.result||[]){
      if(q.source!=="yahoo-delayed"||!q.quoteTime)continue;
      for(const h of holdings.filter(h=>["TW","TWO"].includes(h.market)&&qsymOf(h)===q.symbol)){
        quoteChecks[h.symbol]=Date.now();
        if(applyQuote(h.symbol,q.regularMarketPrice,q.regularMarketPreviousClose,q))updated=true;
      }
    }
    if(updated){renderAll();updateChartFromSamples();}
  }catch(e){console.warn("台股備援查詢暫不可用",e.message);}
  finally{twBackupState.busy=false;}
}
const pollStates=Object.fromEntries(["TW","US","FUT","FX"].map(k=>[k,{busy:false,next:0,slowAt:Date.now()+3000,failures:0,missing:false}]));
function marketSymbols(k){
  if(k==="FX") return ["USDTWD=X"]; // 不論持有何種資產，均獨立取得匯率
  return [...new Set(holdings.filter(h=>k==="TW"?["TW","TWO"].includes(h.market):h.market===k).map(h=>k==="FUT"?h.fkey:qsymOf(h)).filter(Boolean))];
}
function wallClock(zone,date=new Date()){
  const parts=Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:zone,weekday:"short",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(date).map(x=>[x.type,x.value]));
  return {day:parts.weekday,min:Number(parts.hour)*60+Number(parts.minute),date:`${parts.year}-${parts.month}-${parts.day}`};
}
function tradingWindow(k,date=new Date()){
  if(k==="FX")return false;
  const {day,min}=wallClock(k==="US"?"America/New_York":"Asia/Taipei",date);
  const weekday=!["Sat","Sun"].includes(day);
  if(k==="US")return weekday&&min>=570&&min<960;
  if(k==="TW")return weekday&&min>=540&&min<=810;
  return (weekday&&((min>=525&&min<=825)||min>=900)) || (day!=="Sun"&&day!=="Mon"&&min<300);
}
function quoteLabel(symbol){
  const m=liveMeta[symbol];
  if(!m) return "尚無成交價";
  const time=m.quoteTime?new Date(m.quoteTime).toLocaleString("zh-TW",{timeZone:"Asia/Taipei",hour12:false}):"時間未提供";
  const source=({mis:"證交所",taifex:"期交所","mis-cache":"證交所暫存","mis-prev":"昨收","local-cache":"本機暫存","yahoo":"Yahoo","yahoo-delayed":"Yahoo 延遲",stooq:"Stooq",finmind:"FinMind 日資料"})[m.source]||m.source||"來源不明";
  const status=m.referenceOnly?"參考價":m.delayed?"延遲／未驗證":m.stale||Date.now()-m.quoteTime>60000?"最近成交／非即時":"最新查得報價（非串流）";
  const checked=quoteChecks[symbol];
  const checkTime=checked?new Date(checked).toLocaleTimeString("zh-TW",{timeZone:"Asia/Taipei",hour12:false}):null;
  return `${source} · ${status} · 資料時間 ${time}`+(checkTime?" · 最近查詢 "+checkTime:"");
}
function compactQuoteStatus(symbol){
  const m=liveMeta[symbol];
  if(!m)return "";
  if(m.referenceOnly)return "參考價";
  if(m.delayed)return "延遲";
  if(m.stale||!m.quoteTime||Date.now()-m.quoteTime>60000)return "非即時";
  return "";
}
function applyQuote(symbol, price, prev, info){
  if(!(Number.isFinite(price)&&price>0))return false;
  const m=liveMeta[symbol], qt=Number(info.quoteTime)||null;
  if(m?.quoteTime && (!qt || qt<m.quoteTime || (qt===m.quoteTime && !m.delayed && info.delayed))) return false;
  if(m && liveQuotes[symbol]>0 && !qt && !m.quoteTime && info.referenceOnly && !m.referenceOnly) return false;
  const stale=!!info.stale||!!info.delayed||!qt||Date.now()-qt>60000;
  liveQuotes[symbol]=price; liveStale[symbol]=stale;
  liveMeta[symbol]={...info,quoteTime:qt,stale,fetchedAt:Date.now()};
  if(prev>0) livePrev[symbol]=prev;
  else if(!m || m.quoteTime!==qt) delete livePrev[symbol];
  if(qt && !info.referenceOnly && ["mis","taifex","yahoo","yahoo-delayed"].includes(info.source)){
    if(!info.delayed)saveQuote(symbol,price,prev,qt); recordSample(symbol,price,qt,info.cumulativeVolume);
  }
  return true;
}
async function pollMarket(k,force=false){
  const state=pollStates[k];
  if(document.hidden || state.busy) return state.busy||undefined;
  const symbols=marketSymbols(k), generation=accountGeneration;
  if(!symbols.length){state.next=Date.now()+60000;return;}
  const interval=k==="FX"?60000:tradingWindow(k)?(k==="US"?10000:3000):60000;
  const slow=k==="FX" || (k!=="TW" && Date.now()>=state.slowAt && (state.missing || symbols.some(sym=>k==="FUT"?holdings.some(h=>h.fkey===sym&&!liveMeta[h.symbol]?.quoteTime):holdings.some(h=>qsymOf(h)===sym&&!liveMeta[h.symbol]?.quoteTime))));
  if(slow)state.slowAt=Date.now()+60000;
  state.next=Date.now()+interval;
  const size=k==="TW"?(slow?6:12):k==="FUT"?4:5;
  const batches=[];for(let i=0;i<symbols.length;i+=size)batches.push(symbols.slice(i,i+size));
  state.busy=(async()=>{
    let successes=0;const returned=new Set();
    await Promise.all(batches.map(async batch=>{
      try{
        const params=new URLSearchParams({[k==="FUT"?"futures":"symbols"]:batch.join(","),noFX:"1",fast:slow?"0":"1",_:String(Date.now())});
        const res=await fetch(WORKER_URL+"?"+params,{cache:"no-store",signal:AbortSignal.timeout(slow?22000:7000)});
        if(!res.ok)throw Error("HTTP "+res.status);
        const data=await res.json();
        if(generation!==accountGeneration)return;
        const quotes=k==="FUT"?data.futuresResult:data.quoteResponse?.result;
        if(!Array.isArray(quotes)||!quotes.length)throw Error("無行情");
        for(const q of quotes){
          if(q.symbol==="USDTWD=X"){if(applyFxQuote(q)){successes++;returned.add(q.symbol);}continue;}
          const target=k==="FUT"?q.key:q.symbol;
          if(k==="TW" && ["mis","mis-prev","mis-cache"].includes(q.source)) recordRegularLots(target,q.regularLots,q.regularVolumeTime);
          for(const h of holdings.filter(h=>k==="FUT"?isFut(h)&&h.fkey===target:!isFut(h)&&qsymOf(h)===target)){
            quoteChecks[h.symbol]=Date.now();
            const price=k==="FUT"?q.price:q.regularMarketPrice, prev=k==="FUT"?q.prev:q.regularMarketPreviousClose;
            if(price>0){successes++;if(q.quoteTime && (k!=="TW" || Date.now()-q.quoteTime<TW_BACKUP_AFTER)) returned.add(target);applyQuote(h.symbol,price,prev,{...q,referenceOnly:q.referenceOnly||q.source==="mis-prev"||q.source==="finmind"});}
          }
        }
        renderAll(); updateChartFromSamples();
      } catch(e){console.warn(k,"行情查詢失敗",e.message);}
    }));
    if(generation!==accountGeneration){state.next=0;return;}
    state.missing=symbols.some(sym=>!returned.has(sym));
    if(successes){state.failures=0;lastFetchAt=Date.now();}
    else state.failures=Math.min(4,state.failures+1);
    if(k!=="TW" && state.missing && !slow && Date.now()>=state.slowAt-3000) state.next=Math.min(state.next,Math.max(Date.now()+1000,state.slowAt));
    else state.next=Math.max(state.next,Date.now()+(state.failures?Math.min(k==="TW"&&tradingWindow(k)?15000:60000,interval*2**state.failures):500));
    renderAll();
  })().finally(()=>{state.busy=false;});
  return state.busy;
}
async function fetchData(){
  if(document.hidden)return;
  await Promise.all(Object.keys(pollStates).map(k=>pollMarket(k,true)));
  pollTwBackup(true);
}

// ---------- 畫面渲染 ----------
function renderAll() {
  const rateEl = document.getElementById("usdTwdRate");
  if(rateEl){
    const cached=fxMeta && (!fxReceived || Date.now()-fxMeta.fetchedAt>180000);
    rateEl.textContent=usdTwdRate.toFixed(3)+(cached?" (暫存)":!fxMeta?" (估)":fxMeta.source==="fx-daily"?" (日)":"");
    const source=fxMeta?.source==="fx-daily"?"每日參考匯率":fxMeta?.source==="yahoo"?"Yahoo 匯率（可能延遲）":fxMeta?.source||"";
    rateEl.title=fxMeta?source+" · "+(fxMeta.quoteTime?"資料時間 "+new Date(fxMeta.quoteTime).toLocaleString("zh-TW"):"查詢時間 "+new Date(fxMeta.fetchedAt).toLocaleString("zh-TW")):"尚未取得匯率，暫以預設值估算";
  }

  let totalValueTwd = 0;
  let totalCostTwd = 0;
  let totalFutPnl = 0;
  let totalStockPnl = 0;
  let tickerHtml = "";

  // 1. 未實現持股
  const grid = document.getElementById("holdingsGrid");
  if (grid) {
    const oldCards=new Map([...grid.querySelectorAll(".stock-card")].map(el=>[el.dataset.symbol,el]));
    grid.querySelectorAll(".empty-holdings").forEach(el=>el.remove());

    if (holdings.length === 0) {
      grid.innerHTML = '<div class="empty-holdings" style="color: var(--muted); grid-column: span 3;">尚無未實現持股。</div>';
    }

    holdings.forEach(item => {
      const qty = posQty(item);
      const avg = avgCost(item);
      const hasQuote = liveQuotes[item.symbol] !== undefined;
      const price = hasQuote ? liveQuotes[item.symbol] : avg;
      const rate = item.market === "US" ? usdTwdRate : 1;
      const fut = isFut(item);
      const mult = multOf(item);
      const dir = dirOf(item);
      const short = !fut && dir < 0;

      // 期貨：valTwd 是名目價值；損益依多空方向計算
      const valTwd = price * qty * rate * mult;
      const costTwd = posCostTotal(item) * rate * mult;
      const pnlTwd = dir * (valTwd - costTwd);
      const pnlRate = avg > 0 ? dir * ((price - avg) / avg) * 100 : 0;
      const pnlExtra = fut
        ? `${pnlTwd >= 0 ? "+" : ""}${(dir * (price - avg)).toFixed(1)} 點`
        : `${pnlTwd >= 0 ? "+" : ""}${pnlRate.toFixed(2)}%`;

      if (fut || short) {
        totalFutPnl += pnlTwd; // 期貨與個股空單：只計損益，併入「其餘未實現損益」
      } else {
        totalValueTwd += valTwd;
        totalStockPnl += pnlTwd;
        totalCostTwd += costTwd;
      }

      const isProfit = pnlTwd >= 0;
      const colorClass = isProfit ? "val-up" : "val-down";
      const sign = isProfit ? "+" : "";

      // 今日漲跌幅
      const prev = livePrev[item.symbol];
      let chgHtml = '<span class="chg chg-na">今日 --</span>';
      let chgText = "";
      if (hasQuote && prev > 0) {
        const chg = ((price - prev) / prev) * 100; // 今日漲跌看商品本身，不受多空影響
        const chgClass = chg >= 0 ? "val-up" : "val-down";
        chgText = ` ${fmtPct(chg)}`;
        chgHtml = `<span class="chg ${chgClass}">今日 ${fmtPct(chg)}</span>`;
      }

      // 分批成本
      const expanded = expandedSet.has(item.symbol);
      const lotsRows = item.lots.map(l => {
        const lotPnl = dir * (price - l.cost) * l.qty * rate * mult;
        const lotUp = lotPnl >= 0;
        return `
          <div class="lot-row">
            <span class="lot-date">${esc(l.date || "—")}</span>
            <span>${short ? "放空" : "成本"} $${l.cost.toFixed(2)}</span>
            <span>${fmtQty(item, l.qty)}</span>
            <span class="${lotUp ? "val-up" : "val-down"}">${lotUp ? "+" : ""}$${Math.round(lotPnl).toLocaleString()}</span>
            <button class="btn-lot-del" onclick="deleteLot(${esc(JSON.stringify(item.symbol))},${esc(JSON.stringify(l.id))})">✕</button>
          </div>`;
      }).join("");

      const card = document.createElement("div");
      card.className = "stock-card";
      card.dataset.symbol=item.symbol;
      card.innerHTML = `
        <div>
          <div class="stock-header">
            <span class="stock-symbol">${esc(item.name || item.symbol)}${fut ? "" : ` (${esc(qsymOf(item))})`}</span>
            <span class="badge">${esc(marketLabel(item))}</span>
          </div>
          <div class="stock-info">
            <div class="span2" title="${esc(quoteLabel(item.symbol))}">現價: ${hasQuote?"$"+price.toFixed(2):"--（暫以成本估算損益）"} ${chgHtml}${hasQuote&&compactQuoteStatus(item.symbol)?' <span class="chg chg-na">'+esc(compactQuoteStatus(item.symbol))+'</span>':""}</div>
            <div>${fut ? "均價" : short ? "均放空價" : "均成本"}: $${avg.toFixed(2)}</div>
            <div>${fut ? (item.side === "S" ? "空單" : "多單") : short ? "空單" : "持有"}: ${fmtQty(item, qty)}</div>
            <div class="span2">${fut ? "名目價值" : short ? "空單市值" : "市值"}(NT): $${Math.round(valTwd).toLocaleString()}${fut ? ` <span class="chg chg-na">每點 ${mult}</span>` : ""}</div>
            <div class="pnl-box ${colorClass}">
              <span>未實現損益:</span>
              <span>${sign}$${Math.round(pnlTwd).toLocaleString()} (${pnlExtra})</span>
            </div>
          </div>
          <div class="lots-toggle" onclick="toggleLots(${esc(JSON.stringify(item.symbol))})">
            ${expanded ? "▼" : "▶"} 分批成本 (${item.lots.length} 筆)
          </div>
          ${expanded ? `<div class="lots-list">${lotsRows}</div>` : ""}
        </div>
        <div class="card-actions">
          <button class="btn-chart" data-chart="${esc(item.symbol)}">走勢圖</button>
          <button class="btn-sell" onclick="sellStock(${esc(JSON.stringify(item.symbol))})">${fut ? "💰 平倉" : short ? "🔄 回補" : "💰 賣出"}</button>
          <button class="btn-del" onclick="deleteStock(${esc(JSON.stringify(item.symbol))})">刪除</button>
        </div>
      `;
      const existing=oldCards.get(item.symbol);
      if(existing && existing.innerHTML!==card.innerHTML) {
        for(const selector of [".stock-header",".stock-info",".lots-toggle",".lots-list",".card-actions"]){
          const before=existing.querySelector(selector), after=card.querySelector(selector);
          if(before && after && before.outerHTML!==after.outerHTML) before.replaceWith(after.cloneNode(true));
          else if(before&&!after)before.remove();
          else if(!before&&after) existing.firstElementChild.appendChild(after.cloneNode(true));
        }
      }
      if(!existing)grid.appendChild(card);
      oldCards.delete(item.symbol);

      tickerHtml += `<span class="ticker-item ${colorClass}">${esc(fut ? item.name : qsymOf(item))}${short ? "(空)" : ""} $${price.toFixed(2)}${chgText} (${sign}$${Math.round(pnlTwd).toLocaleString()})</span>`;
    });
    for(const old of oldCards.values()) old.remove();
    if(!grid.dataset.chartBound){grid.dataset.chartBound="1";grid.addEventListener("click",e=>{const btn=e.target.closest("[data-chart]");if(btn)openChart(btn.dataset.chart);});}
  }

  // 2. 總統計
  const totalPnl = totalStockPnl; // 只含股票多單
  const totalPnlRate = totalCostTwd > 0 ? (totalPnl / totalCostTwd) * 100 : 0;
  const pnlSign = totalPnl >= 0 ? "+" : "";

  document.getElementById("totalMarketValue").textContent = `$${Math.round(totalValueTwd).toLocaleString()}`;

  const pnlEl = document.getElementById("totalPnl");
  if (pnlEl) {
    pnlEl.textContent = `${pnlSign}$${Math.round(totalPnl).toLocaleString()}`;
    pnlEl.className = `stat-value ${totalPnl >= 0 ? "val-up" : "val-down"}`;
  }

  const pnlRateEl = document.getElementById("totalPnlRate");
  if (pnlRateEl) {
    pnlRateEl.textContent = `${pnlSign}${totalPnlRate.toFixed(2)}%`;
    pnlRateEl.className = `stat-sub ${totalPnl >= 0 ? "val-up" : "val-down"}`;
  }

  const futPnlEl = document.getElementById("futuresPnl");
  if (futPnlEl) {
    const fs = totalFutPnl >= 0 ? "+" : "";
    futPnlEl.textContent = `${fs}$${Math.round(totalFutPnl).toLocaleString()}`;
    futPnlEl.className = `stat-value ${totalFutPnl >= 0 ? "val-up" : "val-down"}`;
  }

  // 3. 已實現紀錄
  let sumRealizedTwd = 0;
  const realizedTbody = document.getElementById("realizedTableBody");
  const realizedKey=JSON.stringify(realizedList);
  if(realizedTbody && realizedTbody.dataset.key===realizedKey)sumRealizedTwd=realizedList.reduce((a,r)=>a+r.pnlTwd,0);
  else if (realizedTbody) {
    realizedTbody.dataset.key=realizedKey;
    realizedTbody.innerHTML = "";

    if (realizedList.length === 0) {
      realizedTbody.innerHTML = '<tr><td colspan="9" style="text-align: center; color: var(--muted); padding: 20px;">尚無已實現賣出紀錄</td></tr>';
    } else {
      realizedList.forEach(r => {
        sumRealizedTwd += r.pnlTwd;
        const isProfit = r.pnlTwd >= 0;
        const colorClass = isProfit ? "val-up" : "val-down";
        const sign = isProfit ? "+" : "";

        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>${esc(r.date)}</td>
          <td><strong>${esc(r.name || r.symbol)}</strong>${r.market === "FUT" ? "" : ` (${esc(String(r.symbol).split("#")[0])})`}</td>
          <td><span class="badge">${esc(marketLabel(r))}</span></td>
          <td>$${r.cost.toFixed(2)}</td>
          <td>$${r.sellPrice.toFixed(2)}</td>
          <td>${r.qty}${r.market === "FUT" ? " 口" : ""}</td>
          <td class="${colorClass}">${sign}$${r.pnlOrig.toFixed(2)}</td>
          <td class="${colorClass}"><strong>${sign}$${Math.round(r.pnlTwd).toLocaleString()}</strong></td>
          <td><button style="background:none; border:none; color:var(--red); cursor:pointer; font-size:12px;" onclick="deleteRealized(${Number(r.id)})">刪除</button></td>
        `;
        realizedTbody.appendChild(tr);
      });
    }
  }

  const realizedPnlEl = document.getElementById("totalRealizedPnl");
  if (realizedPnlEl) {
    const realSign = sumRealizedTwd >= 0 ? "+" : "";
    realizedPnlEl.textContent = `${realSign}$${Math.round(sumRealizedTwd).toLocaleString()}`;
    realizedPnlEl.className = `stat-value ${sumRealizedTwd >= 0 ? "val-up" : "val-down"}`;
  }

  // 跑馬燈
  const tickerTrackEl = document.getElementById("tickerTrack");
  if (tickerTrackEl) {
    const html=tickerHtml ? tickerHtml+tickerHtml : '<span class="ticker-item">尚無持股資料</span>';
    if(tickerTrackEl.dataset.content!==html){tickerTrackEl.innerHTML=html;tickerTrackEl.dataset.content=html;}
  }
}

// ---------- 走勢圖：歷史 K 棒 + 本機實際成交快照，不補造缺失資料 ----------
// Lightweight Charts™ Copyright (c) 2025 TradingView, Inc. https://www.tradingview.com/
let chartView=null, chartLibraryPromise=null;
const SAMPLE_KEY="quoteSamplesV3";
let sampleStore;
try{sampleStore=JSON.parse(localStorage.getItem(SAMPLE_KEY)||"{}")||{};}catch{sampleStore={};}
let sampleSaveAt=0;
function sampleKey(h){return isFut(h)?"FUT:"+h.fkey:qsymOf(h);}
function recordSample(symbol,price,ms,cumulativeVolume){
  const h=holdings.find(h=>h.symbol===symbol);
  if(!h || ms>Date.now()+10000 || ms<Date.now()-36*3600000)return;
  const key=sampleKey(h), time=Math.floor(ms/1000);
  const rows=Array.isArray(sampleStore[key])?sampleStore[key]:[];
  if(rows.length && rows.at(-1).time>=time)return;
  const previous=rows.at(-1);
  const total=isFut(h)&&Number.isFinite(cumulativeVolume)&&cumulativeVolume>=0?cumulativeVolume:null;
  const volume=total!==null && previous && Number.isFinite(previous.total) &&
    time-previous.time<=15 && sessionKey(h,time)===sessionKey(h,previous.time) && total>=previous.total ? total-previous.total : null;
  rows.push({time,price,total,volume});
  sampleStore[key]=rows.filter(r=>r.time>Date.now()/1000-36*3600).slice(-2400);
  for(const k of Object.keys(sampleStore))if(!Array.isArray(sampleStore[k])||!sampleStore[k].length||sampleStore[k].at(-1).time<Date.now()/1000-36*3600)delete sampleStore[k];
  if(Date.now()-sampleSaveAt>15000){
    try{
      const keys=Object.keys(sampleStore).sort((a,b)=>sampleStore[b].at(-1).time-sampleStore[a].at(-1).time);
      for(const k of keys.slice(30))delete sampleStore[k];
      localStorage.setItem(SAMPLE_KEY,JSON.stringify(sampleStore));sampleSaveAt=Date.now();
    }catch{}
  }
}
window.addEventListener("pagehide",()=>{try{localStorage.setItem(SAMPLE_KEY,JSON.stringify(sampleStore));}catch{}});
function sessionKey(h,time){
  const zone=h.market==="US"?"America/New_York":"Asia/Taipei";
  const date=new Date(time*1000), w=wallClock(zone,date);
  if(!isFut(h))return w.date;
  if(w.min<300)return wallClock(zone,new Date(date.getTime()-86400000)).date+":夜盤";
  return w.date+(w.min>=900?":夜盤":":日盤");
}
function chartTime(time,zone,daily=false){
  if(typeof time!=="number")return typeof time==="string"?time:`${time.year}-${time.month}-${time.day}`;
  return new Intl.DateTimeFormat("zh-TW",{timeZone:zone, ...(daily?{month:"2-digit",day:"2-digit"}:{hour:"2-digit",minute:"2-digit",hourCycle:"h23"})}).format(new Date(time*1000));
}
function chartLibrary(){
  if(window.LightweightCharts?.createChart)return Promise.resolve(window.LightweightCharts);
  if(!chartLibraryPromise)chartLibraryPromise=new Promise((resolve,reject)=>{
    const script=document.createElement("script");
    script.src="https://cdn.jsdelivr.net/npm/lightweight-charts@5.0.8/dist/lightweight-charts.standalone.production.js";
    script.onload=()=>window.LightweightCharts?.createChart?resolve(window.LightweightCharts):reject(Error("圖表套件版本不符"));
    script.onerror=()=>reject(Error("無法載入圖表套件，請檢查網路或 CDN"));
    document.head.appendChild(script);
  }).catch(e=>{chartLibraryPromise=null;throw e;});
  return chartLibraryPromise;
}
async function openChart(symbol){
  const h=holdings.find(x=>x.symbol===symbol);if(!h)return;
  disposeChart();
  const dialog=document.getElementById("quoteDialog");
  document.getElementById("chartTitle").textContent=h.name+" · "+(isFut(h)?h.fkey:qsymOf(h));
  const select=document.getElementById("chartInterval");
  select.value="line";select.querySelector('option[value="1d"]').disabled=isFut(h);
  chartView={symbol,interval:"line",history:null,nextHistory:Infinity,loading:false,zone:h.market==="US"?"America/New_York":"Asia/Taipei",serial:0,fit:true};
  document.getElementById("chartReadout").textContent="載入中…";
  document.getElementById("chartStatus").textContent="正在載入圖表";
  if(!dialog.open)dialog.showModal();
  const view=chartView;
  try{await chartLibrary();if(chartView!==view)return;resetChart();await loadChartHistory();}
  catch(e){if(chartView===view)document.getElementById("chartStatus").textContent=e.message;}
}
function disposeChart(){
  const v=chartView;if(!v)return;
  chartView=null;v.abort?.abort();v.observer?.disconnect();v.chart?.remove();
  document.getElementById("chartCanvas").replaceChildren();
}
// 台股只採用 MIS 整股市場累計量差額，從不混入 Yahoo 或零股成交量。
const REGULAR_LOTS_KEY="regularLotsV33";
let regularLotsStore={};
try{regularLotsStore=JSON.parse(localStorage.getItem(REGULAR_LOTS_KEY)||"{}")||{};}catch{}
let regularSaveAt=0;
function persistRegularLots(){try{localStorage.setItem(REGULAR_LOTS_KEY,JSON.stringify(regularLotsStore));regularSaveAt=Date.now();}catch{}}
window.addEventListener("pagehide",persistRegularLots);
function recordRegularLots(symbol,total,ms){
  if(!symbol||!Number.isSafeInteger(total)||total<0||!Number.isFinite(ms)||ms>Date.now()+10000||ms<Date.now()-36*3600000)return;
  const w=wallClock("Asia/Taipei",new Date(ms));
  if(w.min<540||w.min>810)return;
  let r=regularLotsStore[symbol];
  if(!r||r.day!==w.date){
    // 首筆是基準，不把開網頁之前的累計成交量算成一分鐘成交量。
    if(r&&r.day>w.date)return;
    r=regularLotsStore[symbol]={day:w.date,total,ms,buckets:{}};
  }else{
    if(ms<r.ms||total<r.total||(ms===r.ms&&total===r.total))return;
    const delta=total-r.total;
    if(ms-r.ms<=15000){
      // 跨分鐘的少量無法拆分，歸入後一次快照所在分鐘；僅為輪詢區間量。
      const bucket=Math.floor(ms/60000)*60;
      r.buckets[bucket]=(r.buckets[bucket]||0)+delta;
    }
    r.total=total;r.ms=ms;
  }
  for(const k of Object.keys(regularLotsStore))if(Date.now()-regularLotsStore[k].ms>36*3600000)delete regularLotsStore[k];
  const keys=Object.keys(regularLotsStore).sort((a,b)=>regularLotsStore[b].ms-regularLotsStore[a].ms);
  for(const k of keys.slice(30))delete regularLotsStore[k];
  if(Date.now()-regularSaveAt>10000)persistRegularLots();
}
function isTwStock(h){return h.market==="TW"||h.market==="TWO";}
function regularChartVolume(h,v,bars,session){
  if(v.interval==="1d")return []; // 日成交資訊未能分離一般交易，不把混合日成交量冒稱整股。
  const r=regularLotsStore[qsymOf(h)];
  if(!r||r.day!==session)return [];
  const step=v.interval==="5m"?300:60, grouped=new Map();
  for(const [t,qty] of Object.entries(r.buckets)){
    if(!Number.isSafeInteger(qty)||qty<0)continue;
    const bucket=Math.floor(Number(t)/step)*step;
    grouped.set(bucket,(grouped.get(bucket)||0)+qty);
  }
  const prices=new Map();
  for(const b of bars)prices.set(Math.floor(b.time/step)*step,b);
  return [...grouped].sort((a,b)=>a[0]-b[0]).map(([time,value])=>{
    const b=prices.get(time);
    return {time,value,color:b?(b.close>=b.open?"#a74b57":"#16866f"):"#64748b"};
  });
}
// 美股和期貨仍保留原單位。

function chartVolumeUnit(h){
  return isFut(h)?"口":h.market==="US"?"股":"張";
}
function chartVolumeValue(h,raw){
  if(!Number.isFinite(raw)||raw<0)return null;
  return chartVolumeUnit(h)==="張"?raw/1000:raw;
}
function formatChartVolume(value,unit){
  return Number.isFinite(value)?new Intl.NumberFormat("zh-TW",{maximumFractionDigits:unit==="張"?3:0}).format(value)+" "+unit:"--";
}
function chartVolumeData(h,bars){
  return bars.flatMap(b=>{
    const value=chartVolumeValue(h,b.volume);
    return value===null?[]:[{time:b.time,value,color:b.close>=b.open?"#a74b57":"#16866f"}];
  });
}
function resetChart(){
  const v=chartView;if(!v || !window.LightweightCharts)return;
  v.abort?.abort(); v.serial++;v.loading=false;v.history=null;v.historyError="";v.nextHistory=Infinity;v.fit=true;v.historyFitDone=false;v.lines=[];
  v.observer?.disconnect();v.chart?.remove();
  const canvas=document.getElementById("chartCanvas");
  const L=window.LightweightCharts, h=holdings.find(h=>h.symbol===v.symbol);
  if(!h)return;
  const fmt=t=>chartTime(t,v.zone,v.interval==="1d");
  v.chart=L.createChart(canvas,{width:canvas.clientWidth,height:canvas.clientHeight,
    layout:{background:{type:"solid",color:"#101827"},textColor:"#a9b8d0",attributionLogo:true},
    grid:{vertLines:{color:"#202c40"},horzLines:{color:"#202c40"}},
    localization:{locale:"zh-TW",timeFormatter:fmt},
    timeScale:{timeVisible:v.interval!=="1d",secondsVisible:false,tickMarkFormatter:fmt,borderColor:"#34415b",minBarSpacing:0.05,rightOffset:2},
    rightPriceScale:{borderColor:"#34415b",scaleMargins:{top:.1,bottom:.25}},
    leftPriceScale:{visible:true,borderColor:"#34415b",scaleMargins:{top:.79,bottom:0}},
    crosshair:{mode:L.CrosshairMode.Normal}});
  const prev=livePrev[v.symbol];
  v.baseline=v.interval==="line"&&prev>0;
  v.series=v.interval==="line"?(v.baseline?
    v.chart.addSeries(L.BaselineSeries,{baseValue:{type:"price",price:prev},topLineColor:"#ff6767",bottomLineColor:"#00d99a",topFillColor1:"rgba(255,77,77,.22)",topFillColor2:"rgba(255,77,77,.02)",bottomFillColor1:"rgba(0,230,118,.02)",bottomFillColor2:"rgba(0,230,118,.2)",lineWidth:2}):
    v.chart.addSeries(L.LineSeries,{color:"#00d2ff",lineWidth:2})):
    v.chart.addSeries(L.CandlestickSeries,{upColor:"#ff6767",downColor:"#00d99a",borderUpColor:"#ff6767",borderDownColor:"#00d99a",wickUpColor:"#ff6767",wickDownColor:"#00d99a"});
  v.volumeUnit=chartVolumeUnit(h);
  v.volume=v.chart.addSeries(L.HistogramSeries,{priceScaleId:"left",title:"成交量（"+v.volumeUnit+"）",priceFormat:{type:"custom",minMove:1,formatter:value=>formatChartVolume(value,v.volumeUnit)},lastValueVisible:false,priceLineVisible:false});
  v.volume.priceScale().applyOptions({scaleMargins:{top:.79,bottom:0}});
  v.avg=v.chart.addSeries(L.LineSeries,{color:"#f4c361",lineWidth:1,priceLineVisible:false,lastValueVisible:false});
  v.chart.subscribeCrosshairMove(param=>{
    if(chartView!==v)return;
    const b=param.seriesData?.get(v.series);
    const step=v.interval==="5m"?300:60;
    const vol=isTwStock(h)&&v.interval!=="1d"&&typeof param.time==="number"?v.regularVolumeMap?.get(Math.floor(param.time/step)*step):param.seriesData?.get(v.volume);
    if(!b){renderChartReadout(v);if(vol)document.getElementById("chartReadout").textContent+=" · 成交量 "+formatChartVolume(vol.value,v.volumeUnit);return;}
    document.getElementById("chartReadout").textContent=`${fmt(param.time)} · ${b.value!=null?"價格 "+b.value.toFixed(2):"開 "+b.open.toFixed(2)+" 高 "+b.high.toFixed(2)+" 低 "+b.low.toFixed(2)+" 收 "+b.close.toFixed(2)}${vol?" · 成交量 "+formatChartVolume(vol.value,v.volumeUnit):" · 成交量 --"}`;
  });
  v.observer=new ResizeObserver(()=>v.chart?.resize(canvas.clientWidth,canvas.clientHeight));v.observer.observe(canvas);
  updateChartFromSamples();
}
async function loadChartHistory(){
  const v=chartView;if(!v||v.loading||!v.series||document.hidden)return;
  const h=holdings.find(h=>h.symbol===v.symbol);if(!h){document.getElementById("quoteDialog").close();return;}
  if(isFut(h)){v.nextHistory=Infinity;updateChartFromSamples();return;}
  const serial=++v.serial;
  v.loading=true;v.nextHistory=Date.now()+(v.interval==="1d"?300000:60000);
  const controller=new AbortController();v.abort=controller;
  const timeout=setTimeout(()=>controller.abort(),16000);
  try{
    const interval=v.interval==="line"?"1m":v.interval;
    const params=new URLSearchParams({action:"history",symbol:qsymOf(h),interval});
    const res=await fetch(WORKER_URL+"?"+params,{signal:controller.signal,cache:"no-store"});
    if(!res.ok)throw Error("歷史資料無法取得");
    const data=await res.json();
    if(!Array.isArray(data.bars)||!data.bars.length)throw Error("沒有可用的歷史資料");
    if(chartView!==v||v.serial!==serial)return;
    v.history=data;v.historyError="";v.historyFailures=0;
    // 本機快照先載入時可能只顯示幾筆；首次歷史行情抵達後重新顯示完整資料。
    if(!v.historyFitDone){v.fit=true;v.historyFitDone=true;}
  }catch(e){if(chartView===v&&v.serial===serial){v.historyError="歷史行情暫不可用，稍後重試";v.historyFailures=Math.min((v.historyFailures||0)+1,4);v.nextHistory=Date.now()+60000*2**v.historyFailures;}}
  finally{
    clearTimeout(timeout);
    if(chartView===v&&v.serial===serial){v.loading=false;updateChartFromSamples();}
  }
}
function composeChartBars(h,v){
  const hist=(v.history?.bars||[]).filter(b=>Number.isFinite(b.time)&&[b.open,b.high,b.low,b.close].every(n=>Number.isFinite(n)&&n>0)).sort((a,b)=>a.time-b.time);
  const samples=(sampleStore[sampleKey(h)]||[]).filter(r=>Number.isFinite(r.time)&&r.price>0);
  const intraday=v.interval!=="1d";
  const latest=Math.max(hist.at(-1)?.time||0,intraday?samples.at(-1)?.time||0:0);
  const session=latest?sessionKey(h,latest):"";
  const bars=new Map();
  for(const b of hist)if(!intraday||sessionKey(h,b.time)===session)bars.set(b.time,{...b});
  const cutoff=bars.size?Math.max(...bars.keys()):0, step=v.interval==="5m"?300:60;
  if(intraday){
    for(const r of samples){
      if(sessionKey(h,r.time)!==session)continue;
      const time=v.interval==="line"?r.time:Math.floor(r.time/step)*step;
      // 完整歷史 K 棒不覆蓋；僅在歷史資料末端之後追加實際輪詢快照。
      if(time<=cutoff || (v.interval==="line" && cutoff && time<cutoff+60))continue;
      const b=bars.get(time);
      if(b){b.high=Math.max(b.high,r.price);b.low=Math.min(b.low,r.price);b.close=r.price;if(Number.isFinite(r.volume))b.volume=(b.volume??0)+r.volume;}
      else bars.set(time,{time,open:r.price,high:r.price,low:r.price,close:r.price,volume:Number.isFinite(r.volume)?r.volume:null,sampled:true});
    }
  }
  return {bars:[...bars.values()].sort((a,b)=>a.time-b.time),session};
}
function renderChartReadout(v){
  const h=holdings.find(h=>h.symbol===v.symbol);if(!h)return;
  const p=liveQuotes[h.symbol],prev=livePrev[h.symbol];
  const readout=document.getElementById("chartReadout");
  const status=compactQuoteStatus(h.symbol);
  readout.textContent=(p>0?`現價 ${p.toFixed(2)}${prev>0?" · "+fmtPct((p-prev)/prev*100):""}`:"現價尚無資料")+(p>0&&status?" · "+status:"");
  readout.title=quoteLabel(h.symbol);
}
function updateChartFromSamples(){
  const v=chartView;if(!v||!v.series)return;
  const h=holdings.find(h=>h.symbol===v.symbol);if(!h){document.getElementById("quoteDialog").close();return;}
  const {bars,session}=composeChartBars(h,v);
  const prev=livePrev[h.symbol]||(v.interval!=="1d"?v.history?.prev:null);
  const cost=avgCost(h), L=window.LightweightCharts;
  if(v.baseline&&prev>0)v.series.applyOptions({baseValue:{type:"price",price:prev}});
  else if(v.interval==="line"&&prev>0)v.series.applyOptions({color:(bars.at(-1)?.close||prev)>=prev?"#ff6767":"#00d99a"});
  const volumeBars=isTwStock(h)?regularChartVolume(h,v,bars,session):chartVolumeData(h,bars);
  v.regularVolumeMap=new Map(volumeBars.map(b=>[b.time,b]));
  const signature=JSON.stringify([bars,prev,cost,volumeBars]);
  if(v.signature!==signature || v.fit){
    v.signature=signature;
    v.series.setData(bars.map(b=>v.interval==="line"?{time:b.time,value:b.close}:{time:b.time,open:b.open,high:b.high,low:b.low,close:b.close}));
    v.volume.setData(volumeBars);
    let weighted=0,volume=0;
    const average=[];
    if(v.interval!=="1d"){
      if(isTwStock(h)){
        const step=v.interval==="5m"?300:60, prices=new Map();
        for(const b of bars)prices.set(Math.floor(b.time/step)*step,b);
        for(const b of volumeBars){
          const p=prices.get(b.time);
          if(p&&b.value>0){volume+=b.value;weighted+=(p.high+p.low+p.close)/3*b.value;average.push({time:b.time,value:weighted/volume});}
        }
      }else for(const b of bars){
        if(Number.isFinite(b.volume)&&b.volume>0){volume+=b.volume;weighted+=(b.high+b.low+b.close)/3*b.volume;average.push({time:b.time,value:weighted/volume});}
      }
    }
    v.avg.setData(average);
    for(const line of v.lines||[])v.series.removePriceLine(line);
    v.lines=[];
    for(const [price,title,color] of [[prev,"昨收／參考","#9ba9bc"],[cost,"個人成本","#00d2ff"]]){
      if(price>0)v.lines.push(v.series.createPriceLine({price,title,color,lineWidth:1,lineStyle:L.LineStyle.Dashed,axisLabelVisible:true}));
    }
    if(v.fit&&bars.length){v.chart.timeScale().fitContent();v.fit=false;}
  }
  renderChartReadout(v);
  const note=isFut(h)?"指定月份合約 · 本機實際輪詢快照（非完整逐筆行情）；未開網頁期間無資料；成交量為相鄰快照累計量增量（部分區間），無日 K":
    `歷史資料：${v.history?.source||"尚未取得"}（可能延遲）；輪詢快照另補於尾端，快照 K 棒非完整 OHLC。`;
  const regular=isTwStock(h)?regularLotsStore[qsymOf(h)]:null;
  const regularNote=isTwStock(h)?(v.interval==="1d"?"；日成交資料未能分離整股，成交量留空":
    "；整股量取自證交所一般交易累計量差額，跨分鐘歸入後筆，未觀測區間留空"+(regular?.day===session?"；最新整股累計 "+regular.total.toLocaleString("zh-TW")+" 張":"")):"";
  document.getElementById("chartStatus").textContent=(session?`資料交易日 ${session} · `:"尚無走勢資料 · ")+note+regularNote+" · "+(h.market==="US"?"美東時間":"台北時間")+(v.historyError?" · "+v.historyError:"");
  document.getElementById("chartLegend").textContent=(isTwStock(h)?"一般整股成交量（張）":"成交量單位："+chartVolumeUnit(h))+"　藍線：個人成本　灰線：昨收／參考　金線：成交量加權近似均價（有可用成交量才顯示）";
}
