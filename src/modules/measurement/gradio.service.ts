import { Injectable, Logger } from '@nestjs/common';
import fs from 'node:fs/promises';
import path from 'node:path';

@Injectable()
export class GradioService {
  private readonly logger = new Logger(GradioService.name);
  private clients = new Map<string, { client: any; at: number }>();

  /**
   * How long a connection is reused. A Space that restarts (a push, a crash,
   * HF moving it) leaves a connection to a copy that no longer exists, and a
   * call on it waits until the time limit. Reconnecting this often bounds
   * that to calls made in the first minutes after a restart; callers also
   * drop the connection after any failure (clearClient).
   */
  static readonly MAX_AGE_MS = 30 * 60 * 1000;

  /**
   * Get or initialize Gradio Client for a specific space.
   * Each space gets its own cached client.
   */
  async getClient(spaceId: string): Promise<any> {
    const existing = this.clients.get(spaceId);
    if (existing && Date.now() - existing.at < GradioService.MAX_AGE_MS) {
      return existing.client;
    }

    this.logger.log(`Connecting to Gradio space: ${spaceId}`);

    // Dynamic import for ESM module
    const { Client } = await import('@gradio/client');

    const client = await Client.connect(spaceId, {
      token: `hf_${process.env.HUGGING_FACE_TOKEN}`,
    });

    this.clients.set(spaceId, { client, at: Date.now() });
    this.logger.log(`Connected to Gradio space: ${spaceId}`);
    return client;
  }

  /**
   * Clear a cached client (useful if a connection goes stale).
   */
  clearClient(spaceId: string) {
    this.clients.delete(spaceId);
  }

  /**
   * Convert Node Buffer to Blob (for Gradio inputs)
   */
  bufferToBlob(
    buffer: Buffer,
    mime: string = 'application/octet-stream',
  ): Blob {
    const uint8 = new Uint8Array(buffer);
    return new Blob([uint8], { type: mime });
  }

  /**
   * Create a 1x1 black PNG blob as a placeholder for Required image params
   * that the model doesn't actually use (e.g. LightGBM tabular-only mode).
   */
  createPlaceholderImage(): Blob {
    // Minimal valid 1x1 black PNG (67 bytes)
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQAB' +
        'Nl7BcQAAAABJRU5ErkJggg==',
      'base64',
    );
    return new Blob([png], { type: 'image/png' });
  }

  /**
   * Save a file to a temporary folder
   */
  async saveFile(
    fileData: { path: string } | null,
    destDir = 'tmp',
  ): Promise<string | null> {
    if (!fileData || !fileData.path) return null;

    await fs.mkdir(destDir, { recursive: true });
    const fileName = path.basename(fileData.path);
    const dest = path.join(destDir, fileName);

    try {
      const content = await fs.readFile(fileData.path);
      await fs.writeFile(dest, content);
      return dest;
    } catch {
      return fileData.path;
    }
  }
}
