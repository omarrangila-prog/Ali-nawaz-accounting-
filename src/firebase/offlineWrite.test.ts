/**
 * Saving with no internet must not freeze.
 *
 * Firestore keeps the entry on the device at once; its promise only settles
 * when the server has it. Offline that is "never", so a save that waited on it
 * would spin forever and block the next one.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { settleWrite } from './dataAccess';

const never = () => new Promise<void>(() => {});
const setOnline = (v: boolean) =>
  Object.defineProperty(globalThis.navigator, 'onLine', { value: v, configurable: true });

afterEach(() => { setOnline(true); vi.useRealTimers(); });

describe('saving offline', () => {
  it('returns at once when offline, though the server has not answered', async () => {
    setOnline(false);
    await expect(settleWrite(never())).resolves.toBeUndefined();
  });

  it('waits for the server when online', async () => {
    let done = false;
    await settleWrite(new Promise<void>((r) => setTimeout(() => { done = true; r(); }, 20)));
    expect(done).toBe(true);
  });

  it('a connection that has gone quiet stops waiting after a few seconds, then not at all', async () => {
    vi.useFakeTimers();
    const first = settleWrite(never(), 4000);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(first).resolves.toBeUndefined();
    // The next save does not sit through another wait.
    await expect(settleWrite(never(), 4000)).resolves.toBeUndefined();
    // One write that gets through clears it.
    await settleWrite(Promise.resolve(), 4000);
  });

  it('a real error from the server still reaches the caller', async () => {
    await expect(settleWrite(Promise.reject(new Error('permission denied')))).rejects.toThrow('permission denied');
  });
});
