// Allocate the slot before generation. A late response can only fill its own
// slot, never a corrected, confirmed, cancelled or evicted preview.
interface Slot {
  voiceKey: string;
  text?: string;
}

const quips = new Map<string, Slot>();
const MAX_ENTRIES = 500;

export function beginQuip(pendingId: string, voiceKey: string): (text: string | null) => void {
  quips.delete(pendingId);
  if (quips.size >= MAX_ENTRIES) {
    const oldest = quips.keys().next().value;
    if (oldest !== undefined) quips.delete(oldest);
  }
  const slot: Slot = { voiceKey };
  quips.set(pendingId, slot);
  return (text) => {
    if (text) slot.text = text;
  };
}

export function takeQuip(pendingId: string, voiceKey: string): string | undefined {
  const slot = quips.get(pendingId);
  quips.delete(pendingId);
  return slot?.voiceKey === voiceKey ? slot.text : undefined;
}

export function clearQuip(pendingId: string): void {
  quips.delete(pendingId);
}
