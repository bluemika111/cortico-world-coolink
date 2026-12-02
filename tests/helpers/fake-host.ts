/** World 测试共用的假宿主：记录推送的事件与投递口径。 */
import type { EventEnvelope, PushOptions, WorldHost } from 'cortico/core/types.ts';

export class FakeHost {
  events: EventEnvelope[] = [];
  pushOpts: Array<PushOptions | undefined> = [];

  store = {
    get: () => undefined,
    latestCursor: () => 0,
    range: () => [],
    around: () => [],
    grep: () => [],
  };

  blob = () => null;
  modelFacts = {};
  log = {
    child() {
      return this;
    },
    info() {},
    warn() {},
    error() {},
    debug() {},
    trace() {},
    emit() {},
  };

  async pushEvent(e: Omit<EventEnvelope, 'cursor'>, opts?: PushOptions): Promise<EventEnvelope> {
    const full = { ...e, cursor: this.events.length + 1 } as EventEnvelope;
    this.events.push(full);
    this.pushOpts.push(opts);
    return full;
  }

  async pushDeferred(): Promise<void> {}

  async withdrawPending(): Promise<boolean> {
    return false;
  }

  async drainPendingEvents(): Promise<EventEnvelope[]> {
    return [];
  }

  reportUsage(): void {}

  /** 交给 World.start 用；形状不全，测试只用到 pushEvent 与 log。 */
  asHost(): WorldHost {
    return this as unknown as WorldHost;
  }
}
