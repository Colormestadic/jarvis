import { test, expect, describe } from 'bun:test';
import { LLMManager } from './manager.ts';
import type {
  LLMProvider,
  LLMMessage,
  LLMResponse,
  LLMStreamEvent,
} from './provider.ts';

function makeProvider(
  name: string,
  reply: string,
  opts: { fail?: boolean; failMsg?: string } = {}
): LLMProvider {
  return {
    name,
    listModels: async () => [`${name}-model`],
    chat: async (): Promise<LLMResponse> => {
      if (opts.fail) {
        throw new Error(opts.failMsg ?? `${name} failed`);
      }
      return {
        content: reply,
        tool_calls: [],
        usage: { input_tokens: 1, output_tokens: 1 },
        model: `${name}-model`,
        finish_reason: 'stop',
      };
    },
    async *stream(): AsyncIterable<LLMStreamEvent> {
      if (opts.fail) {
        yield { type: 'error', error: opts.failMsg ?? `${name} failed` };
        return;
      }
      yield { type: 'text', text: reply };
      yield {
        type: 'done',
        response: {
          content: reply,
          tool_calls: [],
          usage: { input_tokens: 1, output_tokens: 1 },
          model: `${name}-model`,
          finish_reason: 'stop',
        },
      };
    },
  };
}

const SAMPLE: LLMMessage[] = [{ role: 'user', content: 'hi' }];

describe('LLMManager.setRoutingMap', () => {
  test('throws when target provider is not registered', () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'p'));
    expect(() => m.setRoutingMap({ classifier: 'haiku' })).toThrow(
      /Routing target 'haiku' for category 'classifier' not registered/
    );
  });

  test('round-trips the configured map', () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'p'));
    m.registerProvider(makeProvider('haiku', 'h'));
    m.setRoutingMap({ classifier: 'haiku' });
    expect(m.getRoutingMap()).toEqual({ classifier: 'haiku' });
  });

  test('returns a copy (mutation does not leak)', () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'p'));
    m.registerProvider(makeProvider('haiku', 'h'));
    m.setRoutingMap({ classifier: 'haiku' });
    const snap = m.getRoutingMap();
    snap.classifier = 'primary';
    expect(m.getRoutingMap()).toEqual({ classifier: 'haiku' });
  });
});

describe('LLMManager.chatFor', () => {
  test('routes to the mapped provider when the category is registered', async () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'PRIMARY'));
    m.registerProvider(makeProvider('haiku', 'HAIKU'));
    m.setPrimary('primary');
    m.setRoutingMap({ classifier: 'haiku' });

    const response = await m.chatFor('classifier', SAMPLE);
    expect(response.content).toBe('HAIKU');
    expect(response.model).toBe('haiku-model');
  });

  test('falls back to chat() when the category is not in the routing map', async () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'PRIMARY'));
    m.registerProvider(makeProvider('haiku', 'HAIKU'));
    m.setPrimary('primary');
    m.setRoutingMap({ classifier: 'haiku' });

    // 'extractor' is NOT mapped — should hit primary.
    const response = await m.chatFor('extractor', SAMPLE);
    expect(response.content).toBe('PRIMARY');
  });

  test('falls back to chat() when no routing map is configured', async () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'PRIMARY'));
    m.setPrimary('primary');

    const response = await m.chatFor('classifier', SAMPLE);
    expect(response.content).toBe('PRIMARY');
  });

  test('uses fallback chain if the routed target fails (transient error)', async () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'PRIMARY'));
    m.registerProvider(
      makeProvider('haiku', 'HAIKU', { fail: true, failMsg: '503 temporarily unavailable' })
    );
    m.setPrimary('primary');
    m.setFallbackChain([]);
    m.setRoutingMap({ classifier: 'haiku' });

    // haiku is the routed target but fails; primary acts as fallback.
    const response = await m.chatFor('classifier', SAMPLE);
    expect(response.content).toBe('PRIMARY');
  });

  test('does not call the routed provider for unrouted categories', async () => {
    let haikuCalls = 0;
    const haiku: LLMProvider = {
      name: 'haiku',
      listModels: async () => ['haiku-model'],
      chat: async () => {
        haikuCalls += 1;
        return {
          content: 'HAIKU',
          tool_calls: [],
          usage: { input_tokens: 1, output_tokens: 1 },
          model: 'haiku-model',
          finish_reason: 'stop',
        };
      },
      async *stream() {
        yield { type: 'text', text: 'HAIKU' };
      },
    };

    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'PRIMARY'));
    m.registerProvider(haiku);
    m.setPrimary('primary');
    m.setRoutingMap({ classifier: 'haiku' });

    await m.chatFor('not-mapped', SAMPLE);
    expect(haikuCalls).toBe(0);
  });
});

describe('LLMManager.streamFor', () => {
  test('routes streaming calls to the mapped provider', async () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'PRIMARY'));
    m.registerProvider(makeProvider('haiku', 'HAIKU'));
    m.setPrimary('primary');
    m.setRoutingMap({ classifier: 'haiku' });

    const events: string[] = [];
    for await (const ev of m.streamFor('classifier', SAMPLE)) {
      if (ev.type === 'text') events.push(ev.text);
    }
    expect(events.join('')).toBe('HAIKU');
  });

  test('falls back to stream() when category is not mapped', async () => {
    const m = new LLMManager();
    m.registerProvider(makeProvider('primary', 'PRIMARY'));
    m.registerProvider(makeProvider('haiku', 'HAIKU'));
    m.setPrimary('primary');
    m.setRoutingMap({ classifier: 'haiku' });

    const events: string[] = [];
    for await (const ev of m.streamFor('not-mapped', SAMPLE)) {
      if (ev.type === 'text') events.push(ev.text);
    }
    expect(events.join('')).toBe('PRIMARY');
  });
});
