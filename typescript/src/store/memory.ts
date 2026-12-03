/** In-memory token store: the default, fine for single-process agents. */

import type { TokenStore } from './base';

interface Entry {
  value: string;
  expiresAt?: number;
}

export class MemoryTokenStore implements TokenStore {
  private data = new Map<string, Entry>();

  get(key: string): string | undefined {
    const entry = this.data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.data.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: string, ttlSeconds?: number): void {
    const now = Date.now();
    // Sweep expired entries so keys that are never read again (e.g. ones bound to a
    // rotated caller token) don't accumulate for the life of the process.
    this.data.forEach((entry, k) => {
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) this.data.delete(k);
    });
    const expiresAt = ttlSeconds !== undefined ? now + ttlSeconds * 1000 : undefined;
    this.data.set(key, { value, expiresAt });
  }

  delete(key: string): void {
    this.data.delete(key);
  }

  list(): string[] {
    const keys: string[] = [];
    this.data.forEach((entry, key) => {
      if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
        this.data.delete(key);
      } else {
        keys.push(key);
      }
    });
    return keys;
  }
}
