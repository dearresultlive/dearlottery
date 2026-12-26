export type DrawSlotKey = '1PM' | '6PM' | '8PM';

export interface SlotTargetSeed {
  name: string;
  middles: string[];
  endings: string[];
  series: string[];
}

export const SLOT_TARGET_SEEDS: Record<DrawSlotKey, SlotTargetSeed> = {
  '1PM': {
    name: 'Morning (দুপুর ১:০০)',
    middles: ['14', '49', '88', '74', '36', '40'],
    endings: ['21', '66', '19', '92', '44', '16'],
    series: ['90C', '21H', '53G', '19J', '30J']
  },
  '6PM': {
    name: 'Day (সন্ধ্যা ৬:০০)',
    middles: ['14', '93', '82', '91', '21', '92'],
    endings: ['03', '21', '66', '95', '75', '83'],
    series: ['57K', '23E', '74E', '29G', '41J']
  },
  '8PM': {
    name: 'Night (রাত ৮:০০)',
    middles: ['14', '71', '82', '49', '93', '68'],
    endings: ['21', '66', '51', '20', '90', '95'],
    series: ['27B', '44C', '39A', '71A', '20D']
  }
};
