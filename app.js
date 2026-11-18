/* ===== CONSTANTS AND HELPERS ===== */
const SYNC = !API_URL.includes('PASTE');   // false = local-only mode
const ROWS_PER_PAGE = 30;
const $ = id => document.getElementById(id);

// iPhone / iPad (including iPadOS that reports itself as a Mac)
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// Convert Bengali and Arabic-Indic digits to ASCII digits
const normalizeDigits = s => String(s ?? '')
  .replace(/[\u09E6-\u09EF]/g, c => c.charCodeAt(0) - 0x09E6)
  .replace(/[\u0660-\u0669]/g, c => c.charCodeAt(0) - 0x0660);

const formatYen = n => Number(n || 0).toLocaleString('ja-JP');

const escapeHtml = s => String(s ?? '').replace(/[&<>"]/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'
}[c]));

/* ===== STATE ===== */
// Entries live in the Google Sheet. Only the header details are kept in memory on this phone.
let state = { meta: { name: '', st: '', y: '', m: '' } };
let view = { rows: [], from: '', to: '' };      // result of the last search
let editingId = null;
let downloader = null;

const todayStr = () => {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};
const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const sortedView = () => [...view.rows].sort((a, b) => a.d.localeCompare(b.d));
const show = (id, on) => { $(id).style.display = on ? '' : 'none'; };

/* ===== SUMMARY STRIP (read-only) ===== */
// Name comes from the login, station from registration, month from the pasted message or PDF range
function renderMe() {
  const m = state.meta;
  $('me-name').textContent = m.name;
  $('me-st').textContent = m.st || 'not set';
  $('me-ym').textContent = m.y && m.m ? `${m.y}年${m.m}月分` : '';
  show('me', !!m.name);
}
// Sets the applicant year and month from a yyyy-mm-dd date
function setPeriod(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
  const y = dateStr.slice(0, 4), m = String(+dateStr.slice(5, 7));
  if (state.meta.y === y && state.meta.m === m) return;
  state.meta.y = y; state.meta.m = m;
  renderMe(); queueMeta();
}
$('me-edit').onclick = () => {
  const v = prompt('最寄駅 (Nearby station)', state.meta.st || '');
  const s = v === null ? '' : v.trim();
  if (!s) return;
  state.meta.st = s; renderMe(); queueMeta();
  if (!editingId) $('fr').value = s;
};

/* ===== PASTE CARD (hides after Fill form) ===== */
function setPaste(open) {
  show('pm-body', open);
  $('pm-toggle').textContent = open ? '▲ Hide' : '＋ Paste message';
}
$('pm-toggle').onclick = () => setPaste($('pm-body').style.display === 'none');
$('pm-text').addEventListener('input', renderPreview);
$('pm-clear').onclick = () => { $('pm-text').value = ''; renderPreview(); };

// Copies the checked values into the entry form (it does not save anything)
$('pm-fill').onclick = () => {
  const d = $('pm-date').value, c = $('pm-co').value.trim(), a = $('pm-ad').value.trim();
  if (!d && !c && !a) { $('pm-msg').textContent = 'Nothing found to fill in'; return; }
  if (d) { $('d').value = d; setPeriod(d); }          // year and month follow the message date
  if (c) $('co').value = c;
  if (a) $('ad').value = a;
  setPaste(false);
  $('msg').textContent = 'Form filled ✓ Now add the route and amount';
  $('to').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('to').focus();
};

/* ===== ENTRY FORM ===== */
function clearForm() {
  editingId = null;
  ['co', 'ad', 'fr', 'to', 'am'].forEach(id => $(id).value = '');
  $('cl').style.display = 'none';
  $('sv').textContent = 'Save';
  $('fr').value = state.meta.st || '';
}

$('sv').onclick = () => {
  const entry = {
    id: editingId || String(Date.now()),
    d:  $('d').value,
    c:  $('co').value.trim(),
    ad: $('ad').value.trim(),
    f:  $('fr').value.trim(),
    t:  $('to').value.trim(),
    a:  parseInt(normalizeDigits($('am').value).replace(/[^\d]/g, '')) || 0
  };
  if (!entry.d) { $('msg').textContent = 'Please enter a date'; return; }

  enqueue({ action: 'upsert', entry });
  if (editingId) view.rows = view.rows.map(x => x.id === editingId ? entry : x);
  clearForm(); renderTable();
  $('msg').textContent = 'Saved ✓';
};
$('cl').onclick = clearForm;

// On window because the table buttons use inline onclick handlers
window.deleteEntry = id => {
  const r = view.rows.find(x => x.id === id);
  if (!r || !confirm(`Delete this entry?\n${r.d}  ${r.c}  ${formatYen(r.a)}円`)) return;
  view.rows = view.rows.filter(x => x.id !== id);
  enqueue({ action: 'remove', id });
  renderTable();
};
window.editEntry = id => {
  const r = view.rows.find(x => x.id === id);
  if (!r) return;
  editingId = id;
  $('d').value = r.d; $('co').value = r.c; $('ad').value = r.ad;
  $('fr').value = r.f; $('to').value = r.t; $('am').value = r.a;
  $('cl').style.display = ''; $('sv').textContent = 'Update';
  $('d').scrollIntoView({ behavior: 'smooth', block: 'center' });
};

/* ===== SAVED DATA: pick dates, search, table ===== */
async function search() {
  const from = $('rf').value, to = $('rt').value;
  if (!from || !to || from > to) { $('tmsg').textContent = 'Pick a valid date range'; return; }
  $('tmsg').textContent = 'Loading…';
  try {
    await flush();                                    // send anything still waiting first
    const j = await api('range', { from, to });
    view = { rows: j.rows, from, to };
    $('tmsg').textContent = j.rows.length ? `${j.rows.length} entries found` : 'No entries found for this period';
  } catch (e) { $('tmsg').textContent = 'Error: ' + e.message; }
  renderTable();
  if (view.rows.length) $('tbl').scrollIntoView({ behavior: 'smooth', block: 'start' });   // show the grid right away
}
$('sb').onclick = search;

function renderTable() {
  const rows = sortedView();
  const total = rows.reduce((sum, r) => sum + r.a, 0);
  $('tt').textContent = view.from ? `Total: ${formatYen(total)} 円 (${rows.length} entries)` : '';
  $('ca').style.display = rows.length ? '' : 'none';
  $('ca').textContent = `🗑 Delete these ${rows.length} entries (${view.from} ～ ${view.to})`;

  $('tbl').innerHTML = !view.from ? '' : !rows.length ? '<small style="color:var(--mu)">No entries in this range</small>' :
    `<div class="tw"><table class="dt grid"><thead><tr>
       <th>#</th><th>日付</th><th>会社名 / 現場住所</th><th>区間 / 金額</th><th>Edit</th>
     </tr></thead><tbody>` +
    rows.map((r, i) => `<tr>
      <td class="n">${i + 1}</td>
      <td class="d" title="${escapeHtml(r.d)}">${escapeHtml(r.d.slice(2).replace(/-/g, '/'))}</td>
      <td>${escapeHtml(r.c)}<small>${escapeHtml(r.ad)}</small></td>
      <td>${escapeHtml(r.f)} ～ ${escapeHtml(r.t)}<b class="amt">${formatYen(r.a)}円</b></td>
      <td class="ac"><button class="s" onclick="editEntry('${r.id}')" aria-label="Edit">✎</button> <button class="s" onclick="deleteEntry('${r.id}')" aria-label="Delete">✕</button></td>
    </tr>`).join('') +
    `</tbody><tfoot><tr><td colspan="3">合計 Total</td><td class="a" colspan="2">${formatYen(total)}円</td></tr></tfoot></table></div>`;
}

// Delete only the entries shown in the grid (the searched From–To range), two taps within 4 seconds
let confirmTimer = 0;
$('ca').onclick = () => {
  if (!view.rows.length) return;
  if (!confirmTimer) {
    confirmTimer = setTimeout(() => { confirmTimer = 0; renderTable(); }, 4000);
    $('ca').textContent = `⚠ Sure? Tap again to delete ${view.rows.length} entries`;
    return;
  }
  clearTimeout(confirmTimer); confirmTimer = 0;
  const n = view.rows.length;
  enqueue({ action: 'deleteRange', from: view.from, to: view.to });
  view.rows = []; clearForm(); renderTable();
  $('tmsg').textContent = `${n} entries deleted ✓`;
};

/* ===== PDF PAGE LAYOUT ===== */
// Build the HTML for one A4 page of the claim form
function buildPageHtml(rows, grandTotal, pageTotal, pageIndex, pageCount) {
  let tableRows = '';
  for (let k = 0; k < ROWS_PER_PAGE; k++) {
    const r = rows[k];
    tableRows += `<tr class="${k % 2 ? 'z' : ''}">
      <td class="a">${r ? +r.d.slice(8, 10) : ''}&nbsp;日</td>
      <td>${r ? escapeHtml(r.c) : ''}</td>
      <td>${r ? escapeHtml(r.ad) : ''}</td>
      <td class="m">${r ? escapeHtml(r.f) + ' ～ ' + escapeHtml(r.t) : '～'}</td>
      <td class="a">${r ? formatYen(r.a) : ''} 円</td></tr>`;
  }
  const m = state.meta;
  const pageLabel = pageCount > 1 ? ` (${pageIndex + 1}/${pageCount})` : '';

  return `<div class="pg">
    <div class="t">交通費申請書</div>
    <div class="nm">氏名：${escapeHtml(m.name)}</div>
    <div class="no">最寄駅：${escapeHtml(m.st)}${pageLabel}</div>
    <div class="ym">${escapeHtml(normalizeDigits(m.y))} 年 &nbsp;${escapeHtml(normalizeDigits(m.m))} 月分</div>
    <div class="sk">総計<b>${formatYen(grandTotal)} 円</b></div>
    <table>
      <colgroup><col style="width:8.1%"><col style="width:18.8%"><col style="width:27.9%"><col style="width:33.7%"><col style="width:11.5%"></colgroup>
      <thead><tr><th>日付</th><th>会社名</th><th>現場住所</th><th>区間</th><th>金額</th></tr></thead>
      <tbody>${tableRows}</tbody>
    </table>
    <div class="gt">合計金額<b>${formatYen(pageTotal)} 円</b></div>
    <div class="n" style="top:928px">※記入欄が足りない場合は用紙をコピーして枚数を明記して提出してください。</div>
    <div class="n" style="top:946px">※経費立替金記入欄の承認者は、購入の指示者名を明記してください。</div>
    <div class="ft" style="left:74px">フロンティア株式会社</div>
    <div class="ft" style="left:660px">版 260123</div>
  </div>`;
}

/* ===== AUTO-FILL FROM A PASTED MESSAGE ===== */
const ADDRESS_RE = /[都道府県市区町村郡]/;
const COMPANY_RE = /株式会社|有限会社|合同会社|\(株\)|総業|建設|工業|商事|工務店|電気|設備|土木|産業|建築|工事|興業|組$/;
const SKIP_RE = /さん|お疲れ|お願い|集合|よろしく/;

// Reads a Japanese work message and returns { date, company, address } (empty when not found)
function parseMessage(text) {
  const raw = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const norm = raw.map(l => l.normalize('NFKC'));    // full-width digits and symbols become plain ones
  const result = { date: '', company: '', address: '' };

  // Address: a line with a place-name character plus a number, e.g. 武蔵野市吉祥寺本町3-12-4
  const ai = norm.findIndex(l => ADDRESS_RE.test(l) && /\d|丁目|番地/.test(l) && !SKIP_RE.test(l));
  if (ai >= 0) result.address = norm[ai].replace(/^(現場住所|住所|現場)\s*[:：]?\s*/, '');

  // Date: "11/16" or "11月16日" (a hyphen is ignored so 3-12-4 is never read as a date)
  for (let i = 0; i < norm.length && !result.date; i++) {
    if (i === ai) continue;
    const m = norm[i].match(/(?:(\d{4})\s*[年\/.]\s*)?(\d{1,2})\s*[\/.月]\s*(\d{1,2})\s*日?/);
    if (!m) continue;
    const mo = +m[2], d = +m[3];
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      result.date = `${m[1] || new Date().getFullYear()}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // Company: a line with a company word, otherwise the line just above the address
  const looksDate = l => /\d{1,2}\s*[\/.月]\s*\d/.test(l);
  let ci = norm.findIndex((l, i) => i !== ai && COMPANY_RE.test(l) && !SKIP_RE.test(l) && !looksDate(l));
  if (ci < 0 && ai > 0 && !SKIP_RE.test(norm[ai - 1]) && !looksDate(norm[ai - 1])) ci = ai - 1;
  if (ci >= 0) result.company = raw[ci];
  return result;
}

const PM_FIELDS = [['date', 'date'], ['co', 'company'], ['ad', 'address']];

function renderPreview() {
  const text = $('pm-text').value.trim();
  $('pm-prev').style.display = text ? '' : 'none';
  $('pm-msg').textContent = '';
  if (!text) return;
  const found = parseMessage(text);
  PM_FIELDS.forEach(([id, key]) => {
    $('pm-' + id).value = found[key];
    $('pm-c-' + id).textContent = found[key] ? 'Found' : 'Empty';
    $('pm-c-' + id).className = 'chip ' + (found[key] ? 'ok' : 'no');
  });
}

/* ===== SAVING FILES ON iPHONE ===== */
// Opens the iOS share sheet (Save to Files, AirDrop, LINE, Mail...) from a fresh tap
async function shareFile(filename, blob) {
  const file = new File([blob], filename, { type: blob.type });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] });
    } else {
      window.open(URL.createObjectURL(blob), '_blank');   // fallback: open in viewer
    }
  } catch (e) {
    if (e && e.name !== 'AbortError') $('tmsg').textContent = 'Error: ' + (e.message || e);
  }
}

// Shows a button because Safari only allows sharing right after a tap
function offerShare(filename, blob, text) {
  $('tmsg').innerHTML = '';
  const label = document.createElement('div');
  label.textContent = text;
  const btn = document.createElement('button');
  btn.textContent = '⬆ Save / Share PDF';
  btn.style.cssText = 'margin-top:8px;width:100%';
  btn.onclick = () => shareFile(filename, blob);
  $('tmsg').append(label, btn);
}

/* ===== PDF (every entry between From and To) ===== */
async function generatePdf() {
  const from = $('rf').value, to = $('rt').value;
  if (!from || !to || from > to) { $('tmsg').textContent = 'Pick a valid date range'; return; }
  setPeriod(from);                 // the PDF header shows the month of the From date
  $('pd').disabled = true;
  $('tmsg').textContent = 'Loading data…';
  try {
    await flush();
    const j = await api('range', { from, to });          // always read fresh from Google Sheets
    view = { rows: j.rows, from, to }; renderTable();
    const rows = sortedView();
    if (!rows.length) { $('tmsg').textContent = `No entries between ${from} and ${to}`; $('pd').disabled = false; return; }

    $('tmsg').textContent = 'Generating PDF…';
    const grandTotal = rows.reduce((sum, r) => sum + r.a, 0);
    const pageCount = Math.ceil(rows.length / ROWS_PER_PAGE);
    const pdf = new jspdf.jsPDF({ unit: 'mm', format: 'a4' });

    for (let i = 0; i < pageCount; i++) {
      const chunk = rows.slice(i * ROWS_PER_PAGE, (i + 1) * ROWS_PER_PAGE);
      const pageTotal = chunk.reduce((sum, r) => sum + r.a, 0);
      $('stage').innerHTML = buildPageHtml(chunk, grandTotal, pageTotal, i, pageCount);
      const canvas = await html2canvas($('stage').firstChild, { scale: 2, backgroundColor: '#fff' });
      if (i) pdf.addPage();
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, 210, 297);
    }
    $('stage').innerHTML = '';

    const filename = `交通費申請書_${from}_${to}.pdf`;
    if (downloader) {
      await downloader.save({ filename, data: pdf.output('arraybuffer') });
      $('tmsg').textContent = 'PDF ready ✓';
    } else if (IS_IOS) {
      offerShare(filename, pdf.output('blob'), 'PDF ready ✓');
    } else {
      pdf.save(filename);
      $('tmsg').textContent = 'PDF ready ✓';
    }
  } catch (e) {
    $('tmsg').textContent = e && e.code === 'declined' ? 'Download cancelled' : 'Error: ' + (e && e.message || e);
  }
  $('pd').disabled = false;
}
$('pd').onclick = generatePdf;

/* ===== QUICK DATE RANGES ===== */
function quickRange(kind) {
  const n = new Date(), y = n.getFullYear(), mo = n.getMonth();
  let from = iso(new Date(y, mo, 1)), to = iso(n);
  if (kind === 'last') { from = iso(new Date(y, mo - 1, 1)); to = iso(new Date(y, mo, 0)); }
  if (kind === '3m') from = iso(new Date(y, mo - 2, 1));
  if (kind === 'year') from = iso(new Date(y, 0, 1));
  $('rf').value = from; $('rt').value = to;
  search();
}
document.querySelectorAll('[data-rng]').forEach(b => { b.onclick = () => quickRange(b.dataset.rng); });

/* ===== GOOGLE SHEETS SYNC ===== */
let cred = null;                  // { name, pin } of the signed-in person
let flushing = false, metaTimer = 0;
const qKey = () => 'tf_queue_' + (cred ? cred.name : '');
const getQ = () => { try { return JSON.parse(localStorage.getItem(qKey()) || '[]'); } catch (e) { return []; } };
const setQ = q => { try { localStorage.setItem(qKey(), JSON.stringify(q)); } catch (e) {} };

function setSync(text, bad) {
  $('sync').textContent = text;
  $('sync').style.color = bad ? 'var(--dg)' : 'var(--mu)';
}

// One request to the Google Apps Script web app (plain-text body avoids CORS preflight)
async function api(action, extra = {}) {
  const res = await fetch(API_URL, {
    method: 'POST',
    body: JSON.stringify({ ...extra, action, name: cred.name, pin: cred.pin })
  });
  const j = await res.json();
  if (!j.ok) throw new Error(j.error || 'Server error');
  return j;
}

// Changes wait in a small local queue until Google Sheets has received them
function enqueue(op) {
  const q = getQ(); q.push({ ...op, k: Date.now() + Math.random() }); setQ(q);
  flush();
}
function queueMeta() {
  if (!cred) return;
  const q = getQ().filter(o => o.action !== 'setMeta');   // only the latest header values matter
  q.push({ action: 'setMeta', meta: state.meta, k: Date.now() + Math.random() }); setQ(q);
  clearTimeout(metaTimer); metaTimer = setTimeout(flush, 1200);
}
async function flush() {
  if (flushing || !cred) return;
  flushing = true;
  try {
    let q = getQ();
    while (q.length) {
      await api(q[0].action, q[0]);
      const sent = q[0].k;
      q = getQ().filter(o => o.k !== sent); setQ(q);
    }
    setSync('☁ Synced with Google Sheets');
  } catch (e) {
    setSync('⚠ Not sent yet, will retry (' + e.message + ')', true);
  }
  flushing = false;
}

/* ===== AUTO LOGOUT AFTER 15 MINUTES WITHOUT USE ===== */
const IDLE_MS = 15 * 60 * 1000;
let idleTimer = 0, lastSaved = 0;
function touch() {
  if (!cred) return;
  const now = Date.now();
  if (now - lastSaved > 5000) { lastSaved = now; try { localStorage.setItem('tf_last', String(now)); } catch (e) {} }
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => logout('Signed out after 15 minutes of inactivity'), IDLE_MS);
}
['click', 'keydown', 'touchstart', 'input', 'scroll'].forEach(ev =>
  document.addEventListener(ev, touch, { passive: true, capture: true }));
// A phone may freeze timers in the background, so check again when the app comes back
document.addEventListener('visibilitychange', () => {
  if (cred && !document.hidden && Date.now() - Number(localStorage.getItem('tf_last') || 0) > IDLE_MS)
    logout('Signed out after 15 minutes of inactivity');
});

/* ===== LOGIN, CREATE ACCOUNT, FORGOT PIN ===== */
let mode = 'in', step = 0;      // mode: in | reg | forgot, step 0 = first screen, 1 = OTP typed

function lgMsg(text, ok) {
  $('lg-msg').textContent = text || '';
  $('lg-msg').style.color = ok ? 'var(--ok)' : 'var(--dg)';
}

function setMode(m) {
  mode = m; step = 0;
  show('lg-reg', m === 'reg');
  show('lg-otpbox', false); show('lg-newbox', false);
  show('lg-pinbox', m !== 'forgot');
  show('lg-remrow', m === 'in');
  show('lg-forgot', m === 'in');
  $('lg-title').textContent = { in: 'Login', reg: 'Create account', forgot: 'Reset PIN' }[m];
  $('lg-pinlbl').textContent = m === 'reg' ? 'Choose a PIN (your password, 4+ digits)' : 'PIN (your password, 4+ digits)';
  $('lg-pin').autocomplete = m === 'reg' ? 'new-password' : 'current-password';
  $('lg-go').textContent = m === 'in' ? 'Login' : 'Send OTP';
  $('lg-mode').textContent = m === 'in' ? 'New user? Create account' : 'Back to login';
  lgMsg('');
}

// Fill the form with the name and PIN saved by "Remember me"
function prefill() {
  let r = null;
  try { r = JSON.parse(localStorage.getItem('tf_rem') || 'null'); } catch (e) {}
  $('lg-name').value = r ? r.name : '';
  $('lg-pin').value = r ? r.pin : '';
  $('lg-rem').checked = !!r;
}
function showLogin(msg) { prefill(); $('login').style.display = 'flex'; lgMsg(msg); }

function applyServer(j) {
  state = { meta: { st: '', y: '', m: '', ...j.meta } };
  state.meta.name = (j.meta && j.meta.name) || cred.name;
  cred.name = state.meta.name;
  const t = todayStr();
  if (!state.meta.y) { state.meta.y = t.slice(0, 4); state.meta.m = String(+t.slice(5, 7)); }
  view = { rows: [], from: '', to: '' };
  $('rf').value = t.slice(0, 8) + '01'; $('rt').value = t; $('d').value = t;
  clearForm(); renderTable(); renderMe(); setPaste(true);
  show('login', false);
  $('who').textContent = cred.name;

  localStorage.setItem('tf_cred', JSON.stringify(cred));          // lets the app resume within 15 minutes
  if (mode === 'in') {                                            // "Remember me": only on this device
    if ($('lg-rem').checked) localStorage.setItem('tf_rem', JSON.stringify({ name: cred.name, pin: cred.pin }));
    else localStorage.removeItem('tf_rem');
  }
  lastSaved = 0; touch();
  setSync('☁ Connected to Google Sheets');
}

$('lg-mode').onclick = () => setMode(mode === 'in' ? 'reg' : 'in');
$('lg-forgot').onclick = () => setMode('forgot');
$('lg-eye').onclick = () => { $('lg-pin').type = $('lg-pin').type === 'password' ? 'text' : 'password'; };

$('lg-go').onclick = async () => {
  const name = $('lg-name').value.trim(), pin = $('lg-pin').value.trim();
  const email = $('lg-mail').value.trim(), station = $('lg-station').value.trim(), otp = $('lg-otp').value.trim();
  if (!name) { lgMsg('Enter your name'); return; }
  if (mode !== 'forgot' && pin.length < 4) { lgMsg('PIN must be at least 4 digits'); return; }
  if (mode === 'reg' && !station) { lgMsg('Nearby station is required'); return; }
  if (mode === 'reg' && !email) { lgMsg('Enter your email address'); return; }
  if (step === 1 && otp.length < 6) { lgMsg('Enter the 6-digit OTP from your email'); return; }
  if (mode === 'forgot' && step === 1 && $('lg-newpin').value.trim().length < 4) { lgMsg('New PIN must be at least 4 digits'); return; }

  cred = { name, pin };
  $('lg-go').disabled = true; lgMsg('Please wait…', true);
  try {
    if (mode === 'in') {
      await flush();
      applyServer(await api('login'));
    } else if (mode === 'reg') {
      if (step === 0) {
        await api('sendOtp', { email, station });
        step = 1; show('lg-otpbox', true); $('lg-go').textContent = 'Verify and create account';
        lgMsg('OTP sent to your email (valid for 10 minutes).', true); $('lg-otp').focus();
      } else {
        applyServer(await api('register', { email, station, otp }));
      }
    } else {                                                       // forgot PIN
      if (step === 0) {
        const j = await api('forgotOtp');
        step = 1; show('lg-otpbox', true); show('lg-newbox', true); $('lg-go').textContent = 'Save new PIN';
        lgMsg(`OTP sent to ${j.hint} (valid for 10 minutes).`, true); $('lg-otp').focus();
      } else {
        const newPin = $('lg-newpin').value.trim();
        await api('resetPin', { otp, newPin });
        setMode('in');
        $('lg-pin').value = newPin; $('lg-otp').value = ''; $('lg-newpin').value = '';
        lgMsg('PIN changed ✓ Tap Login to continue.', true);
      }
    }
  } catch (e) { cred = null; lgMsg(e.message); }
  $('lg-go').disabled = false;
};

async function logout(msg) {
  if (cred) { try { await flush(); } catch (e) {} }
  clearTimeout(idleTimer);
  localStorage.removeItem('tf_cred'); cred = null; editingId = null;
  state = { meta: { name: '', st: '', y: '', m: '' } };
  view = { rows: [], from: '', to: '' };
  ['co', 'ad', 'fr', 'to', 'am', 'pm-text', 'lg-otp', 'lg-newpin'].forEach(id => { $(id).value = ''; });
  show('pm-prev', false); show('me', false);
  ['me-name', 'me-st', 'me-ym'].forEach(id => { $(id).textContent = ''; });
  $('sync').textContent = ''; $('tmsg').textContent = ''; $('msg').textContent = ''; $('who').textContent = '';
  renderTable(); setMode('in'); showLogin(msg);
}
$('lo').onclick = () => logout();

async function initAuth() {
  setMode('in');
  if (!SYNC) { showLogin('Google Sheets is not connected: set API_URL in config.js'); return; }
  window.addEventListener('online', flush);
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('tf_cred') || 'null'); } catch (e) {}
  const fresh = Date.now() - Number(localStorage.getItem('tf_last') || 0) <= IDLE_MS;
  if (!saved || !fresh) {
    localStorage.removeItem('tf_cred');
    showLogin(saved ? 'Signed out after 15 minutes of inactivity' : '');
    return;
  }
  cred = saved;
  try { await flush(); applyServer(await api('login')); }
  catch (e) { cred = null; showLogin(e.message); }
}

/* ===== STARTUP ===== */
renderTable();
initAuth();

// Use the host's download service when available (optional)
(async () => {
  try { downloader = await claude.use('downloads'); } catch (e) { /* plain browser: normal downloads */ }
})();

// Offline support when installed on a phone (needs https hosting)
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* app still works without it */ });
}
