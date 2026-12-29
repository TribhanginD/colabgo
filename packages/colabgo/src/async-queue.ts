import { ColabGoError } from './errors.js';

/** Push-based async iterable queue used to stream kernel stdout frames as LLM tokens. */
export class AsyncQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private items: T[] = [];
  private waiters: Array<{
    resolve: (r: IteratorResult<T>) => void;
    reject: (e: unknown) => void;
  }> = [];
  private closed = false;
  private error: unknown;
  private onCloseCallbacks: Array<() => void> = [];

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: item, done: false });
    else this.items.push(item);
  }

  close(err?: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.error = err;
    for (const w of this.waiters.splice(0)) {
      if (err) w.reject(err);
      else w.resolve({ value: undefined as never, done: true });
    }
    for (const cb of this.onCloseCallbacks.splice(0)) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
  }

  onClose(cb: () => void): void {
    if (this.closed) cb();
    else this.onCloseCallbacks.push(cb);
  }

  next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      return Promise.resolve({ value: this.items.shift()!, done: false });
    }
    if (this.closed) {
      if (this.error) return Promise.reject(this.error);
      return Promise.resolve({ value: undefined as never, done: true });
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async return(): Promise<IteratorResult<T>> {
    this.close(new ColabGoError('CANCELLED', 'Stream closed by consumer.'));
    return { value: undefined as never, done: true };
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }
}
