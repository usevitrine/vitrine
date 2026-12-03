import { notices } from './notices.svelte';
import { repairs } from './repairs.svelte';
import type { Repair } from './api';
// Live updates from the server (GET /api/events, Server-Sent Events): the
// download queue changed, and the files downloading right now. A dropped
// stream is opened again (the browser gives up by itself after an error answer
// - e.g. the proxy's 502 while the server restarts): soon, then less often
// (at most every 15 s), and at once when the app comes back on screen. While
// it's down, the files' progress is cleared (frozen bars looked like a stalled
// download); once it's back, pages catch up at once.

export interface FileProgress {
  search: number;
  post: number;
  read: number;
  total: number; // -1 if the site didn't say
  comic?: number; // a gallery: its comic
  pages?: number; // ... its pages
  done?: number; // ... and how many are stored
  site?: string; // a retried failed post (search 0): its site
  key?: string; // ... and "site/post"
}

class Live {
  /** Files downloading now. */
  files = $state<FileProgress[]>([]);
  /** Bytes per second per search: the server's average over the last 10 s (every byte, small files too). */
  speed = $state<Record<number, number>>({});
  /** Running searches waiting for one of their site's connections (its other downloads have them all). */
  waiting = $state<number[]>([]);
  /** Whether the stream is open (else pages fall back to polling). */
  connected = $state(false);

  private es: EventSource | null = null;
  private retryTimer = 0;
  private retries = 0;
  private staleTimer = 0;
  private listeners = new Set<() => void>();

  start() {
    if (this.es || typeof EventSource === 'undefined') return;
    this.open();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.es?.readyState === EventSource.CLOSED) {
        this.stop();
        this.open();
        this.emit(); // catch up on what happened while away
      }
    });
  }

  stop() {
    clearTimeout(this.retryTimer);
    this.es?.close();
    this.es = null;
    this.connected = false;
  }

  /** Calls fn whenever the download queue changes; returns the unsubscribe. */
  onDownloads(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private open() {
    const es = new EventSource('/api/events');
    this.es = es;
    es.onopen = () => {
      this.connected = true;
      notices.catchUp(); // (one that came just before the stream opened)
      repairs.load();
      if (this.retries > 0) this.emit(); // back after a drop: catch up
      this.retries = 0;
    };
    es.onerror = () => {
      this.connected = es.readyState === EventSource.OPEN;
      if (this.connected) return;
      // No frozen progress while there's no news: cleared once the stream is given up or has been
      // down a few seconds (a quick reconnect - the browser's own - keeps it).
      clearTimeout(this.staleTimer);
      if (es.readyState === EventSource.CLOSED) this.clearProgress();
      else this.staleTimer = window.setTimeout(() => !this.connected && this.clearProgress(), 3000);
      if (es.readyState === EventSource.CLOSED && this.es === es) {
        // The browser gave up: open it again ourselves, soon and then less often.
        clearTimeout(this.retryTimer);
        const wait = Math.min(15_000, 1000 * 2 ** this.retries);
        this.retries++;
        this.retryTimer = window.setTimeout(() => {
          if (this.es !== es) return;
          this.es = null;
          this.open();
        }, wait);
      } else {
        this.retries++; // (the browser is trying again itself)
      }
    };
    es.addEventListener('downloads', () => this.emit());
    es.addEventListener('notice', (e) => {
      try {
        const { boot, notices: list } = JSON.parse((e as MessageEvent).data);
        notices.fromServer(boot, list);
      } catch {
        /* ignore a bad message */
      }
    });
    es.addEventListener('repairs', (e) => {
      try {
        repairs.set(JSON.parse((e as MessageEvent).data) as Repair[]);
      } catch {
        /* ignore a bad message */
      }
    });
    es.addEventListener('notices-state', (e) => {
      try {
        const { read, cleared, forgets } = JSON.parse((e as MessageEvent).data);
        notices.state(read, cleared, forgets);
      } catch {
        /* ignore a bad message */
      }
    });
    es.addEventListener('progress', (e) => {
      try {
        this.files = JSON.parse((e as MessageEvent).data) as FileProgress[];
      } catch {
        /* ignore a bad message */
      }
    });
    es.addEventListener('speed', (e) => {
      try {
        this.speed = JSON.parse((e as MessageEvent).data) as Record<number, number>;
      } catch {
        /* ignore a bad message */
      }
    });
    es.addEventListener('waiting', (e) => {
      try {
        this.waiting = JSON.parse((e as MessageEvent).data) as number[];
      } catch {
        /* ignore a bad message */
      }
    });
  }

  private clearProgress() {
    this.files = [];
    this.speed = {};
    this.waiting = [];
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }
}

export const live = new Live();
