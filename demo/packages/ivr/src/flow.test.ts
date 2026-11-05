import { describe, expect, it } from 'vitest';
import { parseFlow } from './flow';
import type { FlowDefinitionInput } from './flow';

/** Small valid graph used as a starting point for mutation tests. */
function sampleFlow(): FlowDefinitionInput {
  return {
    schemaVersion: 1,
    entryNodeId: 'menu',
    nodes: {
      menu: {
        type: 'menu',
        id: 'menu',
        prompt: { kind: 'builtin', name: 'chime' },
        options: [
          { digit: '1', next: 'kitchen' },
          { digit: '9', next: 'voicemail' },
        ],
        onTimeout: 'voicemail',
      },
      kitchen: {
        type: 'transfer',
        id: 'kitchen',
        target: { kind: 'extension', extension: '101' },
        onNoAnswer: 'voicemail',
      },
      voicemail: { type: 'voicemail', id: 'voicemail', mailbox: 'general' },
    },
  };
}

describe('parseFlow', () => {
  it('accepts a play-then-voicemail starter without warnings', () => {
    const result = parseFlow({
      schemaVersion: 1,
      entryNodeId: 'greeting',
      nodes: {
        greeting: {
          type: 'play',
          id: 'greeting',
          audio: { kind: 'builtin', name: 'chime' },
          next: 'voicemail',
        },
        voicemail: { type: 'voicemail', id: 'voicemail' },
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.warnings).toEqual([]);
  });

  it('accepts a menu flow and applies defaults', () => {
    const result = parseFlow(sampleFlow());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const menu = result.flow.nodes.menu;
    expect(menu?.type).toBe('menu');
    if (menu?.type === 'menu') {
      expect(menu.timeoutMs).toBe(5000);
      expect(menu.maxAttempts).toBe(3);
    }
  });

  it('rejects an entry node that does not exist', () => {
    const flow = { ...sampleFlow(), entryNodeId: 'missing' };
    const result = parseFlow(flow);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((issue) => issue.message.includes('Entry node'))).toBe(true);
    }
  });

  it('rejects references to missing nodes', () => {
    const flow = sampleFlow();
    const kitchen = flow.nodes.kitchen;
    if (kitchen?.type === 'transfer') kitchen.onNoAnswer = 'nowhere';
    const result = parseFlow(flow);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((issue) => issue.message.includes('missing node "nowhere"'))).toBe(
        true,
      );
    }
  });

  it('rejects duplicate digits in a menu', () => {
    const flow = sampleFlow();
    const menu = flow.nodes.menu;
    if (menu?.type === 'menu') menu.options.push({ digit: '1', next: 'voicemail' });
    const result = parseFlow(flow);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((issue) => issue.message.includes('more than once'))).toBe(true);
    }
  });

  it('rejects loops that never wait for input', () => {
    const result = parseFlow({
      schemaVersion: 1,
      entryNodeId: 'a',
      nodes: {
        a: { type: 'play', id: 'a', audio: { kind: 'builtin', name: 'beep' }, next: 'b' },
        b: { type: 'play', id: 'b', audio: { kind: 'builtin', name: 'beep' }, next: 'a' },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((issue) => issue.message.includes('loop forever'))).toBe(true);
    }
  });

  it('allows loops that pass through a menu', () => {
    const result = parseFlow({
      schemaVersion: 1,
      entryNodeId: 'menu',
      nodes: {
        menu: {
          type: 'menu',
          id: 'menu',
          prompt: { kind: 'builtin', name: 'chime' },
          options: [{ digit: '1', next: 'again' }],
        },
        again: {
          type: 'play',
          id: 'again',
          audio: { kind: 'builtin', name: 'beep' },
          next: 'menu',
        },
      },
    });
    expect(result.ok).toBe(true);
  });

  it('warns about unreachable nodes without failing', () => {
    const flow = sampleFlow();
    flow.nodes.orphan = { type: 'hangup', id: 'orphan' };
    const result = parseFlow(flow);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.warnings.map((issue) => issue.message)).toContain(
        'Node "orphan" cannot be reached',
      );
    }
  });

  it('rejects nodes whose id differs from their key', () => {
    const flow = sampleFlow();
    flow.nodes.kitchen = { type: 'hangup', id: 'something-else' };
    const result = parseFlow(flow);
    expect(result.ok).toBe(false);
  });

  it('rejects an invalid time zone and inverted hours', () => {
    const flow = sampleFlow();
    flow.nodes.hours = {
      type: 'hours',
      id: 'hours',
      timezone: 'Mars/Olympus',
      windows: [{ days: ['mon'], open: '18:00', close: '09:00' }],
      open: 'menu',
      closed: 'voicemail',
    };
    const result = parseFlow(flow);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const messages = result.errors.map((issue) => issue.message).join('\n');
      expect(messages).toContain('Unknown time zone');
      expect(messages).toContain('Closing time must be later');
    }
  });

  it('keeps unsafe characters out of mailbox names and node ids', () => {
    const flow = sampleFlow();
    flow.nodes.voicemail = { type: 'voicemail', id: 'voicemail', mailbox: 'x; rm -rf /' };
    expect(parseFlow(flow).ok).toBe(false);
    expect(
      parseFlow({
        schemaVersion: 1,
        entryNodeId: 'bad id',
        nodes: {},
      }).ok,
    ).toBe(false);
  });
});
