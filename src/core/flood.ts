// Is a conversation being flooded? Pure: the caller counts the customer's messages in each window
// (up to and including the one being handled).
export type FloodWindow = { seconds: number; maxMessages: number };

export function floodedWindow(counts: readonly number[], windows: readonly FloodWindow[]): FloodWindow | null {
  return windows.find((w, i) => (counts[i] ?? 0) > w.maxMessages) ?? null;
}
