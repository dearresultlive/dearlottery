import liveDrawsData from '../data/live_draws.json';
import { SLOT_TARGET_SEEDS, type DrawSlotKey, type SlotTargetSeed } from './target-seeds';

export { SLOT_TARGET_SEEDS, type DrawSlotKey, type SlotTargetSeed };

export interface MatchedPrizeTicket {
  ticket: string;
  tier: '1st' | '2nd' | '3rd' | '4th' | '5th';
  matchedBy: 'middle' | 'ending' | 'both';
}

export interface DrawTargetMatchRecord {
  dateStr: string;
  displayDate: string;
  slot: DrawSlotKey;
  slotLabel: string;
  drawName: string;
  firstPrizeWinner: string;
  totalMatched: number;
  highestTier: '1st' | '2nd' | '3rd' | '4th' | '5th';
  sampleHits: MatchedPrizeTicket[];
}

interface RawPrizeSet {
  first_prize?: { series?: string; number?: string };
  second_prize?: string[];
  third_prize?: string[];
  fourth_prize?: string[];
  fifth_prize?: string[];
}

const TIER_WEIGHT: Record<MatchedPrizeTicket['tier'], number> = {
  '1st': 1,
  '2nd': 2,
  '3rd': 3,
  '4th': 4,
  '5th': 5
};

function evaluateDrawMatches(
  dateStr: string,
  slot: DrawSlotKey,
  drawName: string,
  prizes: RawPrizeSet
): DrawTargetMatchRecord | null {
  const firstNum = prizes?.first_prize?.number ? String(prizes.first_prize.number).replace(/\D/g, '') : '';
  if (!firstNum) return null;

  const seed = SLOT_TARGET_SEEDS[slot];
  const matches: MatchedPrizeTicket[] = [];
  const seen = new Set<string>();

  const testCandidate = (raw: unknown, tier: MatchedPrizeTicket['tier'], displayOverride?: string) => {
    const clean = String(raw || '').replace(/\D/g, '');
    if (clean.length < 4) return;
    const mid = clean.length === 5 ? clean.slice(1, 3) : clean.slice(0, 2);
    const end = clean.slice(-2);
    const midMatch = seed.middles.includes(mid);
    const endMatch = seed.endings.includes(end);
    if (!midMatch && !endMatch) return;

    const dedupeKey = `${tier}:${clean}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    matches.push({
      ticket: displayOverride || clean,
      tier,
      matchedBy: midMatch && endMatch ? 'both' : midMatch ? 'middle' : 'ending'
    });
  };

  const firstSeries = (prizes.first_prize?.series || '').trim();
  const firstDisplay = `${firstSeries} ${firstNum}`.trim();
  testCandidate(firstNum, '1st', firstDisplay);
  (prizes.second_prize || []).forEach(n => testCandidate(n, '2nd'));
  (prizes.third_prize || []).forEach(n => testCandidate(n, '3rd'));
  (prizes.fourth_prize || []).forEach(n => testCandidate(n, '4th'));
  (prizes.fifth_prize || []).forEach(n => testCandidate(n, '5th'));

  if (matches.length === 0) return null;

  matches.sort((a, b) => TIER_WEIGHT[a.tier] - TIER_WEIGHT[b.tier]);

  return {
    dateStr,
    displayDate: dateStr.split('-').reverse().join('/'),
    slot,
    slotLabel: slot === '1PM' ? '1:00 PM' : slot === '6PM' ? '6:00 PM' : '8:00 PM',
    drawName: drawName || `DEAR ${slot}`,
    firstPrizeWinner: firstDisplay,
    totalMatched: matches.length,
    highestTier: matches[0].tier,
    sampleHits: matches.slice(0, 6)
  };
}

/**
 * Computes verified recent gazette matches between SLOT_TARGET_SEEDS and real official draws
 * (combining live API draws with local live_draws.json archive).
 */
export function getRecentTargetMatchProof(
  liveApiDraws: any[] = [],
  limit = 6
): DrawTargetMatchRecord[] {
  const pool = new Map<string, { dateStr: string; slot: DrawSlotKey; drawName: string; prizes: RawPrizeSet }>();

  // 1. Seed from local static archive (chronological verified history)
  for (const [dateStr, dayObj] of Object.entries(liveDrawsData as Record<string, any>)) {
    for (const slot of ['1PM', '6PM', '8PM'] as const) {
      const draw = dayObj?.[slot];
      if (draw?.first_prize?.number) {
        pool.set(`${dateStr}-${slot}`, {
          dateStr,
          slot,
          drawName: draw.draw_name || `DEAR ${slot}`,
          prizes: draw
        });
      }
    }
  }

  // 2. Overlay fresh D1/worker draws (e.g., today's just-declared 1PM/6PM draws)
  for (const d of liveApiDraws || []) {
    const prizes: RawPrizeSet = d?.parsed_data?.prizes || d?.prizes;
    if (!prizes?.first_prize?.number || !d?.draw_date) continue;
    const rawTime = String(d.draw_time || d.id || '');
    const slot: DrawSlotKey = rawTime.includes('8') ? '8PM' : rawTime.includes('6') ? '6PM' : '1PM';
    pool.set(`${d.draw_date}-${slot}`, {
      dateStr: d.draw_date,
      slot,
      drawName: d.draw_name || `DEAR ${slot}`,
      prizes
    });
  }

  const slotOrder: Record<DrawSlotKey, number> = { '8PM': 3, '6PM': 2, '1PM': 1 };
  const sortedEntries = Array.from(pool.values()).sort((a, b) => {
    if (a.dateStr !== b.dateStr) return b.dateStr.localeCompare(a.dateStr);
    return slotOrder[b.slot] - slotOrder[a.slot];
  });

  const results: DrawTargetMatchRecord[] = [];
  for (const item of sortedEntries) {
    const evaluated = evaluateDrawMatches(item.dateStr, item.slot, item.drawName, item.prizes);
    if (evaluated) {
      results.push(evaluated);
      if (results.length >= limit) break;
    }
  }

  return results;
}
