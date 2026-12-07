/**
 * MJ Hub credential formatter
 * tabs, space FB, colon, pipe IG/TikTok, VPN, slash WA, JSON keys
 */

function clean(s) {
  return String(s ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
}
function stripQuotes(s) {
  return clean(s).replace(/^(['"])([\s\S]*)\1$/, '$2').trim();
}
function isEmail(s) {
  const t = clean(s);
  if (!t || /=/.test(t)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t);
}
function isUrl(s) {
  return /^(?:https?|ftp):\/\/\S+/i.test(clean(s));
}
function isLikely2FA(s) {
  const t = String(s || '').trim();
  if (!t || t.length < 8) return false;
  if (/@/.test(t) || /^https?:\/\//i.test(t)) return false;
  const compact = t.replace(/\s+/g, '');
  if (/^[A-Z2-7]{8,64}$/.test(compact)) return true;
  if (/^[A-Z0-9]{16,64}$/.test(compact) && compact === compact.toUpperCase()) return true;
  if (/^[A-Z0-9]{3,5}(?:\s+[A-Z0-9]{3,5}){1,6}$/.test(t) && t === t.toUpperCase()) return true;
  return false;
}
function isLikelyUsername(s) {
  const t = String(s || '').trim();
  if (!t || isEmail(t) || isUrl(t) || isLikely2FA(t)) return false;
  if (/^[a-z0-9][a-z0-9._-]{2,64}$/i.test(t) && /[-_]/.test(t)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9._]{2,40}$/.test(t) && !/^[A-Z0-9]+$/.test(t)) return true;
  return false;
}

function mapToken(p) {
  const u = String(p || '').toUpperCase().replace(/[\s\-–]+/g, ' ').replace(/[:]+$/g, '').trim();
  if (/^(USER NAME|USERNAME|USER|LOGIN|UID|USER ID|USERID|ID|ACCOUNT|SCREEN NAME)$/.test(u)) return 'username';
  if (/^(PASS WORD|PASSWORD|PASS|PWD|LOGIN PASSWORD)$/.test(u)) return 'password';
  if (/^(EMAIL PASS(WORD)?|MAIL PASS(WORD)?|INBOX PASSWORD)$/.test(u)) return 'email_password';
  if (/^(E[\s\-–]*MAIL|MAIL|EMAIL|EMAIL ADDRESS|E-?MAIL)$/.test(u)) return 'email';
  if (/^(ACTIVATION\s*CODE|ACTIVATE\s*CODE|ACTIVATION)$/.test(u)) return 'activation_code';
  if (/^(2 FA|2FA|TOKEN|COOKIE|AUTH TOKEN|SECRET|OTP SECRET|TOTP)$/.test(u)) return 'token';
  if (/^(PHONE|MOBILE|NUMBER|PHONE NUMBER|TEL)$/.test(u)) return 'phone';
  if (/^(LOCATION|LOC|AREA|REGION|CITY|STATE)$/.test(u)) return 'location';
  if (/^(2FA URL|2 FA URL|2FA LINK|AUTHENTICATOR URL|AUTHENTICATOR LINK)$/.test(u)) return 'twofa_url';
  if (/^(PAGE LINK|PAGE URL|FB PAGE|FACEBOOK PAGE)$/.test(u)) return 'page_url';
  if (/^(PROFILE URL|PROFILE LINK|ACCOUNT URL|ACCOUNT LINK|FACEBOOK LINK|FB LINK)$/.test(u)) return 'profile_url';
  if (/^(LINK|URL|LOGIN URL|LOGIN LINK|WEBSITE|SITE|ACCESS LINK)$/.test(u)) return 'link';
  return null;
}

function fieldsToText(f) {
  const lines = [];
  const isFbUid = f.username && /^\d{10,}$/.test(String(f.username));
  let recovery = f.recovery_email || null;
  let cookies = f.cookies || null;
  const otherExtra = [];
  if (f.extra) {
    const bits = String(f.extra).split(/\n+|\s*\|\s*/).map((x) => x.trim()).filter(Boolean);
    for (const b of bits) {
      if (/^Recovery Email:\s*/i.test(b)) recovery = recovery || b.replace(/^Recovery Email:\s*/i, '').trim();
      else if (/^Cookies:\s*/i.test(b)) cookies = cookies || b.replace(/^Cookies:\s*/i, '').trim();
      else if (/c_user=|xs=|datr=|fr=/i.test(b) && !cookies) cookies = b;
      else otherExtra.push(b);
    }
  }
  if (isFbUid) {
    lines.push('UID: ' + f.username);
    if (f.password) lines.push('Password: ' + f.password);
    if (f.token) lines.push('2FA / Token: ' + f.token);
    if (f.email) lines.push('Email: ' + f.email);
    if (f.email_password && f.email_password !== f.password) lines.push('Email Password: ' + f.email_password);
    if (recovery) lines.push('Recovery Email: ' + recovery);
    if (cookies) lines.push('Cookies: ' + cookies);
  } else {
    if (f.email) lines.push('Email: ' + f.email);
    if (f.password) lines.push('Password: ' + f.password);
    if (f.email_password && f.email_password !== f.password) lines.push('Email Password: ' + f.email_password);
    if (f.username) lines.push('Username: ' + f.username);
    if (f.token) {
      if (!f.email && !f.password && !f.username && !f.phone) lines.push('Access Code: ' + f.token);
      else lines.push('2FA / Token: ' + f.token);
    }
    if (recovery) lines.push('Recovery Email: ' + recovery);
    if (cookies) lines.push('Cookies: ' + cookies);
  }
  if (f.phone) lines.push('Number: ' + f.phone);
  if (f.year) lines.push('Year: ' + f.year);
  if (f.activation_code) lines.push('Activation Code: ' + f.activation_code);
  if (f.location) lines.push('Location: ' + f.location);
  if (f.twofa_url) lines.push('2FA URL: ' + f.twofa_url);
  if (f.plan) lines.push('Plan: ' + f.plan);
  if (f.expire_date) lines.push('Expire Date: ' + f.expire_date);
  if (f.days_left) lines.push('Days Left: ' + f.days_left);
  if (f.profile_url) {
    if (/facebook\.com/i.test(f.profile_url)) lines.push('Facebook Link: ' + f.profile_url);
    else lines.push('Profile URL: ' + f.profile_url);
  }
  if (f.page_url) lines.push('Page Link: ' + f.page_url);
  if (f.link) {
    if (/facebook\.com/i.test(f.link) && !f.profile_url) lines.push('Facebook Link: ' + f.link);
    else if (!/facebook\.com/i.test(f.link)) lines.push('Login URL: ' + f.link);
    else if (f.profile_url && f.link !== f.profile_url) lines.push('Page Link: ' + f.link);
  }
  if (otherExtra.length) {
    for (const b of otherExtra) {
      if (/^(Country|Registered|Account ID|Supplier ID|Expires|Days Left|Status):/i.test(b)) lines.push(b);
      else lines.push(/^Extra:/i.test(b) ? b : 'Extra: ' + b);
    }
  }
  return lines.join('\n');
}

function parseTabDelimited(text) {
  if (!text.includes('\t')) return null;
  let parts = text.split('\t').map((p) => clean(p));
  if (parts[0]) parts[0] = parts[0].replace(/^\d+\.\s+/, '');
  parts = parts.filter((p, i, arr) => p || i < arr.length - 1);
  if (parts.length < 2) return null;
  const fields = {};
  const extras = [];
  let i = 0;
  let labeledCount = 0;
  while (i < parts.length) {
    const key = mapToken(parts[i]);
    if (key && i + 1 < parts.length) {
      const val = parts[i + 1];
      if (val && !/^[:\-–]*$/.test(val) && !mapToken(val)) {
        if (!fields[key]) fields[key] = val.replace(/\n+/g, ', ').trim();
        labeledCount++;
        i += 2;
        continue;
      }
    }
    const value = parts[i];
    if (!value) { i++; continue; }
    if (isUrl(value) && /facebook\.com|instagram\.com|tiktok\.com/i.test(value)) {
      if (!fields.profile_url) fields.profile_url = value;
      else if (!fields.page_url) fields.page_url = value;
      else if (!fields.link) fields.link = value;
      else extras.push(value);
    } else if (isUrl(value) && /2fa\.live/i.test(value)) {
      if (!fields.twofa_url) fields.twofa_url = value;
      else extras.push(value);
    } else if (isUrl(value) && !fields.link) fields.link = value;
    else if (isEmail(value) && !fields.email) fields.email = value;
    else if (isLikely2FA(value) && !fields.token) fields.token = value;
    else {
      const vClean = String(value).replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
      if (!fields.phone && (/^\+?\d[\d\s().-]{8,}\d$/.test(vClean) || /^\(\d{3}\)/.test(vClean))) fields.phone = vClean;
      else if (!fields.year && /^(19|20)\d{2}$/.test(vClean)) fields.year = vClean;
      else if (!fields.token && /^[a-z0-9]{4}(?:\s+[a-z0-9]{4}){3,}$/i.test(vClean)) fields.token = vClean;
      else extras.push(value);
    }
    i += 1;
  }
  if (labeledCount === 0 && extras.length >= 2) {
    const a = extras.shift();
    const b = extras.shift();
    if (isEmail(a)) { fields.email = a; fields.password = b; }
    else { fields.username = a; fields.password = b; }
    while (extras.length) {
      const x = extras[0];
      const xClean = String(x).replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
      if (!fields.token && (isLikely2FA(xClean) || /^[a-z0-9]{4}(?:\s+[a-z0-9]{4}){3,}$/i.test(xClean))) {
        fields.token = xClean; extras.shift(); continue;
      }
      if (!fields.phone && (/^\+?\d[\d\s().-]{8,}\d$/.test(xClean) || /^\(\d{3}\)/.test(xClean))) {
        fields.phone = xClean; extras.shift(); continue;
      }
      if (!fields.year && /^(19|20)\d{2}$/.test(xClean)) {
        fields.year = xClean; extras.shift(); continue;
      }
      break;
    }
    if (extras.length && !fields.token) {
      const maybe2fa = extras.join(' ');
      if (isLikely2FA(maybe2fa) || /^[A-Z0-9 ]{8,}$/i.test(maybe2fa)) {
        fields.token = maybe2fa; extras.length = 0;
      }
    }
  }
  if ((fields.email || fields.username) && !fields.password && extras.length) fields.password = extras.shift();
  if (extras.length) fields.extra = extras.join(' | ');
  if (fields.username || fields.password || fields.email || fields.token || fields.phone || fields.activation_code) return fields;
  return null;
}

function parseSpaceSeparated(text) {
  const t = clean(text).replace(/^\d+\.\s+/, '');
  if (!t || t.includes('\t')) return null;
  const urls = [];
  const protectedText = t.replace(/https?:\/\/\S+/gi, (m) => {
    urls.push(m);
    return `__URL${urls.length - 1}__`;
  });
  const tokens = protectedText.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;
  const fields = {};
  const rest = [];
  for (const tok of tokens) {
    if (/^__URL(\d+)__$/.test(tok)) {
      const u = urls[Number(RegExp.$1)];
      if (/facebook\.com|instagram\.com|tiktok\.com/i.test(u)) {
        if (!fields.profile_url) fields.profile_url = u;
        else if (!fields.page_url) fields.page_url = u;
        else if (!fields.link) fields.link = u;
      } else if (/2fa\.live/i.test(u)) {
        if (!fields.twofa_url) fields.twofa_url = u;
      } else if (!fields.link) fields.link = u;
      else rest.push(u);
      continue;
    }
    if (isEmail(tok) && !fields.email) fields.email = tok;
    else if (!fields.password && fields.email) fields.password = tok;
    else if (!fields.username && !fields.email && !isLikely2FA(tok)) fields.username = tok;
    else rest.push(tok);
  }
  if (rest.length) {
    const twoFaParts = [];
    const other = [];
    for (const r of rest) {
      if (/^[A-Z0-9]{3,8}$/.test(r) && r === r.toUpperCase()) twoFaParts.push(r);
      else if (isLikely2FA(r) && !fields.token) fields.token = r;
      else other.push(r);
    }
    if (twoFaParts.length >= 2 && !fields.token) fields.token = twoFaParts.join(' ');
    else if (twoFaParts.length === 1 && !fields.token) fields.token = twoFaParts[0];
    else if (twoFaParts.length && fields.token) other.push(...twoFaParts);
    if (!fields.password && fields.username && other.length) fields.password = other.shift();
    if (other.length) fields.extra = other.join(' | ');
  }
  if (fields.email && !fields.password && tokens.length === 2 && !isUrl(tokens[1])) fields.password = tokens[1];
  if (fields.email || fields.username || fields.password || fields.token) return fields;
  return null;
}

function parseColonSeparated(text) {
  const t = clean(text);
  if (!t.includes(':') || t.includes('\t')) return null;
  if (/^https?:\/\//i.test(t)) return null;
  const urls = [];
  const protectedText = t.replace(/https?:\/\/[^\s|:]+/gi, (m) => {
    urls.push(m);
    return `__URL${urls.length - 1}__`;
  });
  const parts = protectedText.split(':').map((p) =>
    stripQuotes(p.replace(/__URL(\d+)__/g, (_, i) => urls[Number(i)] || ''))
  ).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const fields = {};
  const isPhone = (s) => {
    const x = String(s || '').replace(/[\s()-]/g, '');
    return /^\+?\d{10,15}$/.test(x);
  };
  const isUid = (s) => /^\d{10,20}$/.test(String(s || '').trim());
  const isSpace2FA = (s) => {
    const x = String(s || '').trim();
    if (!x) return false;
    if (/^[A-Z0-9]{3,5}(?:\s+[A-Z0-9]{3,5}){1,10}$/i.test(x)) return true;
    return isLikely2FA(x);
  };
  if (isPhone(parts[0])) {
    fields.phone = parts[0];
    fields.password = parts[1];
    const mid = parts.slice(2);
    if (mid.length && isUid(mid[mid.length - 1])) fields.username = mid.pop();
    if (mid.length) fields.token = mid.join(' ').replace(/\s+/g, ' ').trim();
    return fields;
  }
  if (isEmail(parts[0])) {
    fields.email = parts[0];
    fields.password = parts[1];
    if (parts.length >= 4 && isEmail(parts[2]) && parts[2].toLowerCase() === parts[0].toLowerCase()) {
      if (parts[3] && parts[3] !== parts[1]) fields.email_password = parts[3];
      return fields;
    }
    if (parts.length === 3 && isEmail(parts[2]) && parts[2].toLowerCase() === parts[0].toLowerCase()) return fields;
    const rest = parts.slice(2);
    const urlsFound = [];
    const tokens = [];
    const extras = [];
    for (const p of rest) {
      if (isUrl(p) || /facebook\.com|instagram\.com/i.test(p)) urlsFound.push(p);
      else if (isUid(p)) {
        if (!fields.username) fields.username = p;
        else extras.push(p);
      } else if (isLikelyUsername(p) && !fields.username && !isSpace2FA(p)) fields.username = p;
      else if (isSpace2FA(p) || isLikely2FA(p)) tokens.push(p);
      else if (/^[A-Za-z0-9+/=_-]{40,}$/.test(p) || /"domain"\s*:/.test(p)) extras.push('Cookies: ' + p.slice(0, 100) + (p.length > 100 ? '…' : ''));
      else if (/^[A-Z0-9]{2,5}(?:\s+[A-Z0-9]{2,5})+$/i.test(p)) tokens.push(p);
      else extras.push(p);
    }
    if (tokens.length) fields.token = tokens.join(' ').replace(/\s+/g, ' ').trim();
    if (urlsFound.length) fields.profile_url = urlsFound[0];
    if (urlsFound.length > 1) fields.page_url = urlsFound[1];
    if (extras.length) fields.extra = extras.join(' | ');
    return fields;
  }
  fields.username = parts[0];
  fields.password = parts[1];
  if (parts.length >= 4 && isLikelyUsername(parts[2]) && (isLikely2FA(parts[3]) || /^[A-Z0-9]{16,}$/.test(parts[3]))) {
    fields.username = parts[2];
    fields.token = parts[3];
  } else {
    const extras = [];
    for (let i = 2; i < parts.length; i++) {
      const p = parts[i];
      if (!p) continue;
      if (isEmail(p) && !fields.email) fields.email = p;
      else if (isUrl(p) && !fields.profile_url) fields.profile_url = p;
      else if (isSpace2FA(p) || isLikely2FA(p)) fields.token = p;
      else if (/^[A-Z2-7]{12,64}$/.test(p) && p === p.toUpperCase()) fields.token = p;
      else if (fields.email && !fields.email_password && p !== fields.password && !/^[a-f0-9]{32,}$/i.test(p)) fields.email_password = p;
      else if (fields.email && p === fields.password) {}
      else if (/^[a-f0-9]{32,64}$/i.test(p)) extras.push(p);
      else if (isUid(p) && !/^\d{10,20}$/.test(String(fields.username || ''))) extras.push('UID: ' + p);
      else extras.push(p);
    }
    if (!fields.token) {
      const idx = extras.findIndex((x) => /^[A-Z2-7]{12,64}$/.test(x) && x === x.toUpperCase());
      if (idx >= 0) fields.token = extras.splice(idx, 1)[0];
    }
    if (extras.length) fields.extra = extras.join(' | ');
  }
  if (fields.email || fields.username || fields.phone) return fields;
  return null;
}

function parsePipeDelimited(text) {
  const t = clean(text);
  if (!t.includes('|') || t.includes('\t')) return null;
  if (/=/.test(t) && /\s\|\s/.test(t)) return null;
  const parts = t.split('|').map((p) => clean(p)).filter((p) => p.length);
  if (parts.length < 2) return null;
  if (parts.length >= 2 && parts.every((p) => /^[A-Za-z][A-Za-z0-9_]*\s*=/.test(p))) return null;
  if (/\s/.test(parts[0]) && !isEmail(parts[0])) return null;
  const fields = {};
  if (parts.length >= 4 && /^\d{10,20}$/.test(parts[0]) && isEmail(parts[3])) {
    fields.username = parts[0];
    fields.password = parts[1];
    if (parts[2]) fields.token = parts[2];
    fields.email = parts[3];
    if (parts[4]) fields.email_password = parts[4];
    if (parts[5] && isEmail(parts[5])) fields.extra = 'Recovery Email: ' + parts[5];
    if (parts[6] && /c_user=|xs=|datr=/i.test(parts[6])) {
      fields.extra = (fields.extra ? fields.extra + '\n' : '') + 'Cookies: ' + parts.slice(6).join('|');
    } else if (parts.length > 6) {
      fields.extra = (fields.extra ? fields.extra + '\n' : '') + parts.slice(6).join('|');
    }
    return fields;
  }
  if (isEmail(parts[0])) fields.email = parts[0];
  else fields.username = parts[0];
  fields.password = parts[1];
  if (parts.length >= 3) {
    const p2 = parts[2];
    if (isLikely2FA(p2) || (/^[A-Z0-9]{16,}$/.test(p2) && p2 === p2.toUpperCase())) fields.token = p2;
    else if (/csrftoken=|sessionid=|ds_user_id=/i.test(p2)) fields.extra = 'Cookies: ' + parts.slice(2).join('|');
    else if (isLikelyUsername(p2)) fields.username = fields.username || p2;
    else fields.token = p2;
  }
  if (parts.length >= 4) {
    const restParts = parts.slice(3);
    const rest = restParts.join('|');
    if (/csrftoken=|sessionid=|ds_user_id=|cookie|c_user=/i.test(rest)) {
      fields.extra = (fields.extra ? fields.extra + '\n' : '') + 'Cookies: ' + rest;
    } else if (!fields.token && isLikely2FA(parts[3])) {
      fields.token = parts[3];
      if (parts.length > 4) fields.extra = parts.slice(4).join('|');
    } else {
      const bits = [];
      for (const p of restParts) {
        if (isEmail(p) && !fields.email) fields.email = p;
        else if (isEmail(p) && fields.email) bits.push('Recovery Email: ' + p);
        else if (/^(united states|usa|uk|canada|india|nigeria|germany|france|brazil|australia)$/i.test(p)) bits.push('Country: ' + p);
        else if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(p)) bits.push('Registered: ' + p);
        else if (/^\d{10,20}$/.test(p)) bits.push('Account ID: ' + p);
        else bits.push(p);
      }
      if (bits.length) fields.extra = (fields.extra ? fields.extra + '\n' : '') + bits.join('\n');
    }
  }
  if (fields.username || fields.email) return fields;
  return null;
}

function parseVpnStyle(text) {
  const t = clean(text);
  if (!t.includes('|') || !/=/.test(t)) return null;
  const segments = t.split(/\s*\|\s*/).map((s) => clean(s)).filter(Boolean);
  if (segments.length < 2) return null;
  if (/^\d{10,20}$/.test(segments[0])) return null;
  const fields = {};
  const extras = [];
  let startIdx = 0;
  const first = segments[0];
  if (first.includes(':') && !/^https?:/i.test(first) && !/^[A-Za-z][A-Za-z0-9_]*\s*=/.test(first)) {
    const colon = first.indexOf(':');
    const left = first.slice(0, colon).trim();
    const right = first.slice(colon + 1).trim();
    if (isEmail(left)) { fields.email = left; fields.password = right; startIdx = 1; }
    else if (left && right) { fields.username = left; fields.password = right; startIdx = 1; }
  } else if (isEmail(first)) {
    fields.email = first;
    startIdx = 1;
  }
  for (let i = startIdx; i < segments.length; i++) {
    const seg = segments[i];
    const m = seg.match(/^([A-Za-z][A-Za-z0-9 _-]{0,40})\s*=\s*(.+)$/);
    if (!m) {
      if (isEmail(seg) && !fields.email) fields.email = seg;
      else extras.push(seg);
      continue;
    }
    const key = m[1].replace(/\s+/g, ' ').trim();
    const val = m[2].trim();
    const kl = key.toLowerCase().replace(/[\s_]+/g, '');
    if (kl === 'email' || kl === 'mail' || kl === 'login' || kl === 'user' || kl === 'username') {
      if (isEmail(val) && !fields.email) fields.email = val;
      else if (!fields.username && !isEmail(val)) fields.username = val;
      else if (!fields.email && isEmail(val)) fields.email = val;
    } else if (kl === 'pass' || kl === 'password' || kl === 'pwd' || kl === 'passwd') {
      if (!fields.password) fields.password = val;
    } else if (kl === 'plan' || kl === 'subscription') fields.plan = val;
    else if (kl === 'expiredate' || kl === 'expiry' || kl === 'expires' || kl === 'expiration') fields.expire_date = val;
    else if (kl === 'daysleft' || kl === 'days' || kl === 'remaining') fields.days_left = val;
    else if (kl === 'mailsite' || kl === 'tempsite' || kl === 'inbox' || kl === 'webmail' || kl === 'mailurl') {
      fields.link = val;
    } else if (kl === '2fa' || kl === 'token' || kl === 'otp' || kl === 'secret') {
      if (!fields.token) fields.token = val;
    } else {
      extras.push(key + ': ' + val);
    }
  }
  if (extras.length) fields.extra = extras.join(' | ');
  if (fields.email || fields.username || fields.password) return fields;
  return null;
}

function parseSlashDelimited(text) {
  let t = clean(text);
  if (t.includes('\t')) return null;
  const withoutUrls = t.replace(/https?:\/\/[^\s|]+/gi, '');
  if (withoutUrls.includes('|') && !/^\+?\d/.test(withoutUrls) && !/^\(\d{3}\)/.test(withoutUrls) && !isEmail(withoutUrls.split(/[|\/]/)[0] || '')) return null;
  if (!withoutUrls.includes('/') && withoutUrls.includes('|')) return null;
  if (!/[\/|]/.test(withoutUrls)) return null;
  const slashCount = (withoutUrls.match(/\//g) || []).length;
  const colonCount = (withoutUrls.match(/:/g) || []).length;
  if (colonCount >= 2 && slashCount === 0 && !/\|/.test(withoutUrls)) return null;
  const parts = withoutUrls.split(/[\/|]/).map((p) => clean(p)).filter(Boolean);
  if (parts.length < 2) return null;
  const isPhone = (s) => {
    const x = String(s || '').replace(/[\s()-]/g, '');
    return /^\+?\d{10,15}$/.test(x);
  };
  const fields = {};
  let i = 0;
  if (isPhone(parts[0]) || /^\(\d{3}\)/.test(parts[0])) {
    fields.phone = parts[0];
    i = 1;
  }
  if (fields.phone && parts.length - i >= 4 && isEmail(parts[i + 1]) && isEmail(parts[i + 3])) {
    fields.password = parts[i];
    fields.email = parts[i + 1];
    fields.email_password = parts[i + 2];
    fields.extra = 'Recovery Email: ' + parts[i + 3];
    return fields;
  }
  if (fields.phone && parts.length - i >= 3 && isEmail(parts[i + 1])) {
    fields.password = parts[i];
    fields.email = parts[i + 1];
    if (parts[i + 2]) {
      if (isEmail(parts[i + 2])) fields.extra = 'Recovery Email: ' + parts[i + 2];
      else fields.email_password = parts[i + 2];
    }
    if (parts[i + 3] && isEmail(parts[i + 3])) fields.extra = 'Recovery Email: ' + parts[i + 3];
    return fields;
  }
  const emails = [];
  const others = [];
  for (; i < parts.length; i++) {
    if (isEmail(parts[i])) emails.push(parts[i]);
    else others.push(parts[i]);
  }
  if (!fields.phone && emails.length === 0 && others.length >= 2) {
    fields.username = others[0];
    fields.password = others[1];
    if (others.length >= 3) {
      const tail = others.slice(2);
      const cookieish = tail.find((x) => /csrftoken=|sessionid=|ds_user_id=/i.test(x));
      if (cookieish) {
        fields.token = tail.filter((x) => x !== cookieish).join('') || undefined;
        fields.extra = 'Cookies: ' + cookieish;
      } else fields.token = tail.join('');
    }
    return fields;
  }
  if (others.length) fields.password = others[0];
  if (others.length > 1) {
    if (emails.length) fields.email_password = others[1];
    else if (isLikely2FA(others[1]) || /^[A-Z0-9]{16,}$/i.test(others[1])) fields.token = others[1];
    else fields.email_password = others[1];
  }
  if (others.length > 2) {
    const rest = others.slice(2).join('');
    if (!fields.token && (isLikely2FA(rest) || /^[A-Z0-9]{16,}$/i.test(rest))) fields.token = rest;
    else if (!fields.extra) fields.extra = others.slice(2).join(' / ');
  }
  if (emails.length) fields.email = emails[0];
  if (emails.length > 1) {
    const rest = 'Recovery Email: ' + emails.slice(1).join(', ');
    fields.extra = fields.extra ? fields.extra + ' | ' + rest : rest;
  }
  if ((fields.phone || fields.email || fields.username) && (fields.password || fields.token)) return fields;
  if (fields.phone && fields.email) return fields;
  return null;
}

function parseJsonCredentials(text) {
  const t = clean(text);
  if (!t || (t[0] !== '{' && t[0] !== '[')) return null;
  let obj;
  try { obj = JSON.parse(t); } catch (_) { return null; }
  if (Array.isArray(obj)) {
    if (!obj.length) return null;
    obj = obj[0];
  }
  if (!obj || typeof obj !== 'object') return null;
  const fields = {};
  const code =
    (obj.data != null && String(obj.data).trim()) ||
    (obj.token != null && String(obj.token).trim()) ||
    (obj.key != null && String(obj.key).trim()) ||
    (obj.api_key != null && String(obj.api_key).trim()) ||
    (obj.access_code != null && String(obj.access_code).trim()) ||
    (obj.code != null && String(obj.code).trim()) ||
    (obj.redeem_code != null && String(obj.redeem_code).trim()) ||
    '';
  const looksLikeProxyJson =
    code &&
    !obj.email &&
    !obj.password &&
    !obj.username &&
    (obj.data != null || obj.api_key != null || obj.access_code != null || obj.redeem_code != null ||
      (obj.id != null && (obj.expires_at !== undefined || obj.is_expired !== undefined || obj.days_remaining !== undefined)));
  if (looksLikeProxyJson) {
    const d = String(code).trim();
    if (/^[A-Z0-9]{6,128}$/i.test(d) && !isEmail(d)) {
      fields.token = d;
      return fields;
    }
  }
  if (obj.data != null && String(obj.data).trim()) {
    const d = String(obj.data).trim();
    if (/^[A-Z0-9]{8,64}$/i.test(d) && !isEmail(d)) fields.token = d;
    else if (isEmail(d)) fields.email = d;
    else fields.extra = d;
  }
  if (obj.email && isEmail(String(obj.email))) fields.email = String(obj.email);
  if (obj.password) fields.password = String(obj.password);
  if (obj.username || obj.user) fields.username = String(obj.username || obj.user);
  if (obj.token || obj.key || obj.api_key || obj.access_code) {
    fields.token = String(obj.token || obj.key || obj.api_key || obj.access_code);
  }
  if (obj.phone || obj.number) fields.phone = String(obj.phone || obj.number);
  if (fields.token || fields.email || fields.password || fields.username || fields.phone) return fields;
  const skip = new Set(['id', 'is_expired', 'success', 'message', 'status', 'expires_at', 'days_remaining']);
  const lines = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v == null || v === '' || skip.has(k)) continue;
    if (typeof v === 'object') continue;
    lines.push(k + ': ' + v);
  }
  if (lines.length) {
    fields.extra = lines.join('\n');
    return fields;
  }
  return null;
}

export function formatOneAccount(raw, formatHint) {
  const text = clean(raw);
  if (!text) return '';
  const jsonFields = parseJsonCredentials(text);
  if (jsonFields) return fieldsToText(jsonFields);
  const tabFields = parseTabDelimited(text);
  if (tabFields) return fieldsToText(tabFields);
  const pipeFields = parsePipeDelimited(text);
  if (pipeFields) return fieldsToText(pipeFields);
  const vpnFields = parseVpnStyle(text);
  if (vpnFields) return fieldsToText(vpnFields);
  const slashFields = parseSlashDelimited(text);
  if (slashFields) return fieldsToText(slashFields);
  const colonFields = parseColonSeparated(text);
  if (colonFields) return fieldsToText(colonFields);
  const spaceFields = parseSpaceSeparated(text);
  if (spaceFields) return fieldsToText(spaceFields);
  return text;
}

export function formatCredentials(details, description) {
  if (details == null) return '';
  if (typeof details === 'object') {
    try { details = JSON.stringify(details); } catch (_) { details = String(details); }
  }
  let text = clean(details);
  if (!text) return '';
  const chunks = text.split(/\n\s*\n|\n-{3,}\n|\n={3,}\n/).map(clean).filter(Boolean);
  if (chunks.length > 1) {
    return chunks.map((c, i) => {
      const formatted = formatOneAccount(c, description);
      return (i + 1) + '. ' + formatted.replace(/\n/g, '\n   ');
    }).join('\n\n');
  }
  return formatOneAccount(text, description) || text;
}

export function joinRawLogDetails(items) {
  if (!Array.isArray(items)) return '';
  return items
    .map((item) => {
      if (item == null) return '';
      if (typeof item === 'string') return item.trim();
      const value = item.details ?? item.login_credentials ?? item.raw ?? '';
      if (value == null) return '';
      if (typeof value === 'string') return value.trim();
      try { return JSON.stringify(value); }
      catch (_) { return String(value).trim(); }
    })
    .filter(Boolean)
    .join('\n\n');
}

export default formatCredentials;
