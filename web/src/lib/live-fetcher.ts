/**
 * Autonomous Live Draw Checker & Dynamic Ingestion Module.
 * Detects newly published official lottery gazettes at 1:08 PM, 6:08 PM, and 8:08 PM IST.
 */

import liveDrawsData from '../data/live_draws.json';
import { getISTDateString, getISTNow } from './lottery-utils';

export interface LiveSlotCheck {
  slot: '1PM' | '6PM' | '8PM';
  status: 'UPCOMING' | 'DRAWING' | 'RESULT_OUT';
  first_prize?: { series: string; number: string };
  imageUrl?: string;
  pdfUrl?: string;
  drawName?: string;
  prizes?: any;
}

// In-memory runtime cache for dynamically detected draws
export const DYNAMIC_DRAWS_CACHE: Record<string, Partial<Record<'1PM' | '6PM' | '8PM', any>>> = {
  ...(liveDrawsData as any)
};

function parseSambadHtmlForSlot(html: string, dateKey: string, slotKey: string) {
  let rfHash = '';
  const jxMatch = html.match(/<script[^>]*id=["']jx-pd["'][^>]*>([\s\S]*?)<\/script>/i);
  if (jxMatch) {
    try {
      const jx = JSON.parse(jxMatch[1]);
      rfHash = jx?.rfHash?.[dateKey]?.[slotKey] || '';
    } catch {}
  }

  // 1. Modern .rcard format (deployed Dec 2026+)
  const rcardRegex = new RegExp(
    `<div[^>]*class=["'][^"']*rcard[^"']*["'][^>]*data-slot=["']${slotKey}["'][^>]*data-date=["']${dateKey}["'][\\s\\S]*?<span[^>]*class=["']rcard__ser["'][^>]*>([^<]*)<\\/span>\\s*<span[^>]*class=["']rcard__no["'][^>]*>([^<]*)<\\/span>`,
    'i'
  );
  const altRcardRegex = new RegExp(
    `<div[^>]*class=["'][^"']*rcard[^"']*["'][^>]*data-date=["']${dateKey}["'][^>]*data-slot=["']${slotKey}["'][\\s\\S]*?<span[^>]*class=["']rcard__ser["'][^>]*>([^<]*)<\\/span>\\s*<span[^>]*class=["']rcard__no["'][^>]*>([^<]*)<\\/span>`,
    'i'
  );
  const rm = html.match(rcardRegex) || html.match(altRcardRegex);
  if (rm) {
    const series = rm[1].trim().toUpperCase();
    const number = rm[2].trim();
    if (/^\d{5}$/.test(number)) {
      const suffix = rfHash ? `-${rfHash}` : '';
      return {
        series,
        number,
        imageUrl: `https://lottery.sambad.com/images/lottery-sambad-${slotKey}-${dateKey}${suffix}.jpg`,
        pdfUrl: `https://lottery.sambad.com/pdf/lottery-sambad-${slotKey}-${dateKey}${suffix}.pdf`
      };
    }
  }

  // 2. Legacy var datesCards fallback
  const match = html.match(/var\s+datesCards\s*=\s*(\{[\s\S]*?\});/);
  if (match) {
    try {
      const datesCards = JSON.parse(match[1]);
      const cards = datesCards[dateKey] || [];
      const card = cards.find((c: any) => c.slotkey?.toLowerCase() === slotKey);
      if (card && card.num) {
        const parts = card.num.trim().split(/\s+/);
        const series = parts.length > 1 ? parts[0].toUpperCase() : '';
        const number = parts.length > 1 ? parts[1] : parts[0];
        if (/^\d{5}$/.test(number)) {
          const suffix = rfHash ? `-${rfHash}` : '';
          return {
            series,
            number,
            drawName: card.name ? `DEAR ${card.name.toUpperCase()}` : undefined,
            imageUrl: `https://lottery.sambad.com/images/lottery-sambad-${slotKey}-${dateKey}${suffix}.jpg`,
            pdfUrl: `https://lottery.sambad.com/pdf/lottery-sambad-${slotKey}-${dateKey}${suffix}.pdf`
          };
        }
      }
    } catch {}
  }

  return null;
}

/**
 * Checks whether a given slot for a date is published, upcoming, or drawing.
 */
export async function checkAndFetchLiveSlot(
  dateStr: string,
  slot: '1PM' | '6PM' | '8PM',
  istNow: Date = getISTNow()
): Promise<LiveSlotCheck> {
  const targetHour = slot === '1PM' ? 13 : slot === '6PM' ? 18 : 20;
  const currentHour = istNow.getHours();
  const todayStr = getISTDateString(istNow);

  // If already in runtime cache with a real 1st prize
  if (DYNAMIC_DRAWS_CACHE[dateStr]?.[slot]?.first_prize?.number) {
    return {
      slot,
      status: 'RESULT_OUT',
      first_prize: DYNAMIC_DRAWS_CACHE[dateStr][slot].first_prize,
      imageUrl: `/results/${dateStr}/${slot.toLowerCase()}.jpg`,
      prizes: DYNAMIC_DRAWS_CACHE[dateStr][slot]
    };
  }

  // If this draw is in the future
  if (dateStr > todayStr || (dateStr === todayStr && currentHour < targetHour)) {
    return {
      slot,
      status: 'UPCOMING'
    };
  }

  const [year, month, day] = dateStr.split('-');
  const dateKey = `${day}-${month}-${year}`;
  const slotKey = slot.toLowerCase();
  const dateCode = `${day}${month}${year.slice(2)}`;
  const shortDate = `${day}/${month}/${year.slice(2)}`;
  const dashDate = `${day}-${month}-${year}`;
  const dotDate = `${day}.${month}.${year}`;
  const slotText = slot === '1PM' ? '1 PM' : slot === '6PM' ? '6 PM' : '8 PM';
  const slotAnchor = slot === '1PM' ? 'dear1pm' : slot === '6PM' ? 'dear6pm' : 'dear8pm';

  // Run fast parallel upstream queries (Lottery Sambad + SambadLottery + Nagaland Portal)
  const nagalandTargetUrl =
    dateStr < todayStr
      ? `https://www.nagalandlotteryresults.com/nagaland-state-lottery-result-${day}-${month}-${year}/`
      : 'https://www.nagalandlotteryresults.com/';

  const [sambadSettled, sambadMirrorSettled, nagalandSettled] = await Promise.allSettled([
    (async () => {
      const res = await fetch('https://lottery.sambad.com/', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(3500)
      });
      if (!res.ok) return null;
      const html = await res.text();
      return parseSambadHtmlForSlot(html, dateKey, slotKey);
    })(),

    (async () => {
      if (dateStr !== todayStr) return null;
      const res = await fetch('https://sambadlottery.com/', {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(3000)
      });
      if (!res.ok) return null;
      const html = await res.text();
      const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i);
      const desc = descMatch ? descMatch[1] : '';
      if (!desc.includes(dotDate) && !desc.includes(dashDate) && !html.includes(dotDate) && !html.includes(dashDate)) {
        return null;
      }
      const reg = new RegExp(slotText + '[:\\s·\\-]+([0-9]{1,2}[A-Z])\\s+([0-9]{5})', 'i');
      const m = desc.match(reg);
      return m ? { series: m[1].toUpperCase(), number: m[2] } : null;
    })(),

    (async () => {
      const nRes = await fetch(nagalandTargetUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(4000)
      });
      if (!nRes.ok) return null;
      const nHtml = await nRes.text();
      const blocks = nHtml.match(/<div class=['"]dls-update[\s\S]*?<\/div>\s*<\/div>/gi) || [];
      for (const b of blocks) {
        if (b.includes('dls-success') && (b.includes(slotAnchor) || b.includes(slotText))) {
          const imgMatch = b.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
          if (!imgMatch) continue;
          const imgUrl = imgMatch[1];
          const matchesDateInUrl = imgUrl.includes(dateCode) || imgUrl.includes(dateStr);
          const matchesDateInBlock = b.includes(shortDate) || b.includes(dashDate) || b.includes(dotDate) || b.includes(dateStr);
          if (!matchesDateInUrl && !matchesDateInBlock) continue;

          const isWrongSlot =
            (slot === '1PM' && (/\/(?:DN|EN)/i.test(imgUrl) || /-(?:6pm|8pm)-/i.test(imgUrl))) ||
            (slot === '6PM' && (/\/(?:MN|EN)/i.test(imgUrl) || /-(?:1pm|8pm)-/i.test(imgUrl))) ||
            (slot === '8PM' && (/\/(?:MN|DN)/i.test(imgUrl) || /-(?:1pm|6pm)-/i.test(imgUrl)));
          if (isWrongSlot || imgUrl.includes('logo')) continue;

          const nameMatch = b.match(/Dear\s*<strong>(.*?)<\/strong>/i);
          return {
            imageUrl: imgUrl,
            drawName: nameMatch ? `DEAR ${nameMatch[1].toUpperCase()}` : undefined
          };
        }
      }
      return null;
    })()
  ]);

  const sData = sambadSettled.status === 'fulfilled' ? sambadSettled.value : null;
  const sMirror = sambadMirrorSettled.status === 'fulfilled' ? sambadMirrorSettled.value : null;
  const nData = nagalandSettled.status === 'fulfilled' ? nagalandSettled.value : null;

  const firstPrize = sData?.number
    ? { series: sData.series, number: sData.number }
    : sMirror?.number
    ? { series: sMirror.series, number: sMirror.number }
    : undefined;

  if (firstPrize || nData?.imageUrl) {
    const proxySheetUrl = `/api/sheet-image?date=${dateStr}&slot=${slotKey}`;
    const sourceUrl = nData?.imageUrl || sData?.imageUrl || `https://lottery.sambad.com/images/lottery-sambad-${slotKey}-${dateKey}.jpg`;
    const pdfUrl = sData?.pdfUrl || `/pdf/${dateStr}/${slotKey}.pdf`;

    const newlyFoundDraw = {
      first_prize: firstPrize || { series: '', number: '' },
      consolation_prize_amount: 1000,
      second_prize: [],
      third_prize: [],
      fourth_prize: [],
      fifth_prize: [],
      draw_name: nData?.drawName || sData?.drawName || `DEAR ${slot}`,
      image_r2_url: proxySheetUrl,
      pdf_r2_url: pdfUrl,
      source_url: sourceUrl
    };

    if (firstPrize?.number) {
      if (!DYNAMIC_DRAWS_CACHE[dateStr]) DYNAMIC_DRAWS_CACHE[dateStr] = {};
      DYNAMIC_DRAWS_CACHE[dateStr][slot] = newlyFoundDraw;
    }

    return {
      slot,
      status: 'RESULT_OUT',
      first_prize: firstPrize,
      imageUrl: nData?.imageUrl || proxySheetUrl,
      pdfUrl,
      drawName: newlyFoundDraw.draw_name,
      prizes: newlyFoundDraw
    };
  }

  return {
    slot,
    status: 'DRAWING'
  };
}
