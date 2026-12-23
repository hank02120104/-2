// 已自動填入你的 Worker URL
const WORKER_URL = "https://stock-proxy.honggu0212.workers.dev";

const urlParams = new URLSearchParams(window.location.search);
let currentAccount = urlParams.get("account") || localStorage.getItem("currentAccount") || "user1";

// 持股資料結構：
// holdings = [{ symbol, name, market, lots: [{ id, cost, qty, date }] }]
let holdings = [];
let realizedList = [];
let portfolioV4 = newPortfolio4(), marketDetails = {}, benchmarkData=null;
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

function pnlClass4(v) {
  return !Number.isFinite(v)||v===0?"val-flat":v>0?"val-up":"val-down";
}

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
        .map(l => ({ id: l.id || uid(), cost: Number(l.cost), qty: Number(l.qty), date: l.date || "", feeOrig: number4(l.feeOrig), feeKind:l.feeKind||"", entryRate:number4(l.entryRate), taxClass:l.taxClass||h.taxClass||"auto" }));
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
      map.set(h.symbol, { symbol: h.symbol, name: h.name || "", market: h.market || "US", lots, industry:h.industry||"",taxClass:h.taxClass||"auto", ...extra });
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
  setupV4();
  setupNavigation5();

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
  document.getElementById("chartInterval").addEventListener("change",()=>{
    if(!chartView)return;
    const interval=el4("chartInterval").value;
    chartView.interval=interval;rememberChartPreference44(isFut(quoteSubjects().find(h=>h.symbol===chartView.symbol)||{} )?"futuresInterval":"interval",interval);
    if(chartView.chart&&window.LightweightCharts){resetChart();loadChartHistory();}
  });
});

// ---------- V5 分頁導覽（共用帳號與報價，不再載入資料） ----------
function setupNavigation5(){
  const pages=[...document.querySelectorAll(".app-page[data-page]")];
  const links=[...document.querySelectorAll(".route-nav [data-route]")];
  const shared=document.getElementById("sharedAssetSummary");
  const slots={overview:document.getElementById("overviewSummarySlot"),holdings:document.getElementById("holdingsSummarySlot")};
  const panel=document.getElementById("portfolioPanel"),body=document.getElementById("portfolioBody");
  const actions=document.getElementById("portfolioActions"),toggle=document.getElementById("portfolioCollapseToggle");
  const prefKey="portfolioSummaryExpandedV501";
  let prefs={overview:true,holdings:false};
  try{
    const saved=JSON.parse(localStorage.getItem(prefKey)||"{}");
    for(const key of Object.keys(prefs))if(typeof saved?.[key]==="boolean")prefs[key]=saved[key];
  }catch(e){}
  let current=null,redraw=0;
  function redrawSummary(){
    if(redraw){cancelAnimationFrame(redraw);redraw=0;}
    if(slots[current]&&!body.hidden)redraw=requestAnimationFrame(()=>{
      redraw=0;
      if(slots[current]&&!body.hidden&&accountLoaded)renderPortfolio4();
    });
  }
  function applyCollapse(){
    const expanded=prefs[current];
    body.hidden=!expanded;
    actions.hidden=!expanded;
    panel.classList.toggle("is-collapsed",!expanded);
    toggle.setAttribute("aria-expanded",String(expanded));
    toggle.textContent=expanded?"收合 ▲":"展開 ▼";
  }
  toggle.addEventListener("click",()=>{
    if(!slots[current])return;
    prefs[current]=!prefs[current];
    try{localStorage.setItem(prefKey,JSON.stringify(prefs));}catch(e){}
    applyCollapse();
    redrawSummary();
  });
  function showRoute(){
    const requested=window.location.hash.replace(/^#\/?/,"");
    const page=pages.find(p=>p.dataset.page===requested)||pages[0];
    if(!page)return;
    const key=page.dataset.page;
    if(requested&&key!==requested){
      try{window.history.replaceState(null,"",window.location.pathname+window.location.search+"#/"+key);}catch(e){}
    }
    const changed=key!==current;
    current=key;
    if(slots[key]){
      if(shared.parentElement!==slots[key])slots[key].appendChild(shared);
      applyCollapse();
    }
    for(const p of pages)p.hidden=p!==page;
    for(const link of links){
      if(link.dataset.route===key)link.setAttribute("aria-current","page");
      else link.removeAttribute("aria-current");
    }
    document.title=(page.querySelector(".page-title")?.textContent||"投資組合")+"｜投資組合";
    if(changed){window.scrollTo(0,0);redrawSummary();}
  }
  window.addEventListener("hashchange",showRoute);
  window.addEventListener("resize",redrawSummary);
  showRoute();
}

// ---------- 表單：代號 / 名稱自動帶入 ----------
function updateQtyInputs() {
  const market = document.getElementById("market")?.value;
  const lotsEl = document.getElementById("qtyLots");
  const oddEl = document.getElementById("qtyOdd");
  const symEl = document.getElementById("symbol");
  const costEl = document.getElementById("cost");
  const futBox = document.getElementById("futFields");
  const sideEl = document.getElementById("stockSide");
  const taxEl=document.getElementById("tradeTaxClass");if(taxEl)taxEl.hidden=!["TW","TWO"].includes(market);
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
  const taxClass=["TW","TWO"].includes(market)?(el4("tradeTaxClass").value||"auto"):"auto";
  const h={symbol,market,taxClass,...extra}, fee=tradeFee4(h,cost,qty,"entry",number4(document.getElementById("tradeFee").value));
  const rate=market==="US"?(number4(document.getElementById("tradeFx").value)||validFx4()):1;
  const industry=document.getElementById("tradeIndustry").value.trim();
  if(cashEnabled4()&&(fee.amount===null||!(rate>0))) {alert("未提供完整費用或匯率，請先補現金更正；本筆現金記帳暫不完整。");portfolioV4.cashIncomplete=true;}
  const lot = { id: uid(), cost, qty, date: new Date().toLocaleDateString("zh-TW"),feeOrig:fee.amount,feeKind:fee.kind,entryRate:rate,taxClass };
  if(cashEnabled4()&&rate>0) ledger4("entry",-(dirOf(h)>0&&!isFut(h)?cost*qty:0)*rate-(fee.amount??0)*rate,(name||symbol)+(fee.kind==="估算"?"（費稅估算）":""));
  const existing = holdings.find(h => h.symbol === symbol);
  if (existing) {
    existing.lots.push(lot); // 同一檔股票：加一批，成本自動合併計算
    if (!existing.name && name) existing.name = name;
    if(industry)existing.industry=industry;
    if(taxClass!=="auto")existing.taxClass=taxClass;
  } else {
    holdings.push({ symbol, name, market, lots: [lot], industry,taxClass, ...extra });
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
  holdings=[];realizedList=[];portfolioV4=newPortfolio4();marketDetails={};benchmarkData=null;el4("benchmarkCanvas").hidden=true;el4("benchmarkStatus").textContent="";renderAll();syncV4Inputs();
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
  if (!confirm("確定刪除這一筆買入紀錄？追蹤現金時須另外核對並更正現金本金。")) return;

  if(cashEnabled4())portfolioV4.cashIncomplete=true;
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

  const suggested=tradeFee4(item,sellPrice,sellQty,"exit",null);
  const feeInput=prompt("本次實際費稅總額（原幣）；留白自動估算（含預設；當沖／特殊稅率請填實際費稅）"+(suggested.amount===null?"（目前未知）":"（估算 "+suggested.amount.toFixed(2)+"）"),"");
  if(feeInput===null)return;
  if(feeInput.trim()!==""&&(!(number4(feeInput)>=0)||number4(feeInput)===null)){alert("費用無效");return;}
  const exitFee=tradeFee4(item,sellPrice,sellQty,"exit",number4(feeInput));

  let exitRate=1;
  if(item.market==="US"){const r=prompt("本次成交換算匯率（NTD/USD），空白表示未知",validFx4()||"");if(r===null)return;exitRate=number4(r);if(exitRate!==null&&exitRate<=0){alert("匯率無效");return;}}
  let entryFeeTwd=0, complete=exitFee.amount!==null&&exitRate>0, estimated=exitFee.kind==="估算", fxPnl=0;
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
    const entryRate=item.market==="US"?number4(lot.entryRate):1;
    const storedEntryFee=number4(lot.feeOrig);
    const entryEstimate=storedEntryFee===null?tradeFee4({...item,taxClass:lot.taxClass||item.taxClass},lot.cost,lot.qty,"entry",null):null;
    const entryFee=storedEntryFee??entryEstimate?.amount??null;
    if(entryEstimate)estimated=true;
    if(entryFee===null||!(entryRate>0))complete=false;
    if(lot.feeKind==="估算")estimated=true;
    if(entryFee!==null&&entryRate>0)entryFeeTwd+=entryFee*take/lot.qty*entryRate;
    if(entryRate>0&&exitRate>0)fxPnl+=dirOf(item)*lot.cost*take*multOf(item)*(exitRate-entryRate);
    remain -= take;
    if (lot.qty - take > 1e-9) newLots.push({ ...lot, qty: lot.qty - take,feeOrig:entryFee===null?null:entryFee*(lot.qty-take)/lot.qty,feeKind:entryEstimate?"估算":lot.feeKind });
  }

  const rate = item.market === "US" ? usdTwdRate : 1;
  const pnlTwd = pnlOrig * rate;

  const netPnlTwd=complete?pnlOrig*exitRate+fxPnl-entryFeeTwd-exitFee.amount*exitRate:null;
  if(cashEnabled4()){
    if(!(exitRate>0)||exitFee.amount===null)portfolioV4.cashIncomplete=true;
    if(exitRate>0)ledger4("exit",(!fut&&!short?sellPrice*sellQty:pnlOrig)*exitRate-(exitFee.amount??0)*exitRate,(item.name||item.symbol)+(exitFee.kind==="估算"?"（費稅估算）":""));
  }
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
    pnlTwd: pnlTwd, netPnlTwd, feeKind:estimated?"估算":"實際/填報",exitFeeOrig:exitFee.amount,exitRate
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
  if (confirm("確定刪除這筆賣出紀錄？追蹤現金時須另外核對並更正現金本金。")) {
    if(cashEnabled4())portfolioV4.cashIncomplete=true;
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

    const oldSymbols=quoteSubjects().map(h=>h.symbol).join("|");
    const firstLoad=!accountLoaded;
    accountLoaded=true;
    document.querySelector("#addForm button[type=submit]").disabled=false;
    holdings = normalizeHoldings(rawHoldings);
    realizedList = Array.isArray(data.realized) ? data.realized : [];
    portfolioV4=normalizePortfolio4(data.portfolioV4);
    if(firstLoad)syncV4Inputs();
    if(oldSymbols!==quoteSubjects().map(h=>h.symbol).join("|"))for(const st of Object.values(pollStates))st.next=0;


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
    maybeCapture4();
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
async function saveAndSync(silent = false, skipFetch=false) {
  if(!accountLoaded){alert("雲端資料尚未成功載入，為避免覆蓋舊資料，請重新整理網站。");return;}
  dataRevision++;
  renderAll();
  if(syncInFlight){pendingSync=true;return;}
  const revision=dataRevision;syncInFlight++;

  const payload = {
    holdings: holdings,
    realized: realizedList, portfolioV4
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

  if(pendingSync) return saveAndSync(true,skipFetch);
  if(!skipFetch)await fetchData();
}

function deleteStock(symbol) {
  if (confirm(`確定刪除未實現持股 ${symbol}？（所有批次都會一起刪除）`)) {
    if(cashEnabled4())portfolioV4.cashIncomplete=true;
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
  const due=[...new Set(quoteSubjects().filter(h=>["TW","TWO"].includes(h.market)&&twBackupNeeded(h,now)).map(qsymOf))]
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
      for(const h of quoteSubjects().filter(h=>["TW","TWO"].includes(h.market)&&qsymOf(h)===q.symbol)){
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
  return [...new Set(quoteSubjects().filter(h=>k==="TW"?["TW","TWO"].includes(h.market):h.market===k).map(h=>k==="FUT"?h.fkey:qsymOf(h)).filter(Boolean))];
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
  const slow=k==="FX" || (k!=="TW" && Date.now()>=state.slowAt && (state.missing || symbols.some(sym=>k==="FUT"?quoteSubjects().some(h=>h.fkey===sym&&!liveMeta[h.symbol]?.quoteTime):quoteSubjects().some(h=>qsymOf(h)===sym&&!liveMeta[h.symbol]?.quoteTime))));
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
          for(const h of quoteSubjects().filter(h=>k==="FUT"?isFut(h)&&h.fkey===target:!isFut(h)&&qsymOf(h)===target)){
            quoteChecks[h.symbol]=Date.now();
            if(q.marketDetails && (!marketDetails[h.symbol] || q.marketDetails.time>=marketDetails[h.symbol].time)) marketDetails[h.symbol]=q.marketDetails;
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

      const estEntry=item.lots.reduce((total,l)=>total+(number4(l.feeOrig)??tradeFee4({...item,taxClass:l.taxClass||item.taxClass},l.cost,l.qty,"entry",null).amount),0);
      const estExit=tradeFee4(item,price,qty,"exit",null).amount;
      const estimatedNet=hasQuote?pnlTwd-(estEntry+estExit)*rate:null;
      const isProfit = pnlTwd >= 0;
      const colorClass = pnlClass4(pnlTwd);
      const sign = isProfit ? "+" : "";

      // 今日漲跌幅
      const prev = livePrev[item.symbol];
      let chgHtml = '<span class="chg chg-na">今日 --</span>';
      let chgText = "";
      if (hasQuote && prev > 0) {
        const chg = ((price - prev) / prev) * 100; // 今日漲跌看商品本身，不受多空影響
        const chgClass = pnlClass4(chg);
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
            <span title="${number4(l.feeOrig)===null?"本批費用未記錄，平倉時估算":"本批費稅 "+l.feeOrig.toFixed(2)+" "+esc(l.feeKind||"") }">${short ? "放空" : "成本"} $${l.cost.toFixed(2)}</span>
            <span>${fmtQty(item, l.qty)}</span>
            <span class="${pnlClass4(lotPnl)}">${lotUp ? "+" : ""}$${Math.round(lotPnl).toLocaleString()}</span>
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
              <span title="尚未扣除手續費及交易稅">未實現損益:</span>
              <span>${sign}$${Math.round(pnlTwd).toLocaleString()} (${pnlExtra})</span>
            </div>
            <div class="span2 ${pnlClass4(estimatedNet)}" title="以已知或預設費用估計來回費稅，美股按目前匯率估算，不含借款借券與持有期間費用">預估扣費後: ${money4(estimatedNet)}</div>
          </div>
          <div class="lots-toggle" onclick="toggleLots(${esc(JSON.stringify(item.symbol))})">
            ${expanded ? "▼" : "▶"} 分批成本 (${item.lots.length} 筆)
          </div>
          ${expanded ? `<div class="lots-list">${lotsRows}</div>` : ""}
        </div>
        <div class="card-actions">
          <button class="btn-chart" data-chart="${esc(item.symbol)}">走勢圖</button><button class="btn-chart" onclick="editIndustry4(${esc(JSON.stringify(item.symbol))})">產業</button>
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

      tickerHtml += `<span class="ticker-item">${esc(fut ? item.name : qsymOf(item))}${short ? "(空)" : ""} $${price.toFixed(2)} <span class="${pnlClass4(prev>0&&hasQuote?price-prev:null)}">${chgText}</span> <span class="${colorClass}">(${sign}$${Math.round(pnlTwd).toLocaleString()})</span></span>`;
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
    pnlEl.className = `stat-value ${pnlClass4(totalPnl)}`;
  }

  const pnlRateEl = document.getElementById("totalPnlRate");
  if (pnlRateEl) {
    pnlRateEl.textContent = `${pnlSign}${totalPnlRate.toFixed(2)}%`;
    pnlRateEl.className = `stat-sub ${pnlClass4(totalPnl)}`;
  }

  const futPnlEl = document.getElementById("futuresPnl");
  if (futPnlEl) {
    const fs = totalFutPnl >= 0 ? "+" : "";
    futPnlEl.textContent = `${fs}$${Math.round(totalFutPnl).toLocaleString()}`;
    futPnlEl.className = `stat-value ${pnlClass4(totalFutPnl)}`;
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
      realizedTbody.innerHTML = '<tr><td colspan="10" style="text-align: center; color: var(--muted); padding: 20px;">尚無已實現賣出紀錄</td></tr>';
    } else {
      realizedList.forEach(r => {
        sumRealizedTwd += r.pnlTwd;
        const isProfit = r.pnlTwd >= 0;
        const colorClass = pnlClass4(r.pnlTwd);
        const sign = isProfit ? "+" : "";

        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>${esc(r.date)}</td>
          <td><strong>${esc(r.name || r.symbol)}</strong>${r.market === "FUT" ? "" : ` (${esc(String(r.symbol).split("#")[0])})`}</td>
          <td><span class="badge">${esc(marketLabel(r))}</span></td>
          <td>$${r.cost.toFixed(2)}</td>
          <td>$${r.sellPrice.toFixed(2)}</td>
          <td>${r.qty}${r.market === "FUT" ? " 口" : ""}</td>
          <td class="${pnlClass4(r.pnlOrig)}">${r.pnlOrig>=0?"+":""}$${r.pnlOrig.toFixed(2)}</td>
          <td class="${colorClass}"><strong>${sign}$${Math.round(r.pnlTwd).toLocaleString()}</strong></td>
          <td class="${pnlClass4(number4(r.netPnlTwd))}"> ${number4(r.netPnlTwd)===null?"未知":money4(r.netPnlTwd)+(r.feeKind==="估算"?" ≈":"")}</td>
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
    realizedPnlEl.className = `stat-value ${pnlClass4(sumRealizedTwd)}`;
  }

  // 跑馬燈
  const tickerTrackEl = document.getElementById("tickerTrack");
  if (tickerTrackEl) {
    const html=tickerHtml ? tickerHtml+tickerHtml : '<span class="ticker-item">尚無持股資料</span>';
    if(tickerTrackEl.dataset.content!==html){tickerTrackEl.innerHTML=html;tickerTrackEl.dataset.content=html;}
  }
  renderPortfolio4();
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
  const h=quoteSubjects().find(h=>h.symbol===symbol);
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
// Chart preferences are browser-local, independent of account holdings and cloud KV.
const CHART_PREF_KEY44="stockChartPreferencesV44";
const CHART_PREF_ALLOWED44={
  interval:["line","1m","5m","15m","30m","60m","1d","1wk","1mo"],
  futuresInterval:["line","1m","5m","15m","30m","60m"],
  overlay:["none","ma","boll"],osc:["none","volume","kd","rsi","macd","bias"]
};
let chartPreference44=readChartPreference44();
function readChartPreference44(){
  const out={interval:"line",futuresInterval:null,overlay:"none",osc:"none"};
  try{
    const saved=JSON.parse(localStorage.getItem(CHART_PREF_KEY44)||"null");
    for(const key of Object.keys(CHART_PREF_ALLOWED44))if(CHART_PREF_ALLOWED44[key].includes(saved?.[key]))out[key]=saved[key];
  }catch{}
  return out;
}
function rememberChartPreference44(key,value){
  if(!CHART_PREF_ALLOWED44[key]?.includes(value))return;
  chartPreference44={...chartPreference44,[key]:value};
  try{localStorage.setItem(CHART_PREF_KEY44,JSON.stringify(chartPreference44));}catch{}
}
function chartPreferenceFor44(futures){
  const p=chartPreference44;
  const interval=futures?(p.futuresInterval??(longChart4(p.interval)?"5m":p.interval)):p.interval;
  return {interval,overlay:p.overlay,osc:p.osc};
}
async function openChart(symbol){
  const h=quoteSubjects().find(x=>x.symbol===symbol);if(!h)return;
  disposeChart();
  const dialog=document.getElementById("quoteDialog");
  document.getElementById("chartTitle").textContent=h.name+" · "+(isFut(h)?h.fkey:qsymOf(h));
  const select=document.getElementById("chartInterval");
  const pref=chartPreferenceFor44(isFut(h));
  for(const o of select.options)o.disabled=isFut(h)&&longChart4(o.value);
  select.value=pref.interval;
  document.getElementById("chartOverlay").value=pref.overlay;document.getElementById("chartOsc").value=pref.osc;document.getElementById("indicatorPanel").hidden=true;el4("chartMainValues").hidden=true;el4("chartMainValues").textContent="";el4("indicatorValues").textContent="";document.getElementById("orderPanel").hidden=true;
  chartView={symbol,interval:pref.interval,history:null,nextHistory:Infinity,loading:false,zone:h.market==="US"?"America/New_York":"Asia/Taipei",serial:0,fit:true};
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
  document.getElementById("chartCanvas").classList.remove("has-osc");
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
  // 歷史日／週／月 K 的 volume 來自日成交資訊（股數或已換算為股數），
  // 它不是整股專用口徑；使用既有歷史資料，另以明確標籤區別，不取零股市場 API。
  if(longChart4(v.interval))return chartVolumeData(h,bars);
  const r=regularLotsStore[qsymOf(h)];
  if(!r||r.day!==session)return [];
  const step=step4(v.interval), grouped=new Map();
  for(const [t,qty] of Object.entries(r.buckets)){
    if(!Number.isSafeInteger(qty)||qty<0)continue;
    const bucket=Math.floor(Number(t)/step)*step;
    grouped.set(bucket,(grouped.get(bucket)||0)+qty);
  }
  const prices=new Map();
  for(const b of bars)prices.set(Math.floor(b.time/step)*step,b);
  return [...grouped].sort((a,b)=>a[0]-b[0]).map(([time,value])=>{
    const b=prices.get(time);
    return {time,value,color:b?(b.close>b.open?"#a74b57":b.close<b.open?"#16866f":"#64748b"):"#64748b"};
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
    return value===null?[]:[{time:b.time,value,color:b.close>b.open?"#a74b57":b.close<b.open?"#16866f":"#64748b"}];
  });
}
function resetChart(){
  const v=chartView;if(!v || !window.LightweightCharts)return;
  v.abort?.abort(); v.serial++;v.loading=false;v.history=null;v.historyError="";v.nextHistory=Infinity;v.fit=true;v.historyFitDone=false;v.lines=[];v.indicatorSeries=new Map();v.indicatorValues=[];v.hoverTime=null;v.barByTime=new Map();v.volumeByTime=new Map();v.volumeSubActive=null;v.volumeBucketStep=null;v.volumeScope="";v.signature=null;
  v.observer?.disconnect();v.chart?.remove();
  const canvas=document.getElementById("chartCanvas");
  canvas.classList.toggle("has-osc",el4("chartOsc").value==="volume"||(v.interval!=="line"&&el4("chartOsc").value!=="none"));
  const L=window.LightweightCharts, h=quoteSubjects().find(h=>h.symbol===v.symbol);
  if(!h)return;
  const fmt=t=>chartTime(t,v.zone,longChart4(v.interval));
  v.chart=L.createChart(canvas,{width:canvas.clientWidth,height:canvas.clientHeight,
    layout:{background:{type:"solid",color:"#101827"},textColor:"#a9b8d0",attributionLogo:true,panes:{separatorColor:"#34415b",separatorHoverColor:"#59708c",enableResize:true}},
    grid:{vertLines:{color:"#202c40"},horzLines:{color:"#202c40"}},
    localization:{locale:"zh-TW",timeFormatter:fmt},
    timeScale:{timeVisible:!longChart4(v.interval),secondsVisible:false,tickMarkFormatter:fmt,borderColor:"#34415b",minBarSpacing:0.05,rightOffset:2},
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
  v.volume=v.chart.addSeries(L.HistogramSeries,{priceScaleId:"left",title:"",priceFormat:{type:"custom",minMove:1,formatter:value=>formatChartVolume(value,v.volumeUnit)},lastValueVisible:false,priceLineVisible:false});
  v.volume.priceScale().applyOptions({scaleMargins:{top:.79,bottom:0}});
  v.avg=v.chart.addSeries(L.LineSeries,{color:"#f4c361",lineWidth:1,priceLineVisible:false,lastValueVisible:false});
  v.chart.subscribeCrosshairMove(param=>{
    if(chartView!==v)return;
    v.hoverTime=typeof param.time==="number"&&param.point?param.time:null;
    renderCrosshair4(v,h);
    renderIndicatorValues4(v);
  });
  v.observer=new ResizeObserver(()=>v.chart?.resize(canvas.clientWidth,canvas.clientHeight));v.observer.observe(canvas);
  updateChartFromSamples();
}
async function loadChartHistory(){
  const v=chartView;if(!v||v.loading||!v.series||document.hidden)return;
  const h=quoteSubjects().find(h=>h.symbol===v.symbol);if(!h){document.getElementById("quoteDialog").close();return;}
  if(isFut(h)){v.nextHistory=Infinity;updateChartFromSamples();return;}
  const serial=++v.serial;
  v.loading=true;v.nextHistory=Date.now()+(longChart4(v.interval)?300000:60000);
  const controller=new AbortController();v.abort=controller;
  const timeout=setTimeout(()=>controller.abort(),35000);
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
  const intraday=!longChart4(v.interval), single=["line","1m","5m"].includes(v.interval);
  const latest=Math.max(hist.at(-1)?.time||0,intraday?samples.at(-1)?.time||0:0);
  const session=latest?sessionKey(h,latest):"";
  const bars=new Map();
  for(const b of hist)if(!single||sessionKey(h,b.time)===session)bars.set(b.time,{...b});
  const cutoff=bars.size?Math.max(...bars.keys()):0, step=step4(v.interval);
  if(intraday&&(single||!hist.length)){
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
  const h=quoteSubjects().find(h=>h.symbol===v.symbol);if(!h)return;
  const p=liveQuotes[h.symbol],prev=livePrev[h.symbol];
  const readout=document.getElementById("chartReadout");
  const status=compactQuoteStatus(h.symbol);
  readout.innerHTML=(p>0?`現價 ${p.toFixed(2)}${prev>0?` · <span class="${pnlClass4(p-prev)}">${fmtPct((p-prev)/prev*100)}</span>`:""}`:"現價尚無資料")+(p>0&&status?" · "+esc(status):"");
  readout.title=quoteLabel(h.symbol);
}
function renderCrosshair4(v,h){
  const t=v.hoverTime,b=t===null?null:v.barByTime?.get(t);
  if(!b){renderChartReadout(v);return;}
  const vol=isTwStock(h)&&!longChart4(v.interval)?v.regularVolumeMap?.get(Math.floor(t/step4(v.interval))*step4(v.interval)):v.volumeByTime?.get(t);
  const fmt=chartTime(t,v.zone,longChart4(v.interval));
  el4("chartReadout").textContent=fmt+" · "+(v.interval==="line"?"價格 "+b.close.toFixed(2):"開 "+b.open.toFixed(2)+" 高 "+b.high.toFixed(2)+" 低 "+b.low.toFixed(2)+" 收 "+b.close.toFixed(2))+" · 成交量 "+(vol?formatChartVolume(vol.value,v.volumeUnit):"--");
}
function updateChartFromSamples(){
  const v=chartView;if(!v||!v.series)return;
  const h=quoteSubjects().find(h=>h.symbol===v.symbol);if(!h){document.getElementById("quoteDialog").close();return;}
  const {bars,session}=composeChartBars(h,v);
  const prev=livePrev[h.symbol]||(!longChart4(v.interval)?v.history?.prev:null);
  const cost=avgCost(h), L=window.LightweightCharts;
  if(v.baseline&&prev>0)v.series.applyOptions({baseValue:{type:"price",price:prev}});
  else if(v.interval==="line"&&prev>0)v.series.applyOptions({color:(bars.at(-1)?.close||prev)>=prev?"#ff6767":"#00d99a"});
  const volumeBars=isTwStock(h)?regularChartVolume(h,v,bars,session):chartVolumeData(h,bars);
  v.regularVolumeMap=new Map(volumeBars.map(b=>[b.time,b]));
  v.volumeByTime=v.regularVolumeMap;v.barByTime=new Map(bars.map(b=>[b.time,b]));
  v.volumeBucketStep=isTwStock(h)&&!longChart4(v.interval)?step4(v.interval):null;
  v.volumeScope=isTwStock(h)?(longChart4(v.interval)?(v.history?.source==="Yahoo Finance"?"Yahoo 歷史成交量（非整股專用）":"歷史日成交資訊（非整股專用）"):"一般整股成交量"):"成交量";
  const signature=JSON.stringify([bars,prev,cost,volumeBars,el4("chartOverlay").value,el4("chartOsc").value]);
  if(v.signature!==signature || v.fit){
    v.signature=signature;
    v.series.setData(bars.map(b=>v.interval==="line"?{time:b.time,value:b.close}:{time:b.time,open:b.open,high:b.high,low:b.low,close:b.close}));
    v.volume.setData(volumeBars);
    v.volume.applyOptions({title:""});
    let weighted=0,volume=0;
    const average=[];
    if(["line","1m","5m"].includes(v.interval)){
      if(isTwStock(h)){
        const step=step4(v.interval), prices=new Map();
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
    renderIndicators4(v,bars,volumeBars);
    for(const line of v.lines||[])v.series.removePriceLine(line);
    v.lines=[];
    for(const [price,title,color] of [[prev,"昨收／參考","#9ba9bc"],[cost,"個人成本","#00d2ff"]]){
      if(price>0)v.lines.push(v.series.createPriceLine({price,title,color,lineWidth:1,lineStyle:L.LineStyle.Dashed,axisLabelVisible:true}));
    }
    if(v.fit&&bars.length){v.chart.timeScale().fitContent();v.fit=false;}
  }
  renderCrosshair4(v,h);
  renderOrder4(h,bars);
  const note=isFut(h)?"指定月份合約 · 本機實際輪詢快照（非完整逐筆行情）；未開網頁期間無資料；成交量為相鄰快照累計量增量（部分區間），無日 K":
    `歷史資料：${v.history?.source||"尚未取得"}（可能延遲）；1/5 分 K 與分時可補輪詢快照；15/30/60 分及長週期以歷史資料為主。快照 K 棒非完整 OHLC。`;
  const regular=isTwStock(h)?regularLotsStore[qsymOf(h)]:null;
  const regularNote=isTwStock(h)?(longChart4(v.interval)?"；歷史成交量由既有日／週／月行情取得，換算為張；未分離各交易型態，非整股專用，無資料留空":
    "；整股量取自證交所一般交易累計量差額，跨分鐘歸入後筆，未觀測區間留空"+(regular?.day===session?"；最新整股累計 "+regular.total.toLocaleString("zh-TW")+" 張":"")):"";
  document.getElementById("chartStatus").textContent=(session?`資料交易日 ${session} · `:"尚無走勢資料 · ")+note+regularNote+" · "+(h.market==="US"?"美東時間":"台北時間")+(v.historyError?" · "+v.historyError:"");
  document.getElementById("chartLegend").textContent=(v.volumeScope+"（"+chartVolumeUnit(h)+"）")+"　藍線：個人成本　灰線：昨收／參考　金線：成交量加權近似均價（有可用成交量才顯示）";
}

// ---------- V4 資產、交易成本及績效 ----------
function el4(id){return document.getElementById(id);}
function number4(v){return v===null||v===undefined||String(v).trim()===""?null:Number.isFinite(Number(v))?Number(v):null;}
function newPortfolio4(){return {openingCash:null,ledger:[],snapshots:[],fees:{},watchlist:[],cashIncomplete:false};}
function normalizePortfolio4(raw){
  const p=newPortfolio4();if(!raw||typeof raw!=="object")return p;
  p.openingCash=number4(raw.openingCash);p.cashIncomplete=!!raw.cashIncomplete;
  p.ledger=(Array.isArray(raw.ledger)?raw.ledger:[]).filter(x=>x&&Number.isFinite(x.amount)&&Number.isFinite(x.ts));
  p.snapshots=(Array.isArray(raw.snapshots)?raw.snapshots:[]).filter(x=>x&&Number.isFinite(x.equity)&&Number.isFinite(x.external)&&/^\d{4}-\d{2}-\d{2}$/.test(x.date)).sort((a,b)=>a.date.localeCompare(b.date));
  p.fees=raw.fees&&typeof raw.fees==="object"?raw.fees:{};
  p.watchlist=(Array.isArray(raw.watchlist)?raw.watchlist:[]).filter(x=>x&&["TW","TWO","US"].includes(x.market)&&typeof x.qsym==="string").slice(0,40).map(x=>({...x,symbol:"W:"+x.qsym,lots:[]}));
  return p;
}
function quoteSubjects(){return [...holdings,...portfolioV4.watchlist];}
function cashEnabled4(){return portfolioV4.openingCash!==null;}
function validFx4(){return fxMeta?.price>0&&Date.now()-fxMeta.fetchedAt<86400000&&(!fxMeta.quoteTime||Date.now()-fxMeta.quoteTime<96*3600000)?fxMeta.price:null;}
function ledger4(type,amount,note){portfolioV4.ledger.push({id:uid(),ts:Date.now(),type,amount,note:String(note||"").slice(0,160)});}
function cash4(){return cashEnabled4()?portfolioV4.openingCash+portfolioV4.ledger.reduce((n,r)=>n+r.amount,0):null;}
function external4(){return portfolioV4.ledger.filter(r=>["deposit","withdraw","correction"].includes(r.type)).reduce((n,r)=>n+r.amount,0);}
// 2026-12-22 預設費率；券商收費與交易所費率不同，全部標記估算。
function defaultTwTax4(h){
  const type=h.taxClass||"auto", code=codeOf(qsymOf(h)).split("#")[0];
  if(type==="bondETF")return date4()<="2026-12-31"?0:0.1;
  if(type==="etf"||(type==="auto"&&/^00[0-9]{2,4}[A-Z]?$/.test(code)))return 0.1;
  return 0.3;
}
function defaultFutFee4(h){
  const cid=String(h.fkey||h.symbol||"").split(":")[0].toUpperCase();
  if(["TXF","TX"].includes(cid))return 20;
  if(["MXF","MTX"].includes(cid))return 12.5;
  if(cid==="TMF")return 8;
  return 5; // 一般股票期貨的交易經手費 3+結算費 2；ETF期貨等另行輸入實際費用
}
function tradeFee4(h,price,qty,phase,override){
  if(override!==null&&override>=0)return {amount:override,kind:"實際/填報"};
  const f=portfolioV4.fees, notional=price*qty*multOf(h), sell=dirOf(h)>0?phase==="exit":phase==="entry";
  const custom=key=>{const n=number4(f[key]);return n!==null&&n>=0?n:null;};
  let amount;
  if(isFut(h)){
    amount=(custom("futFee")??defaultFutFee4(h))*qty+notional*(custom("futTax")??0.002)/100;
  }else if(h.market==="US"){
    const regulatory=custom("usTax");
    // 零佣金是假設，不是普遍標準；自訂賣出費率時覆蓋 SEC+TAF。
    amount=(custom("usFee")??0)+(sell?(regulatory!==null?notional*regulatory/100:notional*0.00206/100+Math.min(qty*0.000195,9.79)):0);
  }else{
    amount=notional*(custom("twFee")??0.1425)/100+(sell?notional*(custom("twTax")??defaultTwTax4(h))/100:0);
  }
  return {amount,kind:"估算"};
}
function money4(n){return Number.isFinite(n)?"NT$ "+Math.round(n).toLocaleString("zh-TW"):"—";}
function metric4(label,value,sign=null){return '<div class="v4-metric"><span>'+esc(label)+'</span><strong'+(sign===null?'':' class="'+pnlClass4(sign)+'"')+'>'+esc(value)+'</strong></div>';}
function date4(ts=Date.now()){return wallClock("Asia/Taipei",new Date(ts)).date;}
function dateParse4(s){const m=String(s||"").match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);return m?m[1]+"-"+m[2].padStart(2,"0")+"-"+m[3].padStart(2,"0"):"";}
function valuation4(){
  let long=0,derivative=0,exposure=0,unreal=0,missing=0,delayed=0;const pieces=[];
  for(const h of holdings){
    const q=liveQuotes[h.symbol],meta=liveMeta[h.symbol],rate=h.market==="US"?validFx4():1;
    const trueQuote=q>0&&meta?.quoteTime&&!meta.referenceOnly&&meta.source!=="local-cache"&&Date.now()-meta.quoteTime<96*3600000;
    if(!trueQuote||!(rate>0))missing++;else if(meta.delayed||meta.stale||liveStale[h.symbol])delayed++;
    if(!(q>0)||!(rate>0))continue;
    const v=q*posQty(h)*multOf(h)*rate,pnl=dirOf(h)*(q-avgCost(h))*posQty(h)*multOf(h)*rate;
    const l=!isFut(h)&&dirOf(h)>0;
    if(l)long+=v;else derivative+=pnl;
    exposure+=v;unreal+=pnl;pieces.push({h,v,l});
  }
  const cash=cash4();return {cash,long,derivative,exposure,unreal,missing,delayed,pieces,equity:cash===null?null:cash+long+derivative};
}
function snapshot4(manual=false){
  if(!accountLoaded||!cashEnabled4()||portfolioV4.cashIncomplete){if(manual)alert("請先設定並核對現金；有未完整記帳的交易時，先以現金更正及核對完成。");return false;}
  const v=valuation4();
  if(v.missing){if(manual)alert("有標的沒有可靠成交價或匯率；不記錄資產。");return false;}
  const row={date:date4(),ts:Date.now(),equity:v.equity,external:external4(),delayed:v.delayed>0};
  const rows=portfolioV4.snapshots;const i=rows.findIndex(x=>x.date===row.date);
  if(i>=0){if(!manual&&row.ts-rows[i].ts<15*60000)return false;rows[i]=row;}else rows.push(row);
  rows.sort((a,b)=>a.date.localeCompare(b.date));portfolioV4.snapshots=rows.slice(-1826);saveAndSync(true,true);return true;
}
let nextCapture4=0;
function maybeCapture4(){if(Date.now()<nextCapture4||!accountLoaded||loadingRemote||syncInFlight||pendingSync)return;nextCapture4=Date.now()+60000;if(!["Sat","Sun"].includes(wallClock("Asia/Taipei").day))snapshot4();}
function perf4(rows){
  if(!rows.length)return [];
  let growth=1,valid=rows[0].equity>0,peak=1,dd=0;
  return rows.map((r,i)=>{if(i){const p=rows[i-1];if(p.equity<=0||!valid)valid=false;else{growth*=1+(r.equity-p.equity-(r.external-p.external))/p.equity;if(growth<0)valid=false;}}
    if(valid){peak=Math.max(peak,growth);dd=Math.max(dd,1-growth/peak);}
    return {date:r.date,time:r.ts,value:valid?(growth-1)*100:null,dd:valid?dd*100:null};
  });
}
function periodPnl4(rows,start){const last=rows.at(-1),base=rows.filter(r=>r.date<start).at(-1);return last&&base&&last.date>=start?last.equity-base.equity-(last.external-base.external):null;}
function draw4(canvas,series,{percent=false}={}){
  if(!canvas||canvas.hidden||canvas.closest?.("[hidden]"))return;
  const w=Math.max(200,canvas.clientWidth||400),h=canvas.clientHeight||140,dpr=Math.min(2,window.devicePixelRatio||1),ctx=canvas.getContext("2d");if(!ctx)return;
  canvas.width=w*dpr;canvas.height=h*dpr;ctx.scale(dpr,dpr);ctx.clearRect(0,0,w,h);
  const points=series.flatMap(s=>s.points.filter(p=>Number.isFinite(p.value)&&Number.isFinite(p.time)));
  ctx.font="11px sans-serif";ctx.fillStyle="#94a3b8";
  if(!points.length){ctx.fillText("尚無足夠資料",15,25);return;}
  let lo=Math.min(...points.map(p=>p.value)),hi=Math.max(...points.map(p=>p.value)),start=Math.min(...points.map(p=>p.time)),end=Math.max(...points.map(p=>p.time));
  if(lo===hi){lo-=Math.max(1,Math.abs(lo)*.01);hi+=Math.max(1,Math.abs(hi)*.01);}
  const x=t=>65+(t-start)/(end-start||1)*(w-79),y=v=>10+(hi-v)/(hi-lo)*(h-42);
  for(let i=0;i<4;i++){const v=lo+(hi-lo)*i/3;ctx.strokeStyle="#334155";ctx.beginPath();ctx.moveTo(65,y(v));ctx.lineTo(w-14,y(v));ctx.stroke();ctx.fillStyle="#94a3b8";ctx.fillText(percent?v.toFixed(1)+"%":Math.abs(v)>1000?(v/1000).toFixed(1)+"k":v.toFixed(1),2,y(v)+4);}
  for(const s of series){ctx.strokeStyle=s.color;ctx.fillStyle=s.color;ctx.lineWidth=1.6;ctx.beginPath();let pen=false;for(const p of s.points){if(!Number.isFinite(p.value)||!Number.isFinite(p.time)){pen=false;continue;}if(!pen){ctx.moveTo(x(p.time),y(p.value));pen=true;}else ctx.lineTo(x(p.time),y(p.value));}ctx.stroke();const last=s.points.filter(p=>Number.isFinite(p.value)).at(-1);if(last){ctx.beginPath();ctx.arc(x(last.time),y(last.value),2.5,0,Math.PI*2);ctx.fill();}}
  ctx.fillStyle="#94a3b8";const format=t=>new Date(t).toLocaleDateString("zh-TW",{month:"numeric",day:"numeric",timeZone:"Asia/Taipei"});ctx.fillText(format(start),65,h-8);ctx.fillText(format(end),Math.max(65,w-55),h-8);
}
const colors4=["#60a5fa","#f87171","#34d399","#fbbf24","#a78bfa","#22d3ee","#fb923c","#e879f9","#94a3b8"];
function renderAllocation4(v){
  const mode=el4("allocationMode").value,group=new Map(),add=(key,value)=>{if(value>0)group.set(key,(group.get(key)||0)+value);};
  for(const {h,v:value,l} of v.pieces){if(mode==="assets"){if(l)add(h.market==="US"?"美股市值":"台股市值",value);}else add(mode==="symbol"?h.name||h.symbol:mode==="industry"?h.industry||"未分類":mode==="side"?isFut(h)?(dirOf(h)>0?"期貨多":"期貨空"):(dirOf(h)>0?"股票多":"股票空"):isFut(h)?"期貨":h.market==="US"?"美股":"台股",value);}
  if(mode==="assets"&&v.cash>0)add("現金與保證金本金",v.cash);
  const rows=[...group].sort((a,b)=>b[1]-a[1]),sum=rows.reduce((n,r)=>n+r[1],0);let cursor=0;
  const stops=rows.map((r,i)=>{const next=cursor+r[1]/sum*100,s=colors4[i%colors4.length]+" "+cursor+"% "+next+"%";cursor=next;return s;});
  el4("allocationRing").style.background=stops.length?"conic-gradient("+stops.join(",")+")":"#334155";
  el4("allocationRing").innerHTML="<span>"+(sum?"100%":"尚無資料")+"</span>";
  el4("allocationLegend").innerHTML=rows.map(([k,value],i)=>'<div class="v4-legend"><i style="background:'+colors4[i%colors4.length]+'"></i><span>'+esc(k)+'</span><b>'+ (value/sum*100).toFixed(1)+'%</b></div>').join("");
  el4("allocationHint").textContent=(mode==="assets"?"正現金及股票多單市值配置；不把衍生品名目價值計入資產，現金負值與衍生損益未入此圖。":"絕對名目曝險（含期貨及空單），不是資產權重。")+(v.missing?" 部分資料不足。":"");
}
function renderTrade4(){
  const days=Number(el4("tradePeriod").value),cut=days?date4(Date.now()-days*86400000):"",r=realizedList.filter(x=>!cut||dateParse4(x.date)>=cut);
  const all=r.map(x=>number4(x.pnlTwd)).filter(Number.isFinite),net=r.map(x=>number4(x.netPnlTwd)).filter(Number.isFinite),wins=all.filter(x=>x>0),losses=all.filter(x=>x<0),sum=a=>a.reduce((n,x)=>n+x,0);
  const p=perf4(portfolioV4.snapshots),draw=p.at(-1)?.dd;
  el4("tradeMetrics").innerHTML=[["交易筆數",r.length],["已實現損益（未扣費稅）",money4(sum(all)),sum(all)],["勝率（未扣費稅）",all.length?(100*wins.length/all.length).toFixed(1)+"%":"—"],["平均獲利（未扣費稅）",wins.length?money4(sum(wins)/wins.length):"—",wins.length?1:0],["平均虧損（未扣費稅）",losses.length?money4(sum(losses)/losses.length):"—",losses.length?-1:0],["最大單筆獲利（未扣費稅）",wins.length?money4(Math.max(...wins)):"—",wins.length?1:0],["最大回撤（已記錄期間）",Number.isFinite(draw)?draw.toFixed(2)+"%":"—",Number.isFinite(draw)?-draw:0],["完整費用／匯率資料之淨損益",net.length?money4(sum(net)):"—",net.length?sum(net):0]].map(x=>metric4(...x)).join("");
  el4("tradeHint").textContent="未扣費稅＝只計入買賣價差；淨損益＝扣除已記錄或估算費稅及適用匯率後。淨損益僅 "+net.length+"/"+r.length+" 筆具有完整費用及匯率（含估算）資料。勝率按平倉紀錄。回撤為資金流調整日快照估計，非逐筆回撤。";
  const monthly={};for(const x of r){const month=dateParse4(x.date).slice(0,7);if(month)monthly[month]=(monthly[month]||0)+(number4(x.pnlTwd)||0);}
  const max=Math.max(1,...Object.values(monthly).map(Math.abs));el4("monthlyPnl").innerHTML=Object.entries(monthly).sort((a,b)=>b[0].localeCompare(a[0])).map(([m,v])=>'<div class="v4-month"><span>'+esc(m)+'</span><div class="bar"><i style="width:'+Math.abs(v)/max*100+'%;background:'+(v>0?"#ff4d4d":v<0?"#00e676":"#94a3b8")+'"></i></div><b class="'+pnlClass4(v)+'">'+money4(v)+'</b></div>').join("")||"尚無交易紀錄";
}
function renderWatch4(){
  const rows=portfolioV4.watchlist.slice(),sort=el4("watchSort").value,change=h=>liveQuotes[h.symbol]>0&&livePrev[h.symbol]>0?(liveQuotes[h.symbol]/livePrev[h.symbol]-1)*100:null,vol=h=>isTwStock(h)?regularLotsStore[qsymOf(h)]?.total??null:marketDetails[h.symbol]?.volume??null;
  rows.sort((a,b)=>sort==="change"?(change(b)??-Infinity)-(change(a)??-Infinity):sort==="volume"?a.market.localeCompare(b.market)||(vol(b)??-1)-(vol(a)??-1):sort==="group"?String(a.group||"").localeCompare(String(b.group||"")):String(a.name||a.qsym).localeCompare(String(b.name||b.qsym)));
  const html=rows.map(h=>'<tr><td>'+esc(h.group||"未分類")+'</td><td>'+esc(h.name||h.qsym)+' · '+esc(h.qsym)+'</td><td title="'+esc(quoteLabel(h.symbol))+'">'+(liveQuotes[h.symbol]>0?liveQuotes[h.symbol].toFixed(2):"—")+' '+esc(compactQuoteStatus(h.symbol)||"")+'</td><td class="'+pnlClass4(change(h))+'">'+(change(h)===null?"—":fmtPct(change(h)))+'</td><td>'+(vol(h)===null?"—":vol(h).toLocaleString()+" "+chartVolumeUnit(h))+'</td><td><button data-watch-chart="'+esc(h.symbol)+'" class="btn-primary">走勢</button> <button data-watch-remove="'+esc(h.symbol)+'">刪除</button></td></tr>').join("")||'<tr><td colspan="6">尚無自選股</td></tr>';
  const node=el4("watchRows");if(node.dataset.html!==html){node.dataset.html=html;node.innerHTML=html;}
}
function renderPortfolio4(){
  if(!el4("portfolioPanel"))return;
  const v=valuation4(),r=portfolioV4.snapshots,last=r.at(-1),today=date4(),day=new Date(today+"T12:00:00+08:00"),monday=new Date(day.getTime()-((day.getUTCDay()+6)%7)*86400000),eq=v.missing||portfolioV4.cashIncomplete?null:v.equity;
  el4("portfolioMetrics").innerHTML=[["估算總資產",money4(eq)],["股票多單市值",money4(v.missing?null:v.long)],["現金及保證金本金",money4(v.cash)],["空單／期貨未實現（未扣費稅）",money4(v.missing?null:v.derivative),v.missing?0:v.derivative],["日損益",money4(periodPnl4(r,today)),periodPnl4(r,today)??0],["本週損益",money4(periodPnl4(r,date4(monday.getTime()))),periodPnl4(r,date4(monday.getTime()))??0],["本月損益",money4(periodPnl4(r,today.slice(0,7)+"-01")),periodPnl4(r,today.slice(0,7)+"-01")??0],["今年損益",money4(periodPnl4(r,today.slice(0,4)+"-01-01")),periodPnl4(r,today.slice(0,4)+"-01-01")??0],["累計淨入金／出金",money4(external4())]].map(x=>metric4(...x)).join("");
  el4("portfolioHint").textContent=(!cashEnabled4()?"尚未設定起始現金，不會產生虛構總資產或歷史績效。":portfolioV4.cashIncomplete?"現金記帳有缺項；核對券商餘額後按現金更正並確認完整。":v.missing?"有 "+v.missing+" 檔缺可靠報價或匯率，暫不計總資產。":"總資產為現金本金＋股票多單市值＋空單／期貨未扣費稅之未實現損益，"+(v.delayed?"含延遲或近期成交價。":"依目前可取得成交價估算。"))+" 期貨保證金、未扣未來平倉費及非台幣現金匯率風險不會自動推估。";
  const period=Number(el4("equityPeriod").value),cut=period?date4(Date.now()-period*86400000):"",shown=r.filter(x=>!cut||x.date>=cut);
  draw4(el4("equityCanvas"),[{color:colors4[0],points:shown.map(x=>({time:x.ts,value:x.equity}))}]);
  el4("equityCaption").textContent=r.length?"自 "+r[0].date+" 開始，每日最後一次有效快照；僅開網頁時更新。最近 "+last.date+(last.delayed?"（含延遲報價）":"")+"，日週月年損益扣除外部金流，沒有比較基準則留空。":"尚無資產快照，請先啟用追蹤。";
  renderAllocation4(v);renderTrade4();renderWatch4();if(benchmarkData)renderBenchmark4();
  const types={deposit:"入金",withdraw:"出金",dividend:"現金股利",expense:"費用",correction:"現金更正",entry:"開倉／買入",exit:"平倉／賣出"};
  const l=el4("cashLedgerRows");const key=JSON.stringify(portfolioV4.ledger);if(l.dataset.key!==key){l.dataset.key=key;l.innerHTML=portfolioV4.ledger.slice(-100).reverse().map(x=>'<tr><td>'+date4(x.ts)+'</td><td>'+esc(types[x.type]||x.type)+'</td><td>'+money4(x.amount)+'</td><td>'+esc(x.note)+'</td></tr>').join("")||'<tr><td colspan="4">尚無現金紀錄</td></tr>';}
}
function renderBenchmark4(){
  const perf=perf4(portfolioV4.snapshots).filter(x=>Number.isFinite(x.value));
  const maps=benchmarkData.map((d,i)=>new Map((d?.bars||[]).filter(b=>b.close>0).map(b=>[wallClock(i===0?"Asia/Taipei":"America/New_York",new Date(b.time*1000)).date,b.close])));
  const available=maps.map((m,i)=>({m,i})).filter(x=>perf.some(p=>x.m.has(p.date)));
  let base=perf.find(p=>available.length&&available.every(x=>x.m.has(p.date))&&p.value>-100);
  const lines=[];if(base){
    const rows=perf.filter(x=>x.date>=base.date);
    lines.push({color:colors4[0],points:rows.map(x=>({time:Date.parse(x.date+"T00:00:00Z"),value:((1+x.value/100)/(1+base.value/100)-1)*100}))});
    for(const {m,i} of available){const price=m.get(base.date);lines.push({color:colors4[i+1],points:[...m].filter(([date])=>date>=base.date&&date<=rows.at(-1).date).map(([date,close])=>({time:Date.parse(date+"T00:00:00Z"),value:(close/price-1)*100}))});}
  }
  el4("benchmarkCanvas").hidden=false;draw4(el4("benchmarkCanvas"),lines,{percent:true});
  el4("benchmarkStatus").textContent="藍：組合（現金流調整近似）／紅：台灣加權／綠：S&P 500。"+(base?"共同基準日 "+base.date+"。":"沒有共同基準日，暫不繪圖。")+"指數為原幣價格報酬，不含股息及外匯；"+(lines.length<3?"部分基準無共同日期或資料不可用。":"資料可能延遲。");
}
function syncV4Inputs(){
  if(!el4("cashStartForm"))return;
  el4("openingCash").value=portfolioV4.openingCash??"";el4("openingCash").disabled=cashEnabled4();el4("cashStartForm").querySelector('button[type="submit"]').hidden=cashEnabled4();
  el4("editOpeningCash").hidden=!cashEnabled4();el4("resetAssetTracking").hidden=!cashEnabled4();
  for(const input of el4("feeForm").querySelectorAll("input"))input.value=portfolioV4.fees[input.name]??"";
}
function editIndustry4(symbol){const h=holdings.find(x=>x.symbol===symbol);if(!h||!accountLoaded)return;const value=prompt("產業分類（可自行輸入）",h.industry||"");if(value!==null){h.industry=value.trim().slice(0,60);saveAndSync(false,true);}}
window.editIndustry4=editIndustry4;
// 自選股代號查詢：與新增持股共用 Worker lookup API，獨立管理查詢狀態。
function setupWatchLookup4(guard){
  const form=el4("watchForm"),symbol=el4("watchSymbol"),name=el4("watchName"),market=el4("watchMarket"),hint=el4("watchLookupHint"),submit=form.querySelector('button[type="submit"]');
  const initial="輸入台股或美股代號，自動帶入名稱及市場；查不到仍可手動新增。";
  let timer=null,controller=null,seq=0,autoName=false,active=null,last=null,lastCode="";
  const code=()=>symbol.value.trim().toUpperCase();
  const normalize=s=>String(s||"").toUpperCase().replace(/\.(TW|TWO)$/,"");
  function cancel(){clearTimeout(timer);controller?.abort();controller=null;active=null;seq++;}
  function lookup(){
    const q=code();
    if(!q||!(/^[A-Z0-9.^=+-]{1,24}$/.test(q)))return Promise.resolve(null);
    if(active?.code===q&&active.generation===accountGeneration)return active.promise;
    if(last?.code===q&&Date.now()-last.at<(last.hit?300000:12000))return Promise.resolve(last.hit);
    cancel();
    const revision=seq,ctrl=new AbortController(),generation=accountGeneration;controller=ctrl;
    hint.textContent="正在查詢股票名稱…";
    const deadline=setTimeout(()=>ctrl.abort(),6000);
    const promise=(async()=>{
      let hit=null;
      try{
        const res=await fetch(WORKER_URL+"?action=lookup&q="+encodeURIComponent(q),{signal:ctrl.signal});
        if(res.ok){const data=await res.json();
          const matches=Array.isArray(data.matches)?data.matches:[];
          hit=matches.find(m=>m&&["TW","TWO","US"].includes(m.market)&&normalize(m.symbol)===normalize(q)&&(!/\.(TW|TWO)$/.test(q)||m.market===(q.endsWith(".TWO")?"TWO":"TW")))||null;
        }
      }catch{}finally{clearTimeout(deadline);}
      if(revision!==seq||q!==code()||generation!==accountGeneration)return null;
      active=null;controller=null;last={code:q,hit,at:Date.now()};
      if(hit){
        if(!name.value.trim()||autoName){name.value=hit.name||normalize(hit.symbol);autoName=true;}
        market.value=hit.market;
        hint.textContent="已找到："+(hit.name||hit.symbol)+"（"+(hit.market==="TW"?"上市":hit.market==="TWO"?"上櫃":"美股")+"）";
      }else{hint.textContent="暫時查不到此代號，請確認代號或手動選擇市場、輸入名稱。";}
      return hit;
    })();
    active={code:q,promise,generation};
    return promise;
  }
  symbol.addEventListener("input",()=>{
    cancel();const q=code();
    if(q!==lastCode){last=null;if(autoName){name.value="";autoName=false;}lastCode=q;
      if(q.endsWith(".TWO"))market.value="TWO";else if(q.endsWith(".TW")||/^\d{4,6}[A-Z]?$/.test(q))market.value="TW";else if(/^[A-Z]/.test(q))market.value="US";
    }
    if(!q){hint.textContent=initial;return;}
    // 數字台股代號打到四位再查；美股代號停止輸入 600ms 再查。
    if(/^\d{1,3}$/.test(q)){hint.textContent=initial;return;}
    timer=setTimeout(lookup,600);
  });
  symbol.addEventListener("change",()=>{clearTimeout(timer);lookup();});
  name.addEventListener("input",()=>{autoName=false;});
  form.onsubmit=async e=>{
    e.preventDefault();if(!guard()||submit.disabled)return;
    const q=code(),generation=accountGeneration;
    if(!/^[A-Z0-9.^=+-]{1,24}$/.test(q)){alert("請輸入有效股票代號");return;}
    clearTimeout(timer);submit.disabled=true;
    try{
      const hit=await lookup();
      if(q!==code()||generation!==accountGeneration||!accountLoaded)return;
      const m=hit?.market||market.value;
      const qsym=buildSymbol(hit?.symbol||q,m);
      if(!/^[A-Z0-9.^=+-]{1,24}$/.test(qsym)||portfolioV4.watchlist.some(x=>x.qsym===qsym)||portfolioV4.watchlist.length>=40){alert("代號無效、重複或已達40檔");return;}
      portfolioV4.watchlist.push({symbol:"W:"+qsym,qsym,market:m,name:(name.value.trim()||hit?.name||normalize(qsym)).slice(0,60),group:el4("watchGroup").value.trim().slice(0,40),lots:[]});
      cancel();form.reset();last=null;lastCode="";autoName=false;hint.textContent=initial;
      for(const state of Object.values(pollStates))state.next=0;
      await saveAndSync();
    }finally{submit.disabled=false;}
  };
}

function changeOpeningCash42(n){
  if(!cashEnabled4()||!Number.isFinite(n))return false;
  const delta=n-portfolioV4.openingCash;
  portfolioV4.openingCash=n;
  portfolioV4.snapshots=portfolioV4.snapshots.map(r=>({...r,equity:r.equity+delta}));
  return true;
}
function resetTracking42(){
  portfolioV4.openingCash=null;portfolioV4.ledger=[];portfolioV4.snapshots=[];portfolioV4.cashIncomplete=false;
  benchmarkData=null;nextCapture4=0;
}
function setupV4(){
  const guard=()=>{if(accountLoaded)return true;alert("請先成功載入帳號資料。");return false;};
  el4("portfolioSettingsToggle").onclick=()=>{window.location.hash="#/settings";};
  el4("captureSnapshot").onclick=()=>snapshot4(true);
  for(const id of ["equityPeriod","allocationMode","tradePeriod","watchSort"])el4(id).onchange=renderPortfolio4;
  el4("cashStartForm").onsubmit=e=>{e.preventDefault();if(!guard()||cashEnabled4())return;const n=number4(el4("openingCash").value);if(n===null)return;if(!confirm("確認起始現金及保證金本金不含持股市值與未實現損益？"))return;portfolioV4.openingCash=n;syncV4Inputs();saveAndSync(false,true);};
  el4("editOpeningCash").onclick=()=>{if(!guard()||!cashEnabled4())return;
    const raw=prompt("輸入正確的原始起始現金及保證金本金（NTD），不是今天的現金餘額",portfolioV4.openingCash);
    const n=number4(raw);if(n===null)return;const delta=n-portfolioV4.openingCash;if(!delta)return;
    if(!confirm("確定修改原始起始金額？現金及所有已記錄資產快照會同步調整 "+money4(delta)+"；歷史報酬率會重新計算，原本的入出金及交易紀錄不變。實際新增資金請改用入金。"))return;
    changeOpeningCash42(n);syncV4Inputs();saveAndSync(false,true);
  };
  el4("resetAssetTracking").onclick=()=>{if(!guard()||!cashEnabled4())return;
    if(!confirm("重設資產追蹤會永久清除起始現金、現金流水帳（包含入出金／股利／費用）及資產快照。持股、分批、已實現交易、自選股與費率設定仍保留。確定重設？"))return;
    if(prompt("請輸入 RESET 確認清除資產追蹤紀錄")!=="RESET")return;
    resetTracking42();el4("benchmarkCanvas").hidden=true;el4("benchmarkStatus").textContent="";syncV4Inputs();saveAndSync(false,true);
  };
  el4("cashFlowForm").onsubmit=e=>{e.preventDefault();if(!guard()||!cashEnabled4()){alert("請先設定起始現金");return;}const type=el4("cashFlowType").value,n=number4(el4("cashFlowAmount").value);if(n===null||(type!=="correction"&&n<=0)){alert("金額無效");return;}ledger4(type,["withdraw","expense"].includes(type)?-n:n,el4("cashFlowNote").value);if(type==="correction"&&portfolioV4.cashIncomplete&&confirm("是否確認目前現金本金已與券商核對，且所有缺漏均已補齊？"))portfolioV4.cashIncomplete=false;e.target.reset();saveAndSync(false,true);};
  el4("feeForm").onsubmit=e=>{e.preventDefault();if(!guard())return;for(const input of e.target.querySelectorAll("input"))portfolioV4.fees[input.name]=number4(input.value);saveAndSync(false,true);};
  el4("stockDividendBtn").onclick=()=>{if(!guard())return;const code=prompt("請輸入已有多單代號，例如 2330.TW");if(!code)return;const h=holdings.find(x=>!isFut(x)&&dirOf(x)>0&&(x.symbol===code.toUpperCase()||codeOf(x.symbol)===code.toUpperCase()));if(!h){alert("找不到多單");return;}const n=number4(prompt("實際入帳股票股利股數（不是張數）"));if(!(n>0))return;h.lots.push({id:uid(),cost:0,qty:n,date:todayStr(),feeOrig:0,entryRate:h.market==="US"?validFx4():1,feeKind:"實際/填報"});saveAndSync();};
  setupWatchLookup4(guard);
  el4("watchRows").onclick=e=>{const c=e.target.closest("[data-watch-chart]"),d=e.target.closest("[data-watch-remove]");if(c)openChart(c.dataset.watchChart);if(d&&guard()&&confirm("移除自選股？")){portfolioV4.watchlist=portfolioV4.watchlist.filter(x=>x.symbol!==d.dataset.watchRemove);saveAndSync(false,true);}};
  el4("benchmarkBtn").onclick=async()=>{const btn=el4("benchmarkBtn");if(portfolioV4.snapshots.length<2){el4("benchmarkStatus").textContent="至少需要兩個不同日期的有效資產快照。";return;}const gen=accountGeneration;btn.disabled=true;try{const rows=await Promise.all(["^TWII","^GSPC"].map(async symbol=>{try{const p=new URLSearchParams({action:"history",symbol,interval:"1d"}),r=await fetch(WORKER_URL+"?"+p,{signal:AbortSignal.timeout(35000)});return r.ok?await r.json():null;}catch{return null;}}));if(gen===accountGeneration){benchmarkData=rows;renderBenchmark4();}}finally{btn.disabled=false;}};
  for(const [id,key] of [["chartOverlay","overlay"],["chartOsc","osc"]])el4(id).onchange=()=>{
    if(!chartView)return;
    rememberChartPreference44(key,el4(id).value);
    updateChartFromSamples();
  };
  el4("orderToggle").onclick=()=>{el4("orderPanel").hidden=!el4("orderPanel").hidden;updateChartFromSamples();};
}

// ---------- V4 技術分析與五檔 ----------
function longChart4(i){return ["1d","1wk","1mo"].includes(i);}
function step4(i){return ({"1m":60,"5m":300,"15m":900,"30m":1800,"60m":3600})[i]||60;}
function sma4(a,n){let sum=0;return a.map((x,i)=>{sum+=x;if(i>=n)sum-=a[i-n];return i>=n-1?sum/n:null;});}
function ema4(a,n){let v=null,seed=[];return a.map(x=>{if(!Number.isFinite(x))return null;if(v===null){seed.push(x);if(seed.length<n)return null;v=seed.reduce((s,k)=>s+k,0)/n;}else v+=2/(n+1)*(x-v);return v;});}
function indicators4(bars,overlay,osc){
  const a=bars.map(b=>b.close),main=[],sub=[],add=(dest,name,values,color)=>dest.push({name,color,points:values.map((value,i)=>({time:bars[i].time,value}))});
  if(overlay==="ma")[5,10,20,60,120,240].forEach((n,i)=>add(main,"MA"+n,sma4(a,n),colors4[i]));
  if(overlay==="boll"){const mid=sma4(a,20),sd=mid.map((m,i)=>m===null?null:Math.sqrt(a.slice(i-19,i+1).reduce((s,x)=>s+(x-m)**2,0)/20));add(main,"中線",mid,colors4[3]);add(main,"上軌",mid.map((m,i)=>m===null?null:m+sd[i]*2),colors4[0]);add(main,"下軌",mid.map((m,i)=>m===null?null:m-sd[i]*2),colors4[0]);}
  if(osc==="kd"){let k=50,d=50;const ks=[],ds=[];bars.forEach((b,i)=>{if(i<8){ks.push(null);ds.push(null);return;}const rows=bars.slice(i-8,i+1),hi=Math.max(...rows.map(r=>r.high)),lo=Math.min(...rows.map(r=>r.low)),rsv=hi===lo?50:(b.close-lo)/(hi-lo)*100;k=2*k/3+rsv/3;d=2*d/3+k/3;ks.push(k);ds.push(d);});add(sub,"K",ks,colors4[3]);add(sub,"D",ds,colors4[0]);}
  if(osc==="rsi"){let gain=0,loss=0;const values=a.map((x,i)=>{if(!i)return null;const diff=x-a[i-1],g=Math.max(diff,0),l=Math.max(-diff,0);if(i<=14){gain+=g;loss+=l;if(i<14)return null;gain/=14;loss/=14;}else{gain=(gain*13+g)/14;loss=(loss*13+l)/14;}return loss===0?(gain===0?50:100):100-100/(1+gain/loss);});add(sub,"RSI14",values,colors4[4]);}
  if(osc==="macd"){const fast=ema4(a,12),slow=ema4(a,26),dif=fast.map((x,i)=>x===null||slow[i]===null?null:x-slow[i]),signal=ema4(dif,9);add(sub,"DIF",dif,colors4[3]);add(sub,"MACD 訊號",signal,colors4[0]);add(sub,"柱值",dif.map((v,i)=>v===null||signal[i]===null?null:v-signal[i]),colors4[2]);}
  if(osc==="bias")[6,12,24].forEach((n,i)=>{const ma=sma4(a,n);add(sub,"BIAS"+n,ma.map((v,i)=>v===null?null:(a[i]/v-1)*100),colors4[i]);});
  return {main,sub};
}
// Main and oscillator series share one native Lightweight Charts time scale.
// Update existing series instead of recreating them on each quote, so the view does not jump.
function renderIndicatorValues4(v){
  const main=el4("chartMainValues"),panel=el4("indicatorPanel"),sub=el4("indicatorValues");
  main.hidden=el4("chartOverlay").value==="none";panel.hidden=el4("chartOsc").value==="none";
  const osc=el4("chartOsc").value,volumeSelected=osc==="volume";
  if(v.interval==="line"){
    const note="請切換至 K 線週期計算技術指標。";
    main.textContent=main.hidden?"":note;
    if(!volumeSelected){sub.textContent=panel.hidden?"":note;return;}
  }
  const hovered=v.hoverTime!==null&&v.barByTime?.has(v.hoverTime);
  function renderLegend(target,pane,hidden){
    if(hidden){target.textContent="";return;}
    if(pane===0&&v.interval==="line")return;
    if(pane===1&&volumeSelected){
      const t=v.hoverTime;
      const key=t!==null&&v.volumeBucketStep?Math.floor(t/v.volumeBucketStep)*v.volumeBucketStep:t;
      const recent=v.volumeByTime?.size?[...v.volumeByTime.values()].at(-1):null;
      const row=t!==null?v.volumeByTime?.get(key):recent;
      const stamp=t!==null?chartTime(t,v.zone,longChart4(v.interval)):recent?"最近可用量 "+chartTime(recent.time,v.zone,longChart4(v.interval)):"尚無成交量資料";
      target.innerHTML='<span class="chart-indicator-time">'+esc(stamp)+'</span> <span class="chart-indicator-value">'+esc(v.volumeScope||"成交量")+' '+(row?esc(formatChartVolume(row.value,v.volumeUnit)):"—")+'</span>';
      target.title="成交量依原行情來源；日／週／月台股成交量不是整股專用口徑，分時仍只使用一般整股量。缺資料留空，不以零股行情或推估量補值。";
      return;
    }
    const lines=(v.indicatorValues||[]).filter(s=>s.pane===pane).map(s=>{
      const value=hovered?s.byTime.get(v.hoverTime):s.latest;
      const color=/^#[0-9a-f]{6}$/i.test(s.color)?s.color:"#a9b8d0";
      return '<span class="chart-indicator-value" style="color:'+color+'">'+esc(s.name)+' '+(Number.isFinite(value)?value.toFixed(2):"—")+'</span>';
    });
    const stamp=hovered?chartTime(v.hoverTime,v.zone,longChart4(v.interval)):"最新 K 棒";
    target.innerHTML='<span class="chart-indicator-time">'+esc(stamp)+'</span> '+lines.join(" ")+(pane===1?'<span class="chart-indicator-time">'+(v.indicatorSampled?"含輪詢快照（不完整）":"")+'</span>':"");
    target.title="指標依 K 線歷史資料計算；— 代表資料不足。"+(v.indicatorSampled?"含不完整輪詢快照。":"");
  }
  renderLegend(main,0,main.hidden);renderLegend(sub,1,panel.hidden);
}
function renderIndicators4(v,bars,volumeBars=[]){
  const overlay=el4("chartOverlay").value,osc=el4("chartOsc").value,active=overlay!=="none"||osc!=="none",volumeSelected=osc==="volume",showSub=volumeSelected||(v.interval!=="line"&&osc!=="none");
  if(v.volumeSubActive!==volumeSelected){
    v.volumeSubActive=volumeSelected;
    v.volume.applyOptions({visible:!volumeSelected});
    v.volume.priceScale().applyOptions({visible:!volumeSelected});
    v.series.priceScale().applyOptions({scaleMargins:{top:.1,bottom:volumeSelected ? .1 : .25}});
  }
  el4("indicatorPanel").hidden=osc==="none";el4("chartMainValues").hidden=overlay==="none";
  const canvas=el4("chartCanvas"),wasSub=v.chart.panes().length>1;
  canvas.classList.toggle("has-osc",showSub);
  // Resize now that the container changed, before assigning the initial pane height.
  if(wasSub!==showSub)v.chart.resize(canvas.clientWidth,canvas.clientHeight);
  const data=active&&v.interval!=="line"?indicators4(bars,overlay,osc):{main:[],sub:[]};
  const L=window.LightweightCharts,desired=new Set();
  v.indicatorSeries=v.indicatorSeries||new Map();
  v.indicatorValues=[];v.indicatorSampled=bars.some(b=>b.sampled);
  if(volumeSelected){
    // Reuse the already validated volume data, including original unit and unknown intervals.
    const key="1:volume:hist";desired.add(key);
    let series=v.indicatorSeries.get(key);
    if(!series){
      series=v.chart.addSeries(L.HistogramSeries,{title:"",priceScaleId:"right",base:0,color:"#64748b",priceLineVisible:false,lastValueVisible:false,priceFormat:{type:"custom",minMove:1,formatter:value=>formatChartVolume(value,v.volumeUnit)}},1);
      v.indicatorSeries.set(key,series);
      series.priceScale().applyOptions({autoScale:true,scaleMargins:{top:.1,bottom:0}});
    }
    series.applyOptions({title:""});
    series.setData(volumeBars.map(b=>({time:b.time,value:b.value,color:b.color})));
  }
  for(const [pane,items] of [[0,data.main],[1,data.sub]]){
    for(const s of items){
      const histogram=pane===1&&osc==="macd"&&s.name==="柱值";
      const key=pane+":"+s.name+":"+(histogram?"hist":"line");desired.add(key);
      let series=v.indicatorSeries.get(key);
      if(!series){
        series=v.chart.addSeries(histogram?L.HistogramSeries:L.LineSeries,{
          color:s.color,title:pane===0?"":s.name,priceScaleId:"right",priceLineVisible:false,lastValueVisible:false,
          ...(histogram?{base:0}:{lineWidth:1,crosshairMarkerVisible:true}),
          ...(pane===1?{priceFormat:{type:"price",precision:2,minMove:0.01}}:{})
        },pane);
        v.indicatorSeries.set(key,series);
        if(pane===1)series.priceScale().applyOptions({autoScale:true,scaleMargins:{top:.12,bottom:.12}});
      }
      // Whitespace points keep the missing warm-up period blank, not zero or interpolated.
      const points=s.points.map(p=>Number.isFinite(p.value)?{time:p.time,value:p.value,...(histogram?{color:p.value>0?"#ff6767":p.value<0?"#00d99a":"#64748b"}:{})}:{time:p.time});
      series.setData(points);
      v.indicatorValues.push({name:s.name,pane,color:s.color,byTime:new Map(s.points.map(p=>[p.time,p.value])),latest:s.points.at(-1)?.value});
    }
  }
  // Add replacements before removing old ones. This keeps the subpane and its manually resized height.
  for(const [key,series] of v.indicatorSeries)if(!desired.has(key)){v.chart.removeSeries(series);v.indicatorSeries.delete(key);}
  if(showSub&&!wasSub){
    const pane=v.chart.panes()[1];if(pane)pane.setHeight(Math.max(90,Math.round(canvas.clientHeight*.30)));
  }
  renderIndicatorValues4(v);
}
function renderOrder4(h,bars){
  if(el4("orderPanel").hidden)return;const d=marketDetails[h.symbol],p=liveQuotes[h.symbol],prev=livePrev[h.symbol],regular=regularLotsStore[qsymOf(h)];
  const f=x=>Number.isFinite(x)?x.toFixed(2):"—";
  const vol=isTwStock(h)?(regular?regular.total.toLocaleString()+" 張":"—"):d?.volume!=null?d.volume.toLocaleString()+" "+chartVolumeUnit(h):"—";
  el4("chartStats").textContent="開 "+f(d?.open)+"　高 "+f(d?.high)+"　低 "+f(d?.low)+"　現價 "+f(p)+"　振幅 "+(d?.high>0&&d?.low>0&&prev>0?((d.high-d.low)/prev*100).toFixed(2)+"%":"—")+"　累計量 "+vol;
  if(!d?.book?.some(r=>r.bid!==null||r.ask!==null)){el4("orderBook").innerHTML="目前資料來源未提供可用五檔";el4("orderStatus").textContent="不以猜測或成交快照填補委託簿。";return;}
  el4("orderBook").innerHTML='<table class="v4-table"><thead><tr><th>買量</th><th>買價</th><th>賣價</th><th>賣量</th></tr></thead><tbody>'+d.book.map(r=>'<tr><td>'+(r.bidQty??"—")+'</td><td>'+f(r.bid)+'</td><td>'+f(r.ask)+'</td><td>'+(r.askQty??"—")+'</td></tr>').join("")+'</tbody></table>';
  el4("orderStatus").textContent="資料來源回傳之五檔（"+chartVolumeUnit(h)+"），時間 "+(d.time?new Date(d.time).toLocaleString("zh-TW",{timeZone:"Asia/Taipei"}):"未知")+"；可能延遲，非保證即時委託簿。";
}
