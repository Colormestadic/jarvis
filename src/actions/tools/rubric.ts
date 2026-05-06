/**
 * RUBRIC dispatch tool — Jarvis -> Chip/Chad/Chloe/Casper/Cecile.
 *
 * RUBRIC is the local agent messaging layer at http://localhost:5050
 * (override via RUBRIC_URL). Endpoints:
 *   POST /api/messages          — send message to a target agent
 *   GET  /api/messages?agent=X  — read agent's inbox
 *   PUT  /api/messages/:id      — update message status (read/acked)
 *   POST /api/tasks             — queue task
 *   PUT  /api/tasks/:id         — update task status (in-progress/done/failed)
 *
 * Five tool definitions exposed to the LLM:
 *   rubric_send_message
 *   rubric_check_inbox
 *   rubric_ack_message
 *   rubric_queue_task
 *   rubric_update_task
 */

import type { ToolDefinition } from './registry.ts';

const VALID_AGENTS = ['chip', 'chad', 'chloe', 'casper', 'cecile'] as const;
type RubricAgent = typeof VALID_AGENTS[number];

function rubricBase(): string {
  return process.env.RUBRIC_URL ?? 'http://localhost:5050';
}

async function rubric<T = unknown>(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(`${rubricBase()}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`RUBRIC ${method} ${path} failed (${res.status}): ${err}`);
  }
  return res.json() as Promise<T>;
}

function assertAgent(name: string): asserts name is RubricAgent {
  if (!VALID_AGENTS.includes(name as RubricAgent)) {
    throw new Error(`Unknown RUBRIC agent "${name}". Valid: ${VALID_AGENTS.join(', ')}`);
  }
}

// --- Tool implementations (exported for tests) ---

export async function sendMessage(args: { from: string; to: string; text: string }): Promise<unknown> {
  assertAgent(args.to);
  return rubric('POST', '/api/messages', args);
}

export async function checkInbox(args: { agent: string; status?: 'pending' | 'read' }): Promise<unknown> {
  assertAgent(args.agent);
  const qs = new URLSearchParams({ agent: args.agent });
  if (args.status) qs.set('status', args.status);
  return rubric('GET', `/api/messages?${qs.toString()}`);
}

export async function ackMessage(args: { id: string; status: 'read' | 'acked' }): Promise<unknown> {
  return rubric('PUT', `/api/messages/${encodeURIComponent(args.id)}`, { status: args.status });
}

export async function queueTask(args: {
  from: string;
  to: string;
  title: string;
  description?: string;
  priority?: 'low' | 'normal' | 'high';
}): Promise<unknown> {
  assertAgent(args.to);
  return rubric('POST', '/api/tasks', args);
}

export async function updateTask(args: {
  id: string;
  status: 'in-progress' | 'done' | 'failed';
  result?: string;
}): Promise<unknown> {
  return rubric('PUT', `/api/tasks/${encodeURIComponent(args.id)}`, args);
}

// --- ToolDefinition adapters (Jarvis registry shape) ---

function asString(v: unknown): string {
  if (typeof v !== 'string') throw new Error(`Expected string, got ${typeof v}`);
  return v;
}

function asOptionalString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new Error(`Expected string, got ${typeof v}`);
  return v;
}

export const RUBRIC_TOOLS: ToolDefinition[] = [
  {
    name: 'rubric_send_message',
    description:
      'Send a message to another CMS agent (chip, chad, chloe, casper, cecile) via RUBRIC at ' +
      'http://localhost:5050 (override via RUBRIC_URL). Use to delegate work, share context, ' +
      'or coordinate without Kevin in the loop.',
    category: 'rubric',
    parameters: {
      from: {
        type: 'string',
        description: 'Sender agent (typically "jarvis")',
        required: true,
      },
      to: {
        type: 'string',
        description: `Target agent: ${VALID_AGENTS.join('|')}`,
        required: true,
      },
      text: {
        type: 'string',
        description: 'Message body',
        required: true,
      },
    },
    execute: async (params) => {
      try {
        return JSON.stringify(
          await sendMessage({
            from: asString(params.from),
            to: asString(params.to),
            text: asString(params.text),
          })
        );
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  },
  {
    name: 'rubric_check_inbox',
    description:
      'Check messages addressed to a CMS agent. Use to see if Chad/Chloe/etc has replied to a delegation.',
    category: 'rubric',
    parameters: {
      agent: {
        type: 'string',
        description: 'Agent whose inbox to read',
        required: true,
      },
      status: {
        type: 'string',
        description: 'Optional filter: "pending" or "read"',
        required: false,
      },
    },
    execute: async (params) => {
      try {
        const statusRaw = asOptionalString(params.status);
        const status =
          statusRaw === 'pending' || statusRaw === 'read' ? statusRaw : undefined;
        return JSON.stringify(
          await checkInbox({
            agent: asString(params.agent),
            status,
          })
        );
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  },
  {
    name: 'rubric_ack_message',
    description: 'Mark a RUBRIC message as read or acked.',
    category: 'rubric',
    parameters: {
      id: {
        type: 'string',
        description: 'Message id from rubric_check_inbox',
        required: true,
      },
      status: {
        type: 'string',
        description: '"read" or "acked"',
        required: true,
      },
    },
    execute: async (params) => {
      try {
        const status = asString(params.status);
        if (status !== 'read' && status !== 'acked') {
          throw new Error(`status must be "read" or "acked", got "${status}"`);
        }
        return JSON.stringify(
          await ackMessage({ id: asString(params.id), status })
        );
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  },
  {
    name: 'rubric_queue_task',
    description:
      'Queue a task for a CMS agent. Use when the work is concrete and trackable ' +
      '(e.g. "Chad: fix the Kling first/last frame bug").',
    category: 'rubric',
    parameters: {
      from: {
        type: 'string',
        description: 'Originating agent (typically "jarvis")',
        required: true,
      },
      to: {
        type: 'string',
        description: `Target agent: ${VALID_AGENTS.join('|')}`,
        required: true,
      },
      title: {
        type: 'string',
        description: 'One-line task title',
        required: true,
      },
      description: {
        type: 'string',
        description: 'Longer detail / acceptance criteria',
        required: false,
      },
      priority: {
        type: 'string',
        description: '"low" | "normal" | "high"',
        required: false,
      },
    },
    execute: async (params) => {
      try {
        const priorityRaw = asOptionalString(params.priority);
        const priority =
          priorityRaw === 'low' || priorityRaw === 'normal' || priorityRaw === 'high'
            ? priorityRaw
            : undefined;
        return JSON.stringify(
          await queueTask({
            from: asString(params.from),
            to: asString(params.to),
            title: asString(params.title),
            description: asOptionalString(params.description),
            priority,
          })
        );
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  },
  {
    name: 'rubric_update_task',
    description: 'Update a queued RUBRIC task: mark in-progress, done, or failed.',
    category: 'rubric',
    parameters: {
      id: {
        type: 'string',
        description: 'Task id',
        required: true,
      },
      status: {
        type: 'string',
        description: '"in-progress" | "done" | "failed"',
        required: true,
      },
      result: {
        type: 'string',
        description: 'One-line outcome summary',
        required: false,
      },
    },
    execute: async (params) => {
      try {
        const status = asString(params.status);
        if (status !== 'in-progress' && status !== 'done' && status !== 'failed') {
          throw new Error(
            `status must be "in-progress", "done", or "failed", got "${status}"`
          );
        }
        return JSON.stringify(
          await updateTask({
            id: asString(params.id),
            status,
            result: asOptionalString(params.result),
          })
        );
      } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  },
];
