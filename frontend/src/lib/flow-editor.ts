import type { FlowDefinitionInput, FlowNodeType } from '@pbx/ivr';

/** Pure helpers behind the call flow editor, kept out of the component so they can be tested. */

export type EditorFlow = FlowDefinitionInput;
export type EditorNode = EditorFlow['nodes'][string];

export const NODE_TYPE_LABELS: Record<FlowNodeType, string> = {
  menu: 'Menu (press a key)',
  play: 'Play a message',
  transfer: 'Transfer to a phone',
  ringGroup: 'Ring group',
  hold: 'Hold with music',
  voicemail: 'Voicemail',
  hours: 'Opening hours',
  hangup: 'Hang up',
};

export const NODE_TYPES = Object.keys(NODE_TYPE_LABELS) as FlowNodeType[];

/** First free id of the form "<type>-<n>", for example "menu-2". */
export function newNodeId(flow: EditorFlow, type: FlowNodeType): string {
  for (let counter = 1; ; counter += 1) {
    const candidate = `${type}-${counter}`;
    if (!(candidate in flow.nodes)) return candidate;
  }
}

export interface NewNodeContext {
  timezone: string;
  /** Used for required "next" references so a fresh node is valid as soon as it is added. */
  defaultTarget: string;
}

/** A node with sensible defaults for its type. */
export function createNode(type: FlowNodeType, id: string, context: NewNodeContext): EditorNode {
  switch (type) {
    case 'menu':
      return {
        type,
        id,
        prompt: { kind: 'builtin', name: 'chime' },
        options: [{ digit: '1', next: context.defaultTarget }],
      };
    case 'play':
      return { type, id, audio: { kind: 'builtin', name: 'chime' } };
    case 'transfer':
      return { type, id, target: { kind: 'extension', extension: '' } };
    case 'ringGroup':
      return { type, id, extensions: [] };
    case 'hold':
      return { type, id, durationSec: 15, next: context.defaultTarget };
    case 'voicemail':
      return { type, id, mailbox: 'general' };
    case 'hours':
      return {
        type,
        id,
        timezone: context.timezone,
        windows: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], open: '09:00', close: '17:00' }],
        open: context.defaultTarget,
        closed: context.defaultTarget,
      };
    case 'hangup':
      return { type, id };
  }
}

/** Adds a node; the first node of an empty flow becomes the entry point. */
export function addNode(
  flow: EditorFlow,
  type: FlowNodeType,
  context: Omit<NewNodeContext, 'defaultTarget'>,
): { flow: EditorFlow; id: string } {
  const id = newNodeId(flow, type);
  const existing = Object.keys(flow.nodes);
  const node = createNode(type, id, {
    ...context,
    defaultTarget: flow.entryNodeId || existing[0] || id,
  });
  return {
    flow: {
      ...flow,
      entryNodeId: flow.entryNodeId && flow.entryNodeId in flow.nodes ? flow.entryNodeId : id,
      nodes: { ...flow.nodes, [id]: node },
    },
    id,
  };
}

/**
 * Removes a node and everything that pointed at it. Optional links are cleared and menu options
 * are dropped; links that a node cannot work without (hold, opening hours) become empty so the
 * validation messages tell the user to pick a new target.
 */
export function removeNode(flow: EditorFlow, id: string): EditorFlow {
  const nodes: EditorFlow['nodes'] = {};
  for (const [key, node] of Object.entries(flow.nodes)) {
    if (key === id) continue;
    nodes[key] = clearReferences(node, id);
  }
  const remaining = Object.keys(nodes);
  return {
    ...flow,
    entryNodeId: flow.entryNodeId === id ? (remaining[0] ?? '') : flow.entryNodeId,
    nodes,
  };
}

function clearReferences(node: EditorNode, removedId: string): EditorNode {
  const optional = (value: string | undefined): string | undefined =>
    value === removedId ? undefined : value;
  const required = (value: string): string => (value === removedId ? '' : value);

  switch (node.type) {
    case 'menu':
      return {
        ...node,
        options: node.options.filter((option) => option.next !== removedId),
        onTimeout: optional(node.onTimeout),
      };
    case 'play':
      return { ...node, next: optional(node.next) };
    case 'transfer':
    case 'ringGroup':
      return { ...node, onNoAnswer: optional(node.onNoAnswer) };
    case 'hold':
      return { ...node, next: required(node.next) };
    case 'hours':
      return { ...node, open: required(node.open), closed: required(node.closed) };
    case 'voicemail':
    case 'hangup':
      return node;
  }
}

/** Digits not yet used by a menu, in keypad order. */
export function nextFreeDigit(used: string[]): string | undefined {
  return ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '*', '#'].find(
    (digit) => !used.includes(digit),
  );
}

/** Short text for node pickers, for example "Main menu (menu-1)". */
export function describeNode(node: EditorNode): string {
  return node.label ? `${node.label} (${node.id})` : node.id;
}
