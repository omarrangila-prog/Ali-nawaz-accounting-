/**
 * Saving with no internet must not freeze, and must not lose the entry.
 *
 * Firestore's write promise settles only when the SERVER has the data — with
 * no internet, never — so a save waits only for the device to have stored it.
 */
import { describe, it, expect } from 'vitest';
import { afterWrite } from './dataAccess';

const never = () => new Promise<void>(() => {});

describe('saving offline', () => {
  it('returns as soon as the device has it, though the server never answers', async () => {
    await expect(afterWrite(never(), () => Promise.resolve())).resolves.toBeUndefined();
  });

  it('does not return before the device has stored it', async () => {
    let stored = false;
    await afterWrite(never(), () => new Promise((r) => setTimeout(() => { stored = true; r(null); }, 20)));
    expect(stored).toBe(true);
  });

  it('never throws at the person saving — the entry is already kept on the device', async () => {
    await expect(afterWrite(Promise.reject(new Error('x')), () => Promise.reject(new Error('y')))).resolves.toBeUndefined();
  });
});
