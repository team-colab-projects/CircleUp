import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
export class StorageSigner {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  constructor(private readonly python: string, private readonly script: string) {}
  private start() {
    if (this.child) return this.child;
    const child = spawn(this.python, [this.script, '--serve'], { windowsHide: true });
    this.child = child;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try {
        const result = JSON.parse(line);
        const request = this.pending.get(result.id);
        if (!request) return;
        clearTimeout(request.timer); this.pending.delete(result.id);
        if (result.error) request.reject(new Error(result.error)); else request.resolve(result.value);
      } catch { this.stop(); }
    });
    child.stderr.resume();
    child.stdin.on('error', () => { if (this.child === child) this.stop(); });
    child.on('error', () => { if (this.child === child) this.stop(); });
    child.on('exit', () => { if (this.child === child) this.stop(); });
    return child;
  }
  call<T>(req: object): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const child = this.start();
      const id = randomUUID();
      const timer = setTimeout(() => this.stop(), 30000);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      child.stdin.write(JSON.stringify({ ...req, id }) + '\n', error => { if (error && this.child === child) this.stop(); });
    });
  }
  stop() {
    const child = this.child; this.child = undefined;
    child?.kill();
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('Storage signer unavailable')); }
    this.pending.clear();
  }
}
