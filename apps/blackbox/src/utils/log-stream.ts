/**
 * LogStream - Crash-safe, append-only write stream with backpressure handling
 *
 * Encapsulates stream management for pipeline logging: opening in append mode,
 * handling backpressure via drain events, and proper cleanup on close.
 */

import type { WriteStream } from 'node:fs';
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Manages a single append-only log file stream
 */
export class LogStream {
  private readonly filePath: string;
  private stream: WriteStream | null = null;
  private _isOpen = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /**
   * Open the stream for writing (creates parent directories, opens in append mode)
   */
  async open(): Promise<void> {
    if (this._isOpen) {
      return;
    }

    // Ensure parent directory exists
    const dir = path.dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    return new Promise<void>((resolve, reject) => {
      this.stream = createWriteStream(this.filePath, {
        flags: 'a',
        encoding: 'utf8',
        autoClose: true,
      });

      this.stream.on('open', () => {
        this._isOpen = true;
        resolve();
      });

      this.stream.on('error', (err) => {
        console.error(`LogStream error for ${this.filePath}:`, err.message);
        this._isOpen = false;
        reject(err);
      });
    });
  }

  /**
   * Write text to the stream with backpressure handling
   */
  async write(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this._isOpen || !this.stream) {
        reject(new Error('LogStream not open'));
        return;
      }

      const stream = this.stream;
      let drainHandler: (() => void) | null = null;

      const cleanup = () => {
        if (drainHandler) {
          stream.removeListener('drain', drainHandler);
          drainHandler = null;
        }
      };

      const needsDrain = !stream.write(text, 'utf8', (error) => {
        cleanup();
        if (error) {
          reject(error);
        } else if (!needsDrain) {
          resolve();
        }
      });

      if (needsDrain) {
        drainHandler = () => {
          cleanup();
          resolve();
        };
        stream.once('drain', drainHandler);
      }
    });
  }

  /**
   * Close the stream (flush and close)
   */
  async close(): Promise<void> {
    if (!this._isOpen || !this.stream) {
      return;
    }

    return new Promise((resolve) => {
      this.stream!.end(() => {
        this._isOpen = false;
        this.stream = null;
        resolve();
      });
    });
  }

  /**
   * Check if the stream is currently open
   */
  get isOpen(): boolean {
    return this._isOpen;
  }

  /**
   * Get the file path this stream writes to
   */
  get path(): string {
    return this.filePath;
  }
}
