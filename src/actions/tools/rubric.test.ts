import { test, expect, describe, beforeEach, afterEach, mock } from 'bun:test';
import {
  RUBRIC_TOOLS,
  sendMessage,
  checkInbox,
  ackMessage,
  queueTask,
  updateTask,
} from './rubric.ts';

type Captured = {
  url: string;
  method: string;
  body: unknown;
};

function installFetchMock(responder: (req: Captured) => Response): {
  calls: Captured[];
  restore: () => void;
} {
  const calls: Captured[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = mock(async (url: string, init?: RequestInit) => {
    const body =
      init?.body && typeof init.body === 'string'
        ? JSON.parse(init.body)
        : undefined;
    const captured: Captured = {
      url,
      method: init?.method ?? 'GET',
      body,
    };
    calls.push(captured);
    return responder(captured);
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function ok(body: unknown = { ok: true }): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('RUBRIC_TOOLS catalog', () => {
  test('exposes 5 tools with the expected names and rubric category', () => {
    expect(RUBRIC_TOOLS).toHaveLength(5);
    const names = RUBRIC_TOOLS.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'rubric_ack_message',
        'rubric_check_inbox',
        'rubric_queue_task',
        'rubric_send_message',
        'rubric_update_task',
      ].sort()
    );
    for (const t of RUBRIC_TOOLS) {
      expect(t.category).toBe('rubric');
      expect(typeof t.execute).toBe('function');
    }
  });
});

describe('rubric.sendMessage', () => {
  let restore: () => void;
  let calls: Captured[];

  beforeEach(() => {
    const m = installFetchMock(() => ok({ id: 'msg_1' }));
    restore = m.restore;
    calls = m.calls;
  });
  afterEach(() => restore());

  test('POSTs to /api/messages with from/to/text body', async () => {
    const result = await sendMessage({ from: 'jarvis', to: 'chad', text: 'ship it' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://localhost:5050/api/messages');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.body).toEqual({ from: 'jarvis', to: 'chad', text: 'ship it' });
    expect(result).toEqual({ id: 'msg_1' });
  });

  test('rejects unknown agent before issuing a request', async () => {
    await expect(
      sendMessage({ from: 'jarvis', to: 'wrong', text: 'oops' })
    ).rejects.toThrow(/Unknown RUBRIC agent/);
    expect(calls).toHaveLength(0);
  });

  test('honors RUBRIC_URL override', async () => {
    const old = process.env.RUBRIC_URL;
    process.env.RUBRIC_URL = 'http://example.test:9000';
    try {
      await sendMessage({ from: 'jarvis', to: 'chip', text: 'hi' });
      expect(calls[0]!.url).toBe('http://example.test:9000/api/messages');
    } finally {
      if (old === undefined) delete process.env.RUBRIC_URL;
      else process.env.RUBRIC_URL = old;
    }
  });
});

describe('rubric.checkInbox', () => {
  let restore: () => void;
  let calls: Captured[];

  beforeEach(() => {
    const m = installFetchMock(() => ok([]));
    restore = m.restore;
    calls = m.calls;
  });
  afterEach(() => restore());

  test('GETs /api/messages with agent query', async () => {
    await checkInbox({ agent: 'chad' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url).toBe('http://localhost:5050/api/messages?agent=chad');
  });

  test('appends status filter when provided', async () => {
    await checkInbox({ agent: 'chip', status: 'pending' });
    expect(calls[0]!.url).toBe(
      'http://localhost:5050/api/messages?agent=chip&status=pending'
    );
  });
});

describe('rubric.ackMessage', () => {
  let restore: () => void;
  let calls: Captured[];

  beforeEach(() => {
    const m = installFetchMock(() => ok({ ok: true }));
    restore = m.restore;
    calls = m.calls;
  });
  afterEach(() => restore());

  test('PUTs /api/messages/:id with status body', async () => {
    await ackMessage({ id: 'msg_1', status: 'read' });
    expect(calls[0]!.method).toBe('PUT');
    expect(calls[0]!.url).toBe('http://localhost:5050/api/messages/msg_1');
    expect(calls[0]!.body).toEqual({ status: 'read' });
  });

  test('URL-encodes the message id', async () => {
    await ackMessage({ id: 'msg/with slash', status: 'acked' });
    expect(calls[0]!.url).toBe(
      'http://localhost:5050/api/messages/msg%2Fwith%20slash'
    );
  });
});

describe('rubric.queueTask', () => {
  let restore: () => void;
  let calls: Captured[];

  beforeEach(() => {
    const m = installFetchMock(() => ok({ id: 'task_1' }));
    restore = m.restore;
    calls = m.calls;
  });
  afterEach(() => restore());

  test('POSTs to /api/tasks with full body', async () => {
    const result = await queueTask({
      from: 'jarvis',
      to: 'chad',
      title: 'Fix Kling bug',
      description: 'last frame regression',
      priority: 'high',
    });
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe('http://localhost:5050/api/tasks');
    expect(calls[0]!.body).toEqual({
      from: 'jarvis',
      to: 'chad',
      title: 'Fix Kling bug',
      description: 'last frame regression',
      priority: 'high',
    });
    expect(result).toEqual({ id: 'task_1' });
  });

  test('omits optional fields when not provided', async () => {
    await queueTask({ from: 'jarvis', to: 'chip', title: 'Quick lookup' });
    expect(calls[0]!.body).toEqual({
      from: 'jarvis',
      to: 'chip',
      title: 'Quick lookup',
    });
  });

  test('rejects unknown agent', async () => {
    await expect(
      queueTask({ from: 'jarvis', to: 'nobody', title: 'oops' })
    ).rejects.toThrow(/Unknown RUBRIC agent/);
  });
});

describe('rubric.updateTask', () => {
  let restore: () => void;
  let calls: Captured[];

  beforeEach(() => {
    const m = installFetchMock(() => ok({ ok: true }));
    restore = m.restore;
    calls = m.calls;
  });
  afterEach(() => restore());

  test('PUTs /api/tasks/:id with status + result body', async () => {
    await updateTask({ id: 'task_1', status: 'done', result: 'shipped' });
    expect(calls[0]!.method).toBe('PUT');
    expect(calls[0]!.url).toBe('http://localhost:5050/api/tasks/task_1');
    expect(calls[0]!.body).toEqual({
      id: 'task_1',
      status: 'done',
      result: 'shipped',
    });
  });
});

describe('rubric error handling', () => {
  test('throws with a useful message on non-2xx response', async () => {
    const m = installFetchMock(
      () => new Response('forbidden', { status: 403 })
    );
    try {
      await expect(
        sendMessage({ from: 'jarvis', to: 'chad', text: 'hi' })
      ).rejects.toThrow(/RUBRIC POST \/api\/messages failed \(403\): forbidden/);
    } finally {
      m.restore();
    }
  });
});

describe('RUBRIC_TOOLS execute adapters', () => {
  test('rubric_send_message returns JSON-encoded result on success', async () => {
    const m = installFetchMock(() => ok({ id: 'msg_42' }));
    try {
      const tool = RUBRIC_TOOLS.find((t) => t.name === 'rubric_send_message')!;
      const res = await tool.execute({
        from: 'jarvis',
        to: 'chad',
        text: 'hi',
      });
      expect(typeof res).toBe('string');
      expect(JSON.parse(res as string)).toEqual({ id: 'msg_42' });
    } finally {
      m.restore();
    }
  });

  test('rubric_send_message returns "Error: ..." string on failure', async () => {
    const m = installFetchMock(
      () => new Response('boom', { status: 500 })
    );
    try {
      const tool = RUBRIC_TOOLS.find((t) => t.name === 'rubric_send_message')!;
      const res = await tool.execute({
        from: 'jarvis',
        to: 'chad',
        text: 'hi',
      });
      expect(typeof res).toBe('string');
      expect(res).toMatch(/^Error: /);
    } finally {
      m.restore();
    }
  });

  test('rubric_update_task validates status enum', async () => {
    const tool = RUBRIC_TOOLS.find((t) => t.name === 'rubric_update_task')!;
    const res = await tool.execute({
      id: 'task_1',
      status: 'totally-invalid',
    });
    expect(res).toMatch(/^Error: status must be/);
  });

  test('rubric_ack_message validates status enum', async () => {
    const tool = RUBRIC_TOOLS.find((t) => t.name === 'rubric_ack_message')!;
    const res = await tool.execute({ id: 'm1', status: 'nope' });
    expect(res).toMatch(/^Error: status must be/);
  });
});
