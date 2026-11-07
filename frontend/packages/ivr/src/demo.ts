import type { FlowDefinitionInput } from './flow';

/** Smallest useful flow: a chime, then the caller can leave a message. */
export function buildBlankFlow(): FlowDefinitionInput {
  return {
    schemaVersion: 1,
    entryNodeId: 'greeting',
    nodes: {
      greeting: {
        type: 'play',
        id: 'greeting',
        label: 'Greeting',
        audio: { kind: 'builtin', name: 'chime' },
        next: 'voicemail',
      },
      voicemail: {
        type: 'voicemail',
        id: 'voicemail',
        label: 'Leave a message',
        mailbox: 'general',
      },
    },
  };
}

export interface DemoFlowOptions {
  /** Extension that "press 1" rings, usually the kitchen phone. */
  kitchenExtension: string;
  /** Extension that "press 2" rings, usually the counter phone. */
  counterExtension: string;
  /** IANA time zone used for the opening hours check. */
  timezone: string;
  /** Optional uploaded greeting; falls back to a chime when omitted. */
  greetingAssetId?: string;
}

/**
 * Builds the demo pizza-shop flow used by seed data, tests and the "new flow" button:
 *
 *   hours -> open:   menu (1 kitchen, 2 counter ring group, 3 hold then counter, 9 voicemail)
 *         -> closed: closed message -> voicemail
 */
export function buildDemoFlow(options: DemoFlowOptions): FlowDefinitionInput {
  const greeting = options.greetingAssetId
    ? ({ kind: 'asset', assetId: options.greetingAssetId } as const)
    : ({ kind: 'builtin', name: 'chime' } as const);

  return {
    schemaVersion: 1,
    entryNodeId: 'hours',
    nodes: {
      hours: {
        type: 'hours',
        id: 'hours',
        label: 'Opening hours',
        timezone: options.timezone,
        windows: [
          { days: ['mon', 'tue', 'wed', 'thu', 'sun'], open: '10:00', close: '22:00' },
          { days: ['fri', 'sat'], open: '10:00', close: '24:00' },
        ],
        open: 'main-menu',
        closed: 'closed-message',
      },
      'main-menu': {
        type: 'menu',
        id: 'main-menu',
        label: 'Main menu',
        prompt: greeting,
        options: [
          { digit: '1', next: 'kitchen' },
          { digit: '2', next: 'counter-group' },
          { digit: '3', next: 'please-hold' },
          { digit: '9', next: 'voicemail' },
        ],
        onTimeout: 'counter-group',
      },
      kitchen: {
        type: 'transfer',
        id: 'kitchen',
        label: 'Kitchen phone',
        target: { kind: 'extension', extension: options.kitchenExtension },
        onNoAnswer: 'voicemail',
      },
      'counter-group': {
        type: 'ringGroup',
        id: 'counter-group',
        label: 'Counter and kitchen',
        extensions: [options.counterExtension, options.kitchenExtension],
        strategy: 'simultaneous',
        onNoAnswer: 'voicemail',
      },
      'please-hold': {
        type: 'hold',
        id: 'please-hold',
        label: 'Hold with music',
        announce: { kind: 'builtin', name: 'chime' },
        durationSec: 15,
        next: 'counter-group',
      },
      voicemail: {
        type: 'voicemail',
        id: 'voicemail',
        label: 'Leave a message',
        mailbox: 'general',
      },
      'closed-message': {
        type: 'play',
        id: 'closed-message',
        label: 'We are closed',
        audio: { kind: 'builtin', name: 'chime' },
        next: 'voicemail',
      },
    },
  };
}
