#!/usr/bin/env node
/**
 * Autonomous Dear Lottery Live Result Poller & Ingestion Engine
 * Automatically monitors official draw releases, downloads signed state gazette sheets,
 * extracts verified prize numbers via OCR, updates live JSON feeds, and pings search engines.
 * 
 * Usage:
 *   node scripts/live_autopoller.js --watch
 *   node scripts/live_autopoller.js --slot 8PM
 */

import dns from 'dns';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createWorker } from 'tesseract.js';
import { pingSearchEngines } from './seo_pinger.js';
// OneSignal push notifications removed
import { sendTelegramResultPost } from './telegram_notifier.js';

dns.setDefaultResultOrder('ipv4first');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const LIVE_DRAWS_FILE = path.join(ROOT_DIR, 'web', 'src', 'data', 'live_draws.json');

// Draw times in IST
const SLOTS = ['1PM', '6PM', '8PM'];
const SLOT_HOURS = { '1PM': 13, '6PM': 18, '8PM': 20 };

function getISTDate() {
  const now = new Date();
  const utc = now.getTime() + now.getTimezoneOffset() * 60000;
  return new Date(utc + 5.5 * 3600000);
}

function getISTDateString(d = getISTDate()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isFullDrawRecord(rec) {
  return Boolean(
    rec?.first_prize?.number &&
    (rec.second_prize?.length || 0) >= 8 &&
    (rec.third_prize?.length || 0) >= 8 &&
    (rec.fourth_prize?.length || 0) >= 8 &&
    (rec.fifth_prize?.length || 0) >= 90
  );
}

function getPendingSlots(istDate = getISTDate(), dateStr = getISTDateString(istDate)) {
  const isPastDate = dateStr < getISTDateString(istDate);
  const h = istDate.getHours();
  const m = istDate.getMinutes();
  const totalMin = isPastDate ? 1500 : (h * 60 + m);

  const db = loadLiveDraws();
  const dayDb = db[dateStr] || {};

  const pending = [];
  // 1PM: due at 13:00 (780 min)
  if (totalMin >= 775) {
    if (!isFullDrawRecord(dayDb['1PM'])) {
      pending.push('1PM');
    }
  }
  // 6PM: due at 18:00 (1080 min)
  if (totalMin >= 1075) {
    if (!isFullDrawRecord(dayDb['6PM'])) {
      pending.push('6PM');
    }
  }
  // 8PM: due at 20:00 (1200 min)
  if (totalMin >= 1195) {
    if (!isFullDrawRecord(dayDb['8PM'])) {
      pending.push('8PM');
    }
  }

  // If all due slots are verified, return next upcoming slot
  if (pending.length === 0) {
    if (totalMin < 775) pending.push('1PM');
    else if (totalMin < 1075) pending.push('6PM');
    else pending.push('8PM');
  }

  return pending;
}

function getAutoSlot(istDate = getISTDate(), dateStr = getISTDateString(istDate)) {
  const pending = getPendingSlots(istDate, dateStr);
  return pending[0] || '1PM';
}

function loadLiveDraws() {
  try {
    if (fs.existsSync(LIVE_DRAWS_FILE)) {
      return JSON.parse(fs.readFileSync(LIVE_DRAWS_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('[Poller] Error reading live_draws.json:', e.message);
  }
  return {};
}

function saveLiveDraws(data) {
  try {
    const dir = path.dirname(LIVE_DRAWS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LIVE_DRAWS_FILE, JSON.stringify(data, null, 2), 'utf-8');
    console.log(`[Poller] Successfully updated ${LIVE_DRAWS_FILE}`);
  } catch (e) {
    console.error('[Poller] Failed to save live_draws.json:', e.message);
  }
}

let sharedOcrWorker = null;
async function getOcrWorker() {
  if (!sharedOcrWorker) {
    sharedOcrWorker = await createWorker('eng');
  }
  return sharedOcrWorker;
}
async function terminateOcrWorker() {
  if (sharedOcrWorker) {
    try {
      await sharedOcrWorker.terminate();
    } catch {}
    sharedOcrWorker = null;
  }
}

/**
 * 1. Check Lottery Sambad (and mirror fallbacks) for published status and first prize
 */
async function checkLotterySambad(dateStr, slot) {
  const [year, month, day] = dateStr.split('-');
  const dateKey = `${day}-${month}-${year}`;
  const dotDate = `${day}.${month}.${year}`;
  const dashDate = `${day}-${month}-${year}`;
  const slotKey = slot.toLowerCase();
  const slotText = slot === '1PM' ? '1 PM' : slot === '6PM' ? '6 PM' : '8 PM';

  try {
    const res = await fetch('https://lottery.sambad.com/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      },
      signal: AbortSignal.timeout(8000)
    });
    if (res.ok) {
      const html = await res.text();
      let rfHash = '';
      const jxMatch = html.match(/<script[^>]*id=["']jx-pd["'][^>]*>([\s\S]*?)<\/script>/i);
      if (jxMatch) {
        try {
          const jx = JSON.parse(jxMatch[1]);
          rfHash = jx?.rfHash?.[dateKey]?.[slotKey] || '';
        } catch {}
      }
      const hashSuffix = rfHash ? `-${rfHash}` : '';

      // 1a. Modern .rcard format (strictly scoped to single card element so regex never bleeds across dates)
      const cardBlocks = html.split(/(?=<div[^>]*class=["'][^"']*rcard\b)/i);
      const targetCard = cardBlocks.find(blk =>
        new RegExp(`data-slot=["']${slotKey}["']`, 'i').test(blk.slice(0, 260)) &&
        new RegExp(`data-date=["']${dateKey}["']`, 'i').test(blk.slice(0, 260))
      );
      const rm = targetCard?.match(/<span[^>]*class=["']rcard__ser["'][^>]*>([^<]*)<\/span>\s*<span[^>]*class=["']rcard__no["'][^>]*>([^<]*)<\/span>/i);
      if (rm) {
        const series = rm[1].trim().toUpperCase();
        const number = rm[2].trim();
        if (/^\d{5}$/.test(number)) {
          return {
            declared: true,
            series,
            number,
            drawName: `DEAR ${slot}`,
            drawNumber: '50',
            imageUrl: `https://lottery.sambad.com/images/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.jpg`,
            avifUrl: `https://lottery.sambad.com/images/mobile/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.avif`,
            webpUrl: `https://lottery.sambad.com/images/mobile/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.webp`,
            pdfUrl: `https://lottery.sambad.com/pdf/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.pdf`
          };
        }
      }

      // 1b. Legacy var datesCards fallback
      const match = html.match(/var\s+datesCards\s*=\s*(\{[\s\S]*?\});/);
      if (match) {
        const datesCards = JSON.parse(match[1]);
        const cards = datesCards[dateKey] || [];
        const card = cards.find(c => c.slotkey.toLowerCase() === slotKey);
        if (card) {
          const parts = card.num.trim().split(/\s+/);
          return {
            declared: true,
            series: parts.length > 1 ? parts[0].toUpperCase() : '',
            number: parts.length > 1 ? parts[1] : parts[0],
            drawName: card.name ? `DEAR ${card.name.toUpperCase()}` : `DEAR ${slot}`,
            drawNumber: card.drawno || '50',
            imageUrl: `https://lottery.sambad.com/images/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.jpg`,
            avifUrl: `https://lottery.sambad.com/images/mobile/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.avif`,
            webpUrl: `https://lottery.sambad.com/images/mobile/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.webp`,
            pdfUrl: `https://lottery.sambad.com/pdf/lottery-sambad-${slotKey}-${dateKey}${hashSuffix}.pdf`
          };
        }
      }
    }
  } catch (e) {
    // Sambad request failed or timeout
  }

  // 1c. Mirror fallback strictly for today's live 1st prize (sambadlottery.com)
  if (dateStr === getISTDateString()) {
    try {
      const res = await fetch('https://sambadlottery.com/', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) {
        const html = await res.text();
        const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i);
        const desc = descMatch ? descMatch[1] : '';
        if (desc.includes(dotDate) || desc.includes(dashDate)) {
          const reg = new RegExp(slotText + '[:\\s·\\-]+([0-9]{1,2}[A-Z])\\s+([0-9]{5})', 'i');
          const m = desc.match(reg);
          if (m) {
            return {
              declared: true,
              series: m[1].toUpperCase(),
              number: m[2],
              drawName: `DEAR ${slot}`,
              drawNumber: '50',
              imageUrl: `https://lottery.sambad.com/images/lottery-sambad-${slotKey}-${dateKey}.jpg`,
              pdfUrl: `https://lottery.sambad.com/pdf/lottery-sambad-${slotKey}-${dateKey}.pdf`
            };
          }
        }
      }
    } catch (e) {}
  }

  return null;
}

/**
 * 2. Check Nagaland Lottery Results (homepage & historical date archives) for published gazette image
 */
async function checkNagalandLotteryResults(dateStr, slot) {
  const [year, month, day] = dateStr.split('-');
  const dateCode = `${day}${month}${year.slice(2)}`; // e.g. "231026"
  const shortDate = `${day}/${month}/${year.slice(2)}`;
  const dashDate = `${day}-${month}-${year}`;
  const dotDate = `${day}.${month}.${year}`;
  const slotText = slot === '1PM' ? '1 PM' : slot === '6PM' ? '6 PM' : '8 PM';
  const slotAnchor = slot === '1PM' ? 'dear1pm' : slot === '6PM' ? 'dear6pm' : 'dear8pm';

  const todayStr = getISTDateString();
  const urlsToTry = ['https://www.nagalandlotteryresults.com/'];
  if (dateStr <= todayStr) {
    urlsToTry.push(`https://www.nagalandlotteryresults.com/nagaland-state-lottery-result-${day}-${month}-${year}/`);
  }

  for (const pageUrl of urlsToTry) {
    try {
      const res = await fetch(pageUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) continue;
      const html = await res.text();

      const blocks = html.match(/<div class=['"]dls-update[\s\S]*?<\/div>\s*<\/div>/gi) || [];
      for (const b of blocks) {
        if (b.includes('dls-success') && (b.includes(slotAnchor) || b.includes(slotText))) {
          const imgMatch = b.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
          const imgUrl = imgMatch ? imgMatch[1] : null;
          if (!imgUrl) continue;

          // Strict Date Validation: Reject images from previous dates!
          const matchesDateInUrl = imgUrl.includes(dateCode) || imgUrl.includes(dateStr);
          const matchesDateInBlock = b.includes(shortDate) || b.includes(dashDate) || b.includes(dotDate);
          if (!matchesDateInUrl && !matchesDateInBlock) {
            continue;
          }

          const isWrongSlot =
            (slot === '1PM' && (/\/(?:DN|EN)/i.test(imgUrl) || /-(?:6pm|8pm)-/i.test(imgUrl))) ||
            (slot === '6PM' && (/\/(?:MN|EN)/i.test(imgUrl) || /-(?:1pm|8pm)-/i.test(imgUrl))) ||
            (slot === '8PM' && (/\/(?:MN|DN)/i.test(imgUrl) || /-(?:1pm|6pm)-/i.test(imgUrl)));
          if (isWrongSlot || imgUrl.includes('logo') || imgUrl.includes('-480x360')) {
            continue;
          }
          const nameMatch = b.match(/Dear\s*<strong>(.*?)<\/strong>/i) || b.match(/Dear\s*([a-zA-Z]+)\s*Weekly/i);
          return {
            declared: true,
            imageUrl: imgUrl,
            drawName: nameMatch ? `DEAR ${nameMatch[1].toUpperCase()}` : `DEAR ${slot}`
          };
        }
      }
    } catch (e) {}
  }

  // Direct URL fallback if homepage parsing fails
  try {
    const prefix = slot === '6PM' ? 'DN' : slot === '8PM' ? 'EN' : 'MN';
    const directUrl = `https://www.nagalandlotteryresults.com/wp-content/uploads/${year}/${month}/${prefix}${day}${month}${year.slice(2)}_1.jpeg`;
    const headRes = await fetch(directUrl, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
    if (headRes.ok) {
      return { declared: true, imageUrl: directUrl, drawName: `DEAR ${slot}` };
    }
  } catch (e) {}

  return null;
}

/**
 * Download remote file buffer with retry
 */
async function downloadBuffer(url, retries = 2) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
        signal: AbortSignal.timeout(30000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    } catch (e) {
      if (attempt === retries) throw e;
      await new Promise(r => setTimeout(r, 1000));
    }
  }
}

function cleanLineForTokens(line) {
  return line
    .replace(/\b\d{1,5}\s*[)\]]?\s*\/[-=]*/g, ' ')
    .replace(/\b\d{2}[\/.\-]\d{2}[\/.\-]\d{2,4}\b/g, ' ')
    .replace(/(?:BUMPER|X-MAS|PUJA|DIWALI|DRAW\s*ON)[^\n]*?\b202\d\b/gi, ' ');
}

/**
 * Parse OCR lines into structured prize distribution (with header/banner/money filtering)
 */
function parseOcrLines(lines, slot, dateStr, sambadFirstPrize) {
  let firstPrize = (sambadFirstPrize && sambadFirstPrize.number) ? { ...sambadFirstPrize } : { series: '', number: '' };

  if (!firstPrize.number) {
    for (let i = 0; i < Math.min(18, lines.length); i++) {
      const m = lines[i].match(/\b([0-9]{1,2}\s*[A-Z]{1,2})\s+([0-9\s]{5,7})\b/i);
      if (m) {
        const cleanNum = m[2].replace(/\D/g, '');
        if (/^\d{5}$/.test(cleanNum)) {
          firstPrize = {
            series: m[1].replace(/\s+/g, '').toUpperCase(),
            number: cleanNum
          };
          break;
        }
      }
    }
  }

  const consLast4 = firstPrize.number ? firstPrize.number.slice(-4) : '';
  const fifthStartLine = lines.findIndex(l => /(?:[5sS]th|Fifth|120\s*\/)/i.test(l));
  const upperLines = fifthStartLine !== -1 ? lines.slice(0, fifthStartLine) : lines;
  const lowerLines = fifthStartLine !== -1 ? lines.slice(fifthStartLine) : [];

  const consIdx = upperLines.findIndex(l => /Cons\.?\s*Prize|Remaining\s*Serial|1000\s*\/-/i.test(l));
  const scan2ndStart = consIdx !== -1 ? consIdx + 1 : 0;

  // 2nd Prize: collect first 10 distinct 5-digit numbers after header/consolation
  const secondPrize = [];
  const secondSet = new Set();
  let last2ndIdx = consIdx;
  for (let i = scan2ndStart; i < upperLines.length; i++) {
    if (/\b3rd\b|450\s*\//i.test(upperLines[i]) && secondPrize.length > 0) break;
    const nums5 = cleanLineForTokens(upperLines[i]).match(/\b\d{5}\b/g) || [];
    let addedOnLine = false;
    for (const n of nums5) {
      if (n !== firstPrize.number && !secondSet.has(n)) {
        secondSet.add(n);
        secondPrize.push(n);
        addedOnLine = true;
        if (secondPrize.length >= 10) break;
      }
    }
    if (addedOnLine) last2ndIdx = i;
    if (secondPrize.length >= 10) break;
  }

  // Locate 3rd & 4th prize block strictly BEFORE any mid-sheet ad banner!
  const adStart = upperLines.findIndex(
    (l, i) => i > last2ndIdx && /PUNJAB\s*STATE|DIWALI\s*BUMPER|X-MAS\s*BUMPER|PUJA\s*BUMPER|MONTHLY\s*LOTTERY|GUARANTEED|SOLD\s*TICKETS|Directorate|CROREPAT|DEAR\s*MAGIC|Draw\s*Date\s*[:;]/i.test(l)
  );
  const preAdUpper = adStart !== -1 ? upperLines.slice(0, adStart) : upperLines;
  // When 2nd prize was found cleanly, 3rd prize starts immediately on the next line (prevents skipping line 1 if "3rd" is OCR-garbled)
  let thirdStart = (secondPrize.length > 0 && last2ndIdx >= 0)
    ? last2ndIdx + 1
    : preAdUpper.findIndex((l, i) => i > last2ndIdx && /\b3rd\b|450\s*\/|500\s*\//i.test(l));
  if (thirdStart === -1) {
    thirdStart = Math.max(0, last2ndIdx + 1);
  }
  const prize3And4Lines = preAdUpper
    .slice(thirdStart)
    .filter(l => !/Cons\.?\s*Prize|Sold\s*by|Remaining\s*Serial|1000\s*\/-/i.test(l));

  const fourthRelIdx = prize3And4Lines.findIndex(l => /\b4th\b|250\s*[)\]]?\s*\//i.test(l));

  let thirdPrize = [];
  let fourthPrize = [];

  if (fourthRelIdx !== -1) {
    const raw3 = (prize3And4Lines.slice(0, fourthRelIdx).map(cleanLineForTokens).join(' ').match(/\b\d{4}\b/g) || [])
      .filter(n => n !== consLast4);
    const raw4 = (prize3And4Lines.slice(fourthRelIdx).map(cleanLineForTokens).join(' ').match(/\b\d{4}\b/g) || [])
      .filter(n => n !== consLast4);
    thirdPrize = [...new Set(raw3)].slice(0, 10);
    fourthPrize = [...new Set(raw4)].slice(0, 10);
  } else {
    const m4Upper = (prize3And4Lines.map(cleanLineForTokens).join(' ').match(/\b\d{4}\b/g) || [])
      .filter(n => n !== consLast4);
    const mid4 = [...new Set(m4Upper)];
    let splitAt = 10;
    for (let i = 1; i < mid4.length; i++) {
      if (parseInt(mid4[i], 10) < parseInt(mid4[i - 1], 10) && i >= 9 && i <= 11) {
        splitAt = i;
        break;
      }
    }
    thirdPrize = mid4.slice(0, splitAt).slice(0, 10);
    fourthPrize = mid4.slice(splitAt, splitAt + 10);
  }

  // 5th Prize: 100 four-digit numbers following 5th Prize header
  const m4After = lowerLines.map(cleanLineForTokens).join(' ').match(/\b\d{4}\b/g) || [];
  const fifthPrize = [...new Set(m4After)].slice(0, 100);

  return {
    first_prize: firstPrize,
    consolation_prize_amount: 1000,
    second_prize: secondPrize,
    third_prize: thirdPrize,
    fourth_prize: fourthPrize,
    fifth_prize: fifthPrize
  };
}

/**
 * Direct Atomic Synchronization with Cloudflare Edge API and D1 Database
 */
async function syncWithCloudflareWorker(dateStr, slot, prizeData, sourceUrl) {
  const workerBase = process.env.WORKER_API_URL || 'https://dear-lottery-api.dearresultlive.workers.dev/api/results';
  const apiKey = process.env.WORKER_API_KEY || 'dear_lottery_secret_key_prod_2026';

  const drawId = `${dateStr}-${slot}`;
  const drawTime = slot === '1PM' ? '1:00 PM' : slot === '6PM' ? '6:00 PM' : '8:00 PM';
  const drawName = prizeData.draw_name || `DEAR ${slot}`;

  const prizes = [];
  if (prizeData.first_prize?.number) {
    prizes.push({
      draw_id: drawId,
      prize_rank: '1st',
      prize_amount: 10000000,
      ticket_number: prizeData.first_prize.number,
      last_digits: prizeData.first_prize.number.slice(-4),
      series: prizeData.first_prize.series || null
    });
  }
  if (Array.isArray(prizeData.second_prize)) {
    for (const num of prizeData.second_prize) {
      prizes.push({
        draw_id: drawId,
        prize_rank: '2nd',
        prize_amount: 10000,
        ticket_number: num,
        last_digits: num.slice(-4),
        series: null
      });
    }
  }
  if (Array.isArray(prizeData.third_prize)) {
    for (const num of prizeData.third_prize) {
      prizes.push({
        draw_id: drawId,
        prize_rank: '3rd',
        prize_amount: 500,
        ticket_number: num,
        last_digits: num.slice(-4),
        series: null
      });
    }
  }
  if (Array.isArray(prizeData.fourth_prize)) {
    for (const num of prizeData.fourth_prize) {
      prizes.push({
        draw_id: drawId,
        prize_rank: '4th',
        prize_amount: 250,
        ticket_number: num,
        last_digits: num.slice(-4),
        series: null
      });
    }
  }
  if (Array.isArray(prizeData.fifth_prize)) {
    for (const num of prizeData.fifth_prize) {
      prizes.push({
        draw_id: drawId,
        prize_rank: '5th',
        prize_amount: 120,
        ticket_number: num,
        last_digits: num.slice(-4),
        series: null
      });
    }
  }

  const rawJson = JSON.stringify({
    status: 'DECLARED',
    draw_id: drawId,
    draw_date: dateStr,
    draw_time: drawTime,
    draw_name: drawName,
    source_url: sourceUrl || '',
    image_r2_url: `/api/sheet-image?date=${dateStr}&slot=${slot.toLowerCase()}`,
    pdf_r2_url: prizeData.pdf_r2_url || `/pdf/${dateStr}/${slot.toLowerCase()}.pdf`,
    prizes: {
      first_prize: prizeData.first_prize || {},
      consolation_prize_amount: 1000,
      second_prize: prizeData.second_prize || [],
      third_prize: prizeData.third_prize || [],
      fourth_prize: prizeData.fourth_prize || [],
      fifth_prize: prizeData.fifth_prize || []
    }
  });

  const payload = {
    draw: {
      id: drawId,
      draw_date: dateStr,
      draw_time: drawTime,
      draw_name: drawName,
      source_url: sourceUrl || '',
      checksum: `auto_${drawId}_${Date.now()}`,
      raw_json: rawJson
    },
    prizes
  };

  try {
    const res = await fetch(workerBase, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': apiKey
      },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      console.log(`[Poller] ⚡ Successfully synced ${drawId} (${prizes.length} prizes) with Cloudflare D1 Edge API!`);
    } else {
      console.warn(`[Poller] Worker API sync HTTP ${res.status}:`, await res.text());
    }
  } catch (err) {
    console.warn(`[Poller] Worker API sync warning:`, err.message);
  }
}

/**
 * Process a single slot check and ingest if published
 */
async function processSlot(dateStr, slot) {
  const istDate = getISTDate();
  const currentTotalMin = istDate.getHours() * 60 + istDate.getMinutes();
  const targetHour = SLOT_HOURS[slot];
  const targetTotalMin = targetHour * 60;

  // If slot is in the distant future (more than 5 mins before draw)
  const todayStr = getISTDateString(istDate);
  // If slot is in the distant future on TODAY (more than 5 mins before draw) or dateStr is in the future
  if (dateStr > todayStr || (dateStr === todayStr && currentTotalMin < targetTotalMin - 5)) {
    const diffMin = targetTotalMin - currentTotalMin;
    const diffHours = (diffMin / 60).toFixed(1);
    console.log(`[Poller] ${dateStr} [${slot}] is UPCOMING in ~${diffHours}h (scheduled for ${targetHour}:00 IST). Waiting...`);
    return { status: 'UPCOMING', diffMin };
  }

  // Check existing local cache
  const db = loadLiveDraws();
  const dayDb = db[dateStr] || {};
  if (dayDb[slot] && dayDb[slot].first_prize?.number) {
    if (dayDb[slot].telegram_sent && isFullDrawRecord(dayDb[slot])) {
      console.log(`[Poller] ${dateStr} [${slot}] already fully verified: 1st Prize ${dayDb[slot].first_prize.series} ${dayDb[slot].first_prize.number}.`);
      return { status: 'VERIFIED', diffMin: 0 };
    }
  }

  // Cross-system deduplication & edge data retrieval: check if Cloudflare Worker Edge Poller already declared
  let alreadyTelegrammed = Boolean(dayDb[slot]?.telegram_sent);
  let edgeDraw = null;
  try {
    const edgeRes = await fetch(`https://dear-lottery-api.dearresultlive.workers.dev/api/results/draw/${dateStr}-${slot}`, {
      signal: AbortSignal.timeout(4000)
    });
    if (edgeRes.ok) {
      const edgeJson = await edgeRes.json();
      edgeDraw = edgeJson?.draw?.parsed_data;
      if (edgeDraw?.status === 'DECLARED' && edgeDraw?.prizes?.first_prize?.number) {
        console.log(`[Poller] ℹ️ Cloudflare Edge has already declared 1st Prize: ${edgeDraw.prizes.first_prize.series} ${edgeDraw.prizes.first_prize.number}.`);
        if (edgeDraw.telegram_sent) {
          alreadyTelegrammed = true;
          console.log(`[Poller] ℹ️ Cloudflare Edge has already broadcasted this draw to Telegram. Suppressing duplicate.`);
        }
      }
    }
  } catch (edgeErr) {}

  console.log(`[Poller] Querying upstream portals for ${dateStr} [${slot}]...`);
  const [sambadRes, nagalandRes] = await Promise.all([
    checkLotterySambad(dateStr, slot),
    checkNagalandLotteryResults(dateStr, slot)
  ]);

  const isPublished = (sambadRes && sambadRes.declared) || (nagalandRes && nagalandRes.declared) || Boolean(edgeDraw?.source_url);

  if (!isPublished) {
    console.log(`[Poller] Result for ${dateStr} [${slot}] has NOT been declared yet by state directorate. State: DRAWING / PENDING.`);
    return { status: 'PENDING', diffMin: 0 };
  }

  console.log(`[Poller] 🎉 OFFICIAL RESULT DETECTED FOR ${dateStr} [${slot}]! Initiating automated ingestion...`);

  // Target local image save path
  const localDir = path.join(ROOT_DIR, 'web', 'public', 'results', dateStr);
  if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
  const localImgPath = path.join(localDir, `${slot.toLowerCase()}.jpg`);

  let imageBuffer = null;
  let sourceUrl = '';

  if (nagalandRes && nagalandRes.imageUrl) {
    try {
      console.log(`[Poller] Downloading official signed sheet from Nagaland CDN: ${nagalandRes.imageUrl}`);
      imageBuffer = await downloadBuffer(nagalandRes.imageUrl);
      sourceUrl = nagalandRes.imageUrl;
      fs.writeFileSync(localImgPath, imageBuffer);
    } catch (e) {
      console.warn('[Poller] Failed to download Nagaland image:', e.message);
    }
  }

  if (!imageBuffer && edgeDraw && edgeDraw.source_url) {
    try {
      console.log(`[Poller] Downloading official sheet from Edge source_url: ${edgeDraw.source_url}`);
      imageBuffer = await downloadBuffer(edgeDraw.source_url);
      sourceUrl = edgeDraw.source_url;
      fs.writeFileSync(localImgPath, imageBuffer);
    } catch (e) {
      console.warn('[Poller] Failed to download Edge source_url image:', e.message);
    }
  }

  if (!imageBuffer && sambadRes && sambadRes.imageUrl) {
    try {
      console.log(`[Poller] Downloading official sheet from Sambad mirror: ${sambadRes.imageUrl}`);
      imageBuffer = await downloadBuffer(sambadRes.imageUrl);
      sourceUrl = sambadRes.imageUrl;
      fs.writeFileSync(localImgPath, imageBuffer);
    } catch (e) {
      console.warn('[Poller] Failed to download Sambad image:', e.message);
    }
  }
  if (!sourceUrl && edgeDraw?.source_url) {
    sourceUrl = edgeDraw.source_url;
  }

  // Generate ultra-fast mobile AVIF (~45 KB) & WebP (~85 KB) for instant sub-0.8s LCP
  const localAvifPath = path.join(localDir, `${slot.toLowerCase()}.avif`);
  const localWebpPath = path.join(localDir, `${slot.toLowerCase()}.webp`);
  const [imYear, imMonth, imDay] = dateStr.split('-');
  const imDateKey = `${imDay}-${imMonth}-${imYear}`;
  const imSlotKey = slot.toLowerCase();
  const sambadAvifUrl = sambadRes?.avifUrl || `https://lottery.sambad.com/images/mobile/lottery-sambad-${imSlotKey}-${imDateKey}.avif`;
  const sambadWebpUrl = sambadRes?.webpUrl || `https://lottery.sambad.com/images/mobile/lottery-sambad-${imSlotKey}-${imDateKey}.webp`;

  let avifSaved = false;
  let webpSaved = false;

  try {
    const avifBuf = await downloadBuffer(sambadAvifUrl, 1);
    if (avifBuf && avifBuf.length > 5000) {
      fs.writeFileSync(localAvifPath, avifBuf);
      console.log(`[Poller] ⚡ Ingested official mobile AVIF (${Math.round(avifBuf.length / 1024)} KB) -> ${localAvifPath}`);
      avifSaved = true;
    }
  } catch (e) {}

  try {
    const webpBuf = await downloadBuffer(sambadWebpUrl, 1);
    if (webpBuf && webpBuf.length > 5000) {
      fs.writeFileSync(localWebpPath, webpBuf);
      console.log(`[Poller] ⚡ Ingested official mobile WebP (${Math.round(webpBuf.length / 1024)} KB) -> ${localWebpPath}`);
      webpSaved = true;
    }
  } catch (e) {}

  if (imageBuffer && (!avifSaved || !webpSaved)) {
    try {
      const sharp = (await import('sharp')).default;
      if (!avifSaved) {
        const avifBuffer = await sharp(imageBuffer)
          .resize({ width: 525, withoutEnlargement: true })
          .avif({ quality: 60, effort: 4 })
          .toBuffer();
        fs.writeFileSync(localAvifPath, avifBuffer);
        console.log(`[Poller] ⚡ Generated responsive mobile AVIF (${Math.round(avifBuffer.length / 1024)} KB) -> ${localAvifPath}`);
      }
      if (!webpSaved) {
        const webpBuffer = await sharp(imageBuffer)
          .resize({ width: 550, withoutEnlargement: true })
          .webp({ quality: 78, effort: 5 })
          .toBuffer();
        fs.writeFileSync(localWebpPath, webpBuffer);
        console.log(`[Poller] ⚡ Generated responsive mobile WebP (${Math.round(webpBuffer.length / 1024)} KB) -> ${localWebpPath}`);
      }
    } catch (err) {
      console.warn('[Poller] Failed to generate modern responsive images with sharp:', err.message);
    }
  }

  const resolvedDrawName = sambadRes?.drawName || nagalandRes?.drawName || edgeDraw?.draw_name || dayDb[slot]?.draw_name || `DEAR ${slot}`;

  let sambadFirstPrize = null;
  if (sambadRes && sambadRes.number) {
    sambadFirstPrize = { series: sambadRes.series, number: sambadRes.number };
  } else if (edgeDraw?.prizes?.first_prize?.number) {
    sambadFirstPrize = { series: edgeDraw.prizes.first_prize.series, number: edgeDraw.prizes.first_prize.number };
  }

  if (sambadFirstPrize) {
    // FAST-RELEASE STAGE 1: Publish 1st Prize immediately so users see ₹1 Crore winner without waiting for OCR!
    if (!dayDb[slot]?.first_prize?.number) {
      console.log(`[Poller] ⚡ FAST RELEASE: Ingesting 1st Prize ${sambadFirstPrize.series} ${sambadFirstPrize.number} immediately!`);
      if (!db[dateStr]) db[dateStr] = {};
      db[dateStr][slot] = {
        first_prize: sambadFirstPrize,
        consolation_prize_amount: 1000,
        second_prize: dayDb[slot]?.second_prize || [],
        third_prize: dayDb[slot]?.third_prize || [],
        fourth_prize: dayDb[slot]?.fourth_prize || [],
        fifth_prize: dayDb[slot]?.fifth_prize || [],
        draw_name: resolvedDrawName,
        telegram_sent: alreadyTelegrammed
      };
      saveLiveDraws(db);

      // Immediately sync with Cloudflare D1 Edge API so results are live on website instantly
      try {
        await syncWithCloudflareWorker(dateStr, slot, db[dateStr][slot], sourceUrl);
      } catch (syncErr) {
        console.warn('[Poller] Fast-release Worker API sync warning:', syncErr.message);
      }

      // Trigger instant Telegram broadcast for 1st Prize (Zero delay alert) ONLY if not already sent
      if (!alreadyTelegrammed) {
        try {
          console.log(`[Poller] 📢 Broadcasting 1st Prize to Telegram...`);
          await sendTelegramResultPost({ dateStr, slot, prizeData: db[dateStr][slot] });
          db[dateStr][slot].telegram_sent = true;
          alreadyTelegrammed = true;
          saveLiveDraws(db);
        } catch (tgErr) {
          console.warn('[Poller] Fast-release Telegram warning:', tgErr.message);
        }
      } else {
        console.log(`[Poller] Telegram already sent for ${dateStr} [${slot}]. Skipping duplicate Fast-Release broadcast.`);
      }

      // Ping Search Engines immediately for 1st Prize
      try {
        await pingSearchEngines(dateStr, slot);
      } catch (pingErr) {
        console.warn('[Poller] Fast-release SEO ping warning:', pingErr.message);
      }
    }
  }

  let prizeData = null;

  if (fs.existsSync(localImgPath)) {
    console.log(`[Poller] Executing multi-resolution Tesseract OCR on ${localImgPath}...`);
    try {
      const sharp = (await import('sharp')).default;
      const worker = await getOcrWorker();
      const isAsc = arr => arr && arr.every((v, i) => i === 0 || parseInt(v, 10) > parseInt(arr[i - 1], 10));
      const scoreParse = pd =>
        (pd.second_prize.length === 10 ? 20 : pd.second_prize.length) +
        (pd.third_prize.length === 10 && isAsc(pd.third_prize) ? 30 : pd.third_prize.length) +
        (pd.fourth_prize.length === 10 && isAsc(pd.fourth_prize) ? 30 : pd.fourth_prize.length) +
        pd.fifth_prize.length;

      let bestParse = null;
      for (const [widthPx, useThreshold] of [[1600, false], [1400, false], [1800, true]]) {
        let pipe = sharp(localImgPath).resize({ width: widthPx }).greyscale().normalize();
        pipe = useThreshold ? pipe.threshold(165) : pipe.sharpen();
        const ocrInput = await pipe.png().toBuffer();
        const ret = await worker.recognize(ocrInput);
        const pd = parseOcrLines(ret.data.text.split('\n'), slot, dateStr, sambadFirstPrize);
        if (!bestParse || scoreParse(pd) > scoreParse(bestParse)) {
          bestParse = pd;
        }
        if (
          bestParse.second_prize.length === 10 &&
          bestParse.third_prize.length === 10 &&
          bestParse.fourth_prize.length === 10 &&
          bestParse.fifth_prize.length >= 98 &&
          isAsc(bestParse.third_prize) &&
          isAsc(bestParse.fourth_prize)
        ) {
          break;
        }
      }
      prizeData = bestParse;
      console.log(`[Poller] OCR extraction complete:`);
      console.log(`  1st Prize: ${prizeData.first_prize.series} ${prizeData.first_prize.number}`);
      console.log(`  2nd Prize: ${prizeData.second_prize.length} numbers`);
      console.log(`  3rd Prize: ${prizeData.third_prize.length} numbers`);
      console.log(`  4th Prize: ${prizeData.fourth_prize.length} numbers`);
      console.log(`  5th Prize: ${prizeData.fifth_prize.length} numbers`);
    } catch (ocrErr) {
      console.error('[Poller] OCR processing error:', ocrErr.message);
    }
  }

  if (!prizeData && sambadFirstPrize) {
    prizeData = {
      first_prize: sambadFirstPrize,
      consolation_prize_amount: 1000,
      second_prize: dayDb[slot]?.second_prize || [],
      third_prize: dayDb[slot]?.third_prize || [],
      fourth_prize: dayDb[slot]?.fourth_prize || [],
      fifth_prize: dayDb[slot]?.fifth_prize || []
    };
  }

  if (prizeData) {
    if ((!prizeData.second_prize || prizeData.second_prize.length < 8) && dayDb[slot]?.second_prize?.length) {
      prizeData.second_prize = dayDb[slot].second_prize;
    }
    if ((!prizeData.third_prize || prizeData.third_prize.length < 5) && dayDb[slot]?.third_prize?.length) {
      prizeData.third_prize = dayDb[slot].third_prize;
    }
    if ((!prizeData.fourth_prize || prizeData.fourth_prize.length < 5) && dayDb[slot]?.fourth_prize?.length) {
      prizeData.fourth_prize = dayDb[slot].fourth_prize;
    }
    if ((!prizeData.fifth_prize || prizeData.fifth_prize.length < 50) && dayDb[slot]?.fifth_prize?.length) {
      prizeData.fifth_prize = dayDb[slot].fifth_prize;
    }
  }

  if (!prizeData || !prizeData.first_prize?.number) {
    console.error(`[Poller] Could not extract valid prize data for ${dateStr} [${slot}].`);
    return { status: 'PENDING', diffMin: 0 };
  }

  prizeData.draw_name = resolvedDrawName;
  prizeData.telegram_sent = alreadyTelegrammed || Boolean(db[dateStr]?.[slot]?.telegram_sent);

  // Update live_draws.json
  if (!db[dateStr]) db[dateStr] = {};
  db[dateStr][slot] = prizeData;
  saveLiveDraws(db);

  // Sync complete OCR prize distribution with Cloudflare D1 Edge API
  try {
    await syncWithCloudflareWorker(dateStr, slot, prizeData, sourceUrl);
  } catch (syncErr) {
    console.warn('[Poller] Full OCR Worker API sync warning:', syncErr.message);
  }

  console.log(`[Poller] ✅ AUTOMATED INGESTION COMPLETE for ${dateStr} [${slot}]!`);
  try {
    await pingSearchEngines(dateStr, slot);
  } catch (pingErr) {
    console.warn('[Poller] SEO Ping warning:', pingErr.message);
  }

  // Broadcast verified draw results to official Telegram channel @dearresultlive ONLY if not already sent!
  if (!prizeData.telegram_sent) {
    try {
      console.log(`[Poller] 📢 Broadcasting verified full OCR result to Telegram...`);
      await sendTelegramResultPost({ dateStr, slot, prizeData });
      prizeData.telegram_sent = true;
      db[dateStr][slot].telegram_sent = true;
      saveLiveDraws(db);
    } catch (tgErr) {
      console.warn('[Poller] Telegram broadcast warning:', tgErr.message);
    }
  } else {
    console.log(`[Poller] ℹ️ Telegram alert already broadcasted for ${dateStr} [${slot}]. Suppressing duplicate Stage 2 broadcast.`);
  }

  // In GitHub Actions or local dry-sync, leave commit & push to caller
  if (!process.env.GITHUB_ACTIONS && !process.env.SKIP_GIT_SYNC) {
    try {
      const { execSync } = await import("child_process");
      console.log(`[Poller] Auto-committing and pushing verified results to GitHub...`);
      execSync(`git add web/src/data/live_draws.json web/public/results/${dateStr}/`, { stdio: "ignore" });
      execSync(`git commit -m "chore(live): auto-publish verified results for ${dateStr} [${slot}]"`, { stdio: "ignore" });
      execSync("git push origin main", { stdio: "ignore" });
      console.log(`[Poller] Git push complete. Cloudflare Pages build triggered.`);
    } catch (gitErr) {
      console.log(`[Poller] Git auto-sync: ${gitErr.message || "Already up to date"}`);
    }
  }
  return { status: 'SUCCESS', diffMin: 0 };
}

/**
 * Sweep last 7 days for any draw slots missed or awaiting full 2nd-5th OCR backfill
 * (Handles midnight rollover delays when GitHub Actions cron runs late IST!)
 */
async function runBacklogSweep(maxSlots = 9) {
  const istNow = getISTDate();
  const db = loadLiveDraws();
  let processed = 0;

  for (let daysAgo = 1; daysAgo <= 7; daysAgo++) {
    if (processed >= maxSlots) break;
    const past = new Date(istNow);
    past.setDate(past.getDate() - daysAgo);
    const pastDateStr = getISTDateString(past);
    const dayDb = db[pastDateStr] || {};

    for (const slot of ['1PM', '6PM', '8PM']) {
      if (processed >= maxSlots) break;
      const rec = dayDb[slot];
      const isComplete = isFullDrawRecord(rec);
      const hasWebp = fs.existsSync(path.join(ROOT_DIR, 'web', 'public', 'results', pastDateStr, `${slot.toLowerCase()}.webp`));
      if (!isComplete || !hasWebp) {
        console.log(`\n[BacklogSweep] Checking incomplete past slot: ${pastDateStr} [${slot}]...`);
        await processSlot(pastDateStr, slot);
        processed++;
      }
    }
  }
}

/**
 * Main Runner
 */
async function main() {
  const args = process.argv.slice(2);
  const isWatch = args.includes('--watch') || args.includes('-w') || args.includes('--loop');

  let targetSlot = null;
  const slotIdx = args.indexOf('--slot');
  if (slotIdx !== -1 && args[slotIdx + 1]) {
    targetSlot = args[slotIdx + 1].toUpperCase();
  }

  let targetDate = null;
  const dateIdx = args.indexOf('--date');
  if (dateIdx !== -1 && args[dateIdx + 1]) {
    targetDate = args[dateIdx + 1];
  }

  const dateStr = targetDate || getISTDateString();
  const isCi = Boolean(process.env.CI || process.env.GITHUB_ACTIONS || args.includes('--poll-window') || args.includes('--window'));
  const modeLabel = isWatch ? 'CONTINUOUS WATCH' : isCi ? 'ACTIVE SURVEILLANCE WINDOW (CI)' : 'SINGLE CHECK';

  console.log(`=======================================================`);
  console.log(`  DEAR LOTTERY AUTONOMOUS LIVE POLLER ENGINE`);
  console.log(`  Date: ${dateStr} | Mode: ${modeLabel}`);
  console.log(`=======================================================`);

  const maxAttempts = isWatch ? Infinity : (isCi ? 12 : 1);
  const sleepMs = 15000;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const currentDateStr = targetDate || getISTDateString();
      const slotsToCheck = targetSlot ? [targetSlot] : getPendingSlots(getISTDate(), currentDateStr);
      const timeLabel = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata' });

      let allVerifiedOrUpcoming = true;

      for (const slot of slotsToCheck) {
        console.log(`\n[${timeLabel} IST] [Surveillance ${attempt}/${maxAttempts}] Date: ${currentDateStr} | Slot: ${slot}...`);

        const res = await processSlot(currentDateStr, slot);
        const status = typeof res === 'object' ? res.status : (res ? 'VERIFIED' : 'PENDING');

        if (status === 'SUCCESS' || status === 'VERIFIED') {
          console.log(`[Poller] ✅ Verified result secured for ${currentDateStr} [${slot}].`);
        } else if (status === 'UPCOMING') {
          console.log(`[Poller] Slot ${slot} is upcoming.`);
        } else {
          allVerifiedOrUpcoming = false;
        }
      }

      if (allVerifiedOrUpcoming) {
        console.log(`[Poller] All active slots for ${currentDateStr} are verified or upcoming.`);
        if (!targetDate && !isWatch) {
          await runBacklogSweep(9);
        }
        if (!isWatch) {
          return;
        } else {
          console.log('[Poller] 🕒 Standing by for next slot check in 60s...');
          await new Promise(r => setTimeout(r, 60000));
          continue;
        }
      }

      if (attempt < maxAttempts) {
        console.log(`[Poller] Official result not yet declared by state. Standing by for next check in ${sleepMs / 1000}s...`);
        await new Promise(r => setTimeout(r, sleepMs));
      }
    }

    if (!targetDate && !isWatch) {
      await runBacklogSweep(9);
    }

    console.log(`[Poller] Reached max surveillance attempts (${maxAttempts}). Window closed.`);
  } finally {
    await terminateOcrWorker();
  }
}

main().catch(err => {
  console.error('[Poller] Fatal error:', err);
  process.exit(1);
});
