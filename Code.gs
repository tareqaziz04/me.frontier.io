/* Frontier transport form: Google Sheets backend.
   Registration and "forgot PIN" both use an OTP sent by email.
   Paste this into Extensions > Apps Script of your Google Sheet, run authorize() once,
   then Deploy > Manage deployments > Edit > New version. */
const TZ = 'Asia/Tokyo';
const OTP_SECONDS = 600;                       // an OTP stays valid for 10 minutes

const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
const hash = (salt, pin) => Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + pin)
  .map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
const ds = v => v instanceof Date ? Utilities.formatDate(v, TZ, 'yyyy-MM-dd') : String(v);
const emailOk = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const mask = e => e.replace(/^(.).*(@.*)$/, '$1***$2');

// Run this once from the editor so Google asks for the permission to send email
function authorize() { MailApp.getRemainingDailyQuota(); }

function doGet() { return out({ ok: true, service: 'frontier-transport' }); }

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return out(handle(JSON.parse(e.postData.contents))); }
  catch (err) { return out({ ok: false, error: String(err.message || err) }); }
  finally { lock.releaseLock(); }
}

// Creates a sheet with a header row the first time it is needed
function sheet(name, headers, textCols) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, sh.getMaxRows(), textCols).setNumberFormat('@');   // keep dates and codes as text
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#151525').setFontColor('#ffffff');
  }
  return sh;
}

// Emails a 6-digit code and remembers it for 10 minutes (one request per minute)
function sendCode(key, email, subject) {
  const cache = CacheService.getScriptCache(), old = cache.get(key);
  if (old && Date.now() - JSON.parse(old).t < 60000) throw new Error('Please wait a minute before asking for another OTP');
  const otp = String(Math.floor(100000 + Math.random() * 900000));
  cache.put(key, JSON.stringify({ otp, email, t: Date.now(), tries: 0 }), OTP_SECONDS);
  MailApp.sendEmail(email, subject, 'Your OTP is ' + otp + '\nIt is valid for 10 minutes.\n\nFrontier 交通費申請書');
}

// Checks a code (and the email it was sent to); five wrong tries cancel it
function checkCode(key, otp, email) {
  const cache = CacheService.getScriptCache(), raw = cache.get(key);
  if (!raw) throw new Error('The OTP has expired, please ask for a new one');
  const o = JSON.parse(raw);
  if (email && o.email !== email) throw new Error('This email does not match the one the OTP was sent to');
  if (String(otp || '').trim() !== o.otp) {
    o.tries++;
    if (o.tries >= 5) cache.remove(key); else cache.put(key, JSON.stringify(o), OTP_SECONDS);
    throw new Error('Wrong OTP');
  }
  cache.remove(key);
  return o;
}

function metaOf(U, row) {
  const u = U.getRange(row, 1, 1, 7).getValues()[0];
  return { ok: true, meta: { name: String(u[0]), st: String(u[4]), y: String(u[5]), m: String(u[6]) } };
}

function handle(r) {
  const U = sheet('Users', ['name', 'salt', 'hash', 'display name', 'station', 'year', 'month', 'created', 'email'], 7);
  const E = sheet('Entries', ['id', 'user', 'date', 'company', 'address', 'from', 'to', 'amount', 'updated'], 7);
  if (!U.getRange(1, 9).getValue()) U.getRange(1, 9).setValue('email').setFontWeight('bold');   // older sheets

  let name = String(r.name || '').trim();
  const pin = String(r.pin || '').trim();
  if (!name) throw new Error('Enter your name');
  if (r.action !== 'forgotOtp' && r.action !== 'resetPin' && pin.length < 4) throw new Error('PIN must be at least 4 digits');

  const users = U.getDataRange().getValues();
  let row = users.findIndex((u, i) => i > 0 && String(u[0]).toLowerCase() === name.toLowerCase()) + 1;   // 0 = not found
  if (row) name = String(users[row - 1][0]);                   // use the name exactly as registered
  const lower = name.toLowerCase();
  const email = String(r.email || '').trim().toLowerCase();
  const station = String(r.station || '').trim();

  // ---- new account: step 1, email an OTP ----
  if (r.action === 'sendOtp') {
    if (row) throw new Error('This name is already registered');
    if (!station) throw new Error('Nearby station is required');
    if (!emailOk(email)) throw new Error('Enter a valid email address');
    sendCode('reg:' + lower, email, 'Your registration code');
    return { ok: true };
  }
  // ---- new account: step 2, check the OTP and create the account ----
  if (r.action === 'register') {
    if (row) throw new Error('This name is already registered');
    if (!station) throw new Error('Nearby station is required');
    checkCode('reg:' + lower, r.otp, email);
    const salt = Utilities.getUuid();
    U.appendRow([name, salt, hash(salt, pin), name, station, '', '', new Date(), email]);
    return metaOf(U, U.getLastRow());
  }
  // ---- forgot PIN: step 1, email an OTP to the address saved at registration ----
  if (r.action === 'forgotOtp') {
    if (!row) throw new Error('No account found with this name');
    const mail = String(users[row - 1][8] || '').trim().toLowerCase();
    if (!mail) throw new Error('This account has no email saved. Please ask the administrator.');
    sendCode('rst:' + lower, mail, 'Your PIN reset code');
    return { ok: true, hint: mask(mail) };
  }
  // ---- forgot PIN: step 2, check the OTP and save the new PIN ----
  if (r.action === 'resetPin') {
    if (!row) throw new Error('No account found with this name');
    const newPin = String(r.newPin || '').trim();
    if (newPin.length < 4) throw new Error('New PIN must be at least 4 digits');
    checkCode('rst:' + lower, r.otp);
    const salt = Utilities.getUuid();
    U.getRange(row, 2, 1, 2).setValues([[salt, hash(salt, newPin)]]);
    return { ok: true };
  }

  // ---- everything else needs name + PIN; each person only ever sees their own rows ----
  if (!row || hash(String(users[row - 1][1]), pin) !== String(users[row - 1][2])) throw new Error('Wrong name or PIN');

  const data = E.getDataRange().getValues();
  const mine = id => data.findIndex((x, i) => i > 0 && String(x[0]) === String(id) && String(x[1]) === name) + 1;
  const put = x => [x.id, name, x.d, x.c, x.ad, x.f, x.t, Number(x.a) || 0, new Date()];

  switch (r.action) {
    case 'upsert': {
      const i = mine(r.entry.id);
      if (i) E.getRange(i, 1, 1, 9).setValues([put(r.entry)]); else E.appendRow(put(r.entry));
      return { ok: true };
    }
    case 'remove': {
      const i = mine(r.id);
      if (i) E.deleteRow(i);
      return { ok: true };
    }
    case 'deleteRange':   // only this person's entries between the two dates (inclusive)
      for (let i = data.length; i >= 2; i--)
        if (String(data[i - 1][1]) === name && ds(data[i - 1][2]) >= r.from && ds(data[i - 1][2]) <= r.to) E.deleteRow(i);
      return { ok: true };
    case 'setMeta':       // station, year, month (the name never changes)
      U.getRange(row, 5, 1, 3).setValues([[r.meta.st || '', r.meta.y || '', r.meta.m || '']]);
      return { ok: true };
    case 'range': {       // entries between two dates (inclusive), read straight from the sheet
      const rows = data.filter((x, i) => i > 0 && String(x[1]) === name && ds(x[2]) >= r.from && ds(x[2]) <= r.to)
        .map(x => ({ id: String(x[0]), d: ds(x[2]), c: String(x[3]), ad: String(x[4]), f: String(x[5]), t: String(x[6]), a: Number(x[7]) || 0 }));
      return { ok: true, rows };
    }
    default:              // login
      return metaOf(U, row);
  }
}
