/**
 * scripts/official_feeds.mjs
 *
 * שליפת מחירי סופרמרקטים ישירות מקבצי "חוק שקיפות המחירים" הרשמיים של הרשתות בישראל:
 * - אושר עד (Cerberus / publishedprices.co.il)
 * - רמי לוי (Cerberus / publishedprices.co.il)
 * - יש חסד (פורטל שופרסל הרשמי - סניפי ירושלים ובני ברק)
 * - שערי רווחה (פורטל שופרסל הרשמי - סניפי ירושלים)
 * - נטו חיסכון (פורטל BinaProjects / supersapir)
 *
 * עובד ישירות מ-GitHub Actions ללא תלות ב-chp.co.il, מהיר פי 20 ומדויק לפי ברקוד.
 */

import zlib from 'zlib';
import { parseProductUnits, areUnitsCompatible, norm } from './parse_units.mjs';

const FETCH_TIMEOUT_MS = 25000;
const ALLOWED_CHAINS = ['osherAd', 'ramiLevy', 'yeshHesed', 'netoChisachon', 'shaareiRevaha'];

function decodeXmlBuffer(buf) {
  let raw = buf;
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      raw = zlib.gunzipSync(raw);
    } catch (_) {}
  }
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return raw.slice(2).toString('utf16le');
  }
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return raw.slice(3).toString('utf8');
  }
  return raw.toString('utf8');
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractTag(block, tagName) {
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

function normalizeUnitQtyWord(unitQty) {
  const s = String(unitQty || '').trim();
  if (!s || /^יחיד/i.test(s) || /לא\s*ידוע/i.test(s)) return '';
  if (/^גרמ/i.test(s)) return 'גרם';
  if (/^קילוגרמ|^ק["'״׳]?ג/i.test(s)) return 'ק"ג';
  if (/^מיליליטר|^מ["'״׳]?ל/i.test(s)) return 'מ"ל';
  if (/^ליטר/i.test(s)) return 'ליטר';
  return s;
}

function formatUnitSuffix(qtyStr, unitQtyStr, isWeighted) {
  if (isWeighted) return 'מחיר לפי משקל';
  const uq = normalizeUnitQtyWord(unitQtyStr);
  const qty = parseFloat(String(qtyStr || '').replace(/[^\d.]/g, ''));
  if (!uq || !Number.isFinite(qty) || qty <= 0) return '';
  const cleanQty = Number.isInteger(qty) ? String(qty) : String(Math.round(qty * 100) / 100);
  return `${cleanQty} ${uq}`;
}

/**
 * מפענח קובץ PriceFull XML (תומך הן בפורמט Cerberus והן בפורמט Shufersal/BinaProjects).
 */
export function parsePriceFullXml(xml) {
  if (!xml || !xml.includes('<Item')) return [];
  const items = [];
  const itemRe = /<Item>([\s\S]*?)<\/Item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) !== null) {
    const blk = m[1];
    const itemName = extractTag(blk, 'ItemName').replace(/\s+/g, ' ').trim();
    if (!itemName || itemName.length < 2) continue;

    const rawPrice = parseFloat(extractTag(blk, 'ItemPrice').replace(/[^\d.]/g, ''));
    if (!Number.isFinite(rawPrice) || rawPrice <= 0) continue;

    const barcode = extractTag(blk, 'ItemCode').replace(/\D/g, '');
    const manufacturer = (extractTag(blk, 'ManufacturerName') || extractTag(blk, 'ManufactureName')).replace(/\s+/g, ' ').trim();
    const isWeighted = extractTag(blk, 'bIsWeighted') === '1';
    const qtyStr = extractTag(blk, 'Quantity');
    const unitQtyStr = extractTag(blk, 'UnitQty');
    const uomStr = extractTag(blk, 'UnitOfMeasure') || unitQtyStr;

    // נרמול מחיר למוצרים שקילים: אם המחיר מוצג ל-100 גרם, ננרמל לקילו (1000 גרם)
    let price = rawPrice;
    if (isWeighted && /100\s*(?:גרם|ג['"״׳]?|gr|g\b)/i.test(uomStr)) {
      price = Math.round(rawPrice * 10 * 100) / 100;
    } else if (isWeighted && /100\s*(?:ק["'״׳]?ג|קילו|kg)/i.test(uomStr)) {
      price = Math.round((rawPrice / 100) * 100) / 100;
    }

    // בניית תווית עשירה הכוללת משקל/נפח אם חסר בשם המוצר
    let label = itemName;
    const suffix = formatUnitSuffix(qtyStr, unitQtyStr, isWeighted);
    if (suffix) {
      const hasUnitAlready = /\d+(?:\.\d+)?\s*(?:ק["'״׳]?ג|קג|קילו|גרם|גר['"״׳]?|ג['"״׳]?|מ["'״׳]?ל|מל|ליטר|ל['"״׳]?|יח['"״׳]?|גלילים|שקיקים|kg|gr|g|ml|l\b)/i.test(label)
        || /מחיר לפי משקל|לק["'״׳]?ג|לקילו/i.test(label);
      if (isWeighted && !/מחיר לפי משקל|לק["'״׳]?ג|לקילו/i.test(label)) {
        label = `${label}, מחיר לפי משקל`;
      } else if (!isWeighted && !hasUnitAlready) {
        label = `${label}, ${suffix}`;
      }
    }

    items.push({
      barcode,
      name: itemName,
      label,
      manufacturer,
      isWeighted,
      price: Math.round(price * 100) / 100
    });
  }
  return items;
}

function median(nums) {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function fetchBuffer(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * שליפת PriceFull מפורטל Cerberus (אושר עד / רמי לוי) עבור סניפים מועדפים.
 */
async function fetchCerberusChain(username, preferredStoreIds = []) {
  const loginRes = await fetch('https://url.publishedprices.co.il/login', { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const loginHtml = await loginRes.text();
  const csrf = loginHtml.match(/name="csrftoken"\s+content="([^"]+)"/)?.[1] || '';
  const c1 = (loginRes.headers.getSetCookie?.() || []).map(c => c.split(';')[0]);

  const postRes = await fetch('https://url.publishedprices.co.il/login/user', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': c1.join('; ') },
    body: new URLSearchParams({ username, password: '', csrftoken: csrf }).toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (postRes.status !== 302) {
    throw new Error(`Cerberus login failed for ${username} (status ${postRes.status})`);
  }

  const c2 = (postRes.headers.getSetCookie?.() || []).map(c => c.split(';')[0]);
  const jar = new Map();
  [...c1, ...c2].forEach(c => {
    const idx = c.indexOf('=');
    if (idx > 0) jar.set(c.slice(0, idx).trim(), c.slice(idx + 1));
  });
  const cookieStr = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

  const fileRes = await fetch('https://url.publishedprices.co.il/file', {
    headers: { 'Cookie': cookieStr },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  const csrf2 = (await fileRes.text()).match(/name="csrftoken"\s+content="([^"]+)"/)?.[1] || '';

  const dirRes = await fetch('https://url.publishedprices.co.il/file/json/dir', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cookie': cookieStr },
    body: new URLSearchParams({
      sEcho: '1',
      iDisplayStart: '0',
      iDisplayLength: '300',
      sSearch: 'PriceFull',
      cd: '/',
      csrftoken: csrf2
    }).toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  const dirJson = await dirRes.json();
  const allFiles = (dirJson.aaData || [])
    .map(x => String(x.name || x.fname || ''))
    .filter(f => /^pricefull/i.test(f))
    .sort()
    .reverse();

  if (!allFiles.length) return [];

  // בחירת הקובץ העדכני ביותר לכל סניף מועדף (עד 2 סניפים)
  const chosen = [];
  for (const sid of preferredStoreIds) {
    const padded = String(sid).padStart(3, '0');
    const re = new RegExp(`-${padded}-\\d{8}`, 'i');
    const hit = allFiles.find(f => re.test(f));
    if (hit && !chosen.includes(hit)) chosen.push(hit);
    if (chosen.length >= 2) break;
  }
  if (!chosen.length) {
    chosen.push(...allFiles.slice(0, 2));
  }

  const parsedBatches = await Promise.all(
    chosen.map(async fname => {
      try {
        const buf = await fetchBuffer(`https://url.publishedprices.co.il/file/d/${encodeURIComponent(fname)}`, { 'Cookie': cookieStr });
        return parsePriceFullXml(decodeXmlBuffer(buf));
      } catch (e) {
        console.warn(`⚠️ [Cerberus ${username}] כשל בהורדת ${fname}: ${e.message}`);
        return [];
      }
    })
  );
  return parsedBatches.flat();
}

/**
 * שליפת PriceFull מפורטל שופרסל הרשמי (משמש עבור יש חסד ועבור שערי רווחה).
 */
async function fetchShufersalStores(storeIds) {
  const parsedBatches = await Promise.all(
    storeIds.map(async sid => {
      try {
        const html = await (await fetch(
          `https://prices.shufersal.co.il/FileObject/UpdateCategory?catID=2&storeId=${sid}`,
          { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
        )).text();
        const url = html.match(/https:\/\/pricesprodpublic\.blob\.core\.windows\.net\/pricefull\/[^"']+/i)?.[0]?.replace(/&amp;/g, '&');
        if (!url) return [];
        const buf = await fetchBuffer(url);
        return parsePriceFullXml(decodeXmlBuffer(buf));
      } catch (e) {
        console.warn(`⚠️ [Shufersal store ${sid}] כשל בהורדה: ${e.message}`);
        return [];
      }
    })
  );
  return parsedBatches.flat();
}

/**
 * שליפת PriceFull מפורטל BinaProjects / supersapir (נטו חיסכון).
 */
async function fetchNetoChisachon() {
  const listRes = await fetch('https://supersapir.binaprojects.com/MainIO_Hok.aspx?WStore=0&WDate=&WFileType=4', {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  const list = await listRes.json();
  if (!Array.isArray(list) || !list.length) return [];

  const netoOnly = list.filter(x => /נטו חיסכון/.test(`${x.Store || ''} ${x.Reshet || ''}`));
  const pool = netoOnly.length ? netoOnly : list;

  // העדפת סניפים מרכזיים (בית שמש / ירושלים / בני ברק / אשדוד)
  const preferred = pool.filter(x => /בית שמש|ירושלים|בני ברק|אשדוד|מודיעין|ביתר/.test(x.Store || ''));
  const chosen = [];
  const seenStore = new Set();
  for (const row of [...preferred, ...pool]) {
    const st = String(row.Store || '').trim();
    if (seenStore.has(st)) continue;
    seenStore.add(st);
    chosen.push(row.FileNm);
    if (chosen.length >= 2) break;
  }

  const parsedBatches = await Promise.all(
    chosen.map(async fileNm => {
      try {
        const dlMeta = await (await fetch(
          `https://supersapir.binaprojects.com/Download.aspx?FileNm=${encodeURIComponent(fileNm)}`,
          { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
        )).json();
        const sPath = dlMeta?.[0]?.SPath;
        if (!sPath) return [];
        const buf = await fetchBuffer(sPath);
        return parsePriceFullXml(decodeXmlBuffer(buf));
      } catch (e) {
        console.warn(`⚠️ [NetoChisachon] כשל בהורדת ${fileNm}: ${e.message}`);
        return [];
      }
    })
  );
  return parsedBatches.flat();
}

function tokenizeForIndex(str) {
  return norm(str)
    .split(/\s+/)
    .filter(w => w.length >= 2 || /\d/.test(w));
}

/**
 * טוען את קבצי שקיפות המחירים הרשמיים מכל 5 הרשתות ובונה אינדקס חיפוש מהיר בזיכרון.
 */
export async function loadOfficialSupermarketCatalog() {
  const startMs = Date.now();
  console.log('🏛️ טוען קבצי "חוק שקיפות המחירים" הרשמיים מ-5 הרשתות (אושר עד, רמי לוי, יש חסד, נטו חיסכון, שערי רווחה)...');

  const chainTasks = [
    { key: 'osherAd', label: 'אושר עד', fn: () => fetchCerberusChain('osherad', ['003', '011', '028']) },
    { key: 'ramiLevy', label: 'רמי לוי', fn: () => fetchCerberusChain('RamiLevi', ['013', '022', '001']) },
    { key: 'yeshHesed', label: 'יש חסד', fn: () => fetchShufersalStores([610, 611]) },
    { key: 'shaareiRevaha', label: 'שערי רווחה', fn: () => fetchShufersalStores([176, 448]) },
    { key: 'netoChisachon', label: 'נטו חיסכון', fn: () => fetchNetoChisachon() }
  ];

  const results = await Promise.all(
    chainTasks.map(async t => {
      try {
        const items = await t.fn();
        console.log(`   ✅ ${t.label}: נטענו ${items.length.toLocaleString()} רשומות מחיר`);
        return { key: t.key, items };
      } catch (err) {
        console.warn(`   ⚠️ ${t.label}: כשל בטעינה (${err.message})`);
        return { key: t.key, items: [] };
      }
    })
  );

  // איחוד מוצרים לפי ברקוד (ולמוצרים שקילים עם קוד פנימי קצר - לפי שם מנורמל)
  const byKey = new Map();
  const byBarcode = new Map();

  for (const { key: chainKey, items } of results) {
    for (const it of items) {
      const isRealEan = it.barcode && it.barcode.length >= 8;
      const mergeKey = isRealEan
        ? `bc:${it.barcode}`
        : `nm:${norm(it.name)}|${it.isWeighted ? 'w' : 'u'}`;

      let rec = byKey.get(mergeKey);
      if (!rec) {
        rec = {
          key: mergeKey,
          barcode: isRealEan ? it.barcode : null,
          label: it.label,
          name: it.name,
          mfg: it.manufacturer || '',
          isWeighted: it.isWeighted,
          chainPrices: Object.fromEntries(ALLOWED_CHAINS.map(c => [c, []]))
        };
        byKey.set(mergeKey, rec);
        if (isRealEan) byBarcode.set(it.barcode, rec);
      } else {
        // העדפת תווית מפורטת יותר (הכוללת משקל/נפח)
        if (it.label.length > rec.label.length && it.label.length <= 95) {
          rec.label = it.label;
        }
        if (!rec.mfg && it.manufacturer) rec.mfg = it.manufacturer;
      }
      rec.chainPrices[chainKey].push(it.price);
    }
  }

  // חישוב מחיר חציוני לכל רשת + בניית אינדקס הפוך לחיפוש מיידי
  const entries = [];
  const tokenIndex = new Map();

  for (const rec of byKey.values()) {
    const chains = {};
    let chainCount = 0;
    for (const c of ALLOWED_CHAINS) {
      const arr = rec.chainPrices[c];
      if (arr.length > 0) {
        chains[c] = Math.round(median(arr) * 100) / 100;
        chainCount++;
      } else {
        chains[c] = null;
      }
    }
    if (chainCount === 0) continue;

    const searchText = `${rec.label} ${rec.mfg}`.toLowerCase();
    const tokens = [...new Set(tokenizeForIndex(searchText))];
    const entry = {
      barcode: rec.barcode,
      label: rec.label,
      mfg: rec.barcode ? `${rec.mfg}${rec.mfg ? ' | ' : ''}ברקוד: ${rec.barcode}` : rec.mfg,
      isWeighted: rec.isWeighted,
      chains,
      chainCount,
      searchText,
      tokens
    };
    entries.push(entry);

    for (const tok of tokens) {
      let bucket = tokenIndex.get(tok);
      if (!bucket) {
        bucket = [];
        tokenIndex.set(tok, bucket);
      }
      bucket.push(entry);
    }
  }

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  console.log(`📚 אינדקס שקיפות המחירים מוכן תוך ${elapsedSec} שניות: ${entries.length.toLocaleString()} מוצרים ייחודיים מכל 5 הרשתות.`);

  return {
    size: entries.length,
    byBarcode,
    searchCandidates(queries, targetTokens, targetName, targetUnits, isProduce, isCompatibleFn) {
      const scores = new Map();
      const allQueryTokens = new Set();
      for (const q of queries) {
        for (const t of tokenizeForIndex(q)) {
          if (t.length >= 2) allQueryTokens.add(t);
        }
      }
      for (const t of targetTokens) {
        if (t.length >= 2) allQueryTokens.add(t);
      }

      for (const tok of allQueryTokens) {
        const bucket = tokenIndex.get(tok);
        if (!bucket || bucket.length > 3500) continue; // דילוג על מילות רעש רחבות מדי (כמו "גרם")
        const weight = tok.length >= 3 ? 3 : 1;
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i];
          scores.set(entry, (scores.get(entry) || 0) + weight);
        }
      }

      const ranked = [];
      for (const [entry, baseScore] of scores.entries()) {
        if (baseScore < 3 && targetTokens.length >= 2) continue;
        if (isCompatibleFn && !isCompatibleFn(targetName, targetUnits, entry.label, isProduce)) continue;

        let score = baseScore;
        if (isProduce && entry.isWeighted) score += 5;
        score += Math.min(entry.chainCount, 4); // בונוס קל למוצר שקיים ביותר רשתות
        if (entry.barcode) score += 1;

        ranked.push({
          label: entry.label,
          barcode: entry.barcode,
          mfg: entry.mfg,
          score,
          chains: entry.chains
        });
      }

      ranked.sort((a, b) => b.score - a.score);
      return ranked.slice(0, 8);
    }
  };
}
