/**
 * 聊天记录：内存里一圈，盘上一份 JSONL。
 * 记录只为一件事——她或你回头看刚才聊了什么；不参与决策，不重放事件。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface ChatImageRef {
  mime: string;
  name: string;
  /** 媒体目录下的文件名。 */
  file: string;
}

export interface ChatEntry {
  id: string;
  at: number;
  peerId: string;
  peerName: string;
  note: string;
  outgoing: boolean;
  text: string;
  image: ChatImageRef | null;
  /** 谁说的：她自己，还是她背后的人。老记录没有这个字段，按 coo 算。 */
  actor?: 'coo' | 'human';
}

export class ChatLog {
  private readonly rows: ChatEntry[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: {
      /** 现读：配置里改条数不用重建记录。 */
      limit: () => number;
      file?: string;
    },
  ) {}

  async load(): Promise<void> {
    if (!this.opts.file) return;
    try {
      const raw = await readFile(this.opts.file, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as ChatEntry;
          if (entry && typeof entry.id === 'string' && typeof entry.text === 'string') this.push(entry);
        } catch {
          // 单行写坏（断电、写了一半）就跳过，剩下的照常读。
        }
      }
    } catch {
      // 还没有记录文件。
    }
  }

  add(entry: ChatEntry): void {
    this.push(entry);
    if (!this.opts.file) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.queue = this.queue
      .then(async () => {
        await mkdir(dirname(this.opts.file!), { recursive: true });
        await appendFile(this.opts.file!, line, 'utf8');
      })
      .catch(() => {});
  }

  private push(entry: ChatEntry): void {
    this.rows.push(entry);
    const limit = Math.max(20, Math.trunc(this.opts.limit()) || 300);
    const over = this.rows.length - limit;
    if (over > 0) this.rows.splice(0, over);
  }

  list(limit?: number, peerId?: string): ChatEntry[] {
    const filtered = peerId ? this.rows.filter((r) => r.peerId === peerId) : this.rows;
    const n = Math.max(1, Math.min(limit ?? 50, 500));
    return filtered.slice(-n);
  }

  get size(): number {
    return this.rows.length;
  }
}
