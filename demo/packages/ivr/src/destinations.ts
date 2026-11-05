/**
 * IVR nodes are addressed through the FreeSWITCH dialplan with synthetic destination numbers.
 * Each hop (play a prompt, transfer, branch on a digit) is a `transfer` to such a destination;
 * FreeSWITCH then asks the config service for the XML of exactly that node.
 *
 *   node~<flowVersionId>~<nodeId>              run a node
 *   dig~<flowVersionId>~<menuNodeId>~<digit>   resolve the key pressed in a menu
 */

/** Dialplan context used for all IVR node lookups. */
export const NODES_CONTEXT = 'nodes';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const NODE_ID = '[A-Za-z0-9_-]{1,40}';
const NODE_PATTERN = new RegExp(`^node~(${UUID})~(${NODE_ID})$`);
const DIGIT_PATTERN = new RegExp(`^dig~(${UUID})~(${NODE_ID})~(.*)$`);

export type ParsedDestination =
  | { kind: 'node'; flowVersionId: string; nodeId: string }
  | { kind: 'digit'; flowVersionId: string; menuNodeId: string; digit: string };

export function encodeNodeDestination(flowVersionId: string, nodeId: string): string {
  return `node~${flowVersionId}~${nodeId}`;
}

/**
 * Builds the destination used right after a menu prompt. `digitExpression` is typically the
 * FreeSWITCH channel variable expression `${ivr_digit}`, evaluated when the dialplan runs.
 */
export function encodeDigitDestination(
  flowVersionId: string,
  menuNodeId: string,
  digitExpression: string,
): string {
  return `dig~${flowVersionId}~${menuNodeId}~${digitExpression}`;
}

/** Parses a destination produced by the encode functions; returns null for anything else. */
export function parseDestination(value: string): ParsedDestination | null {
  const node = NODE_PATTERN.exec(value);
  if (node?.[1] && node[2]) {
    return { kind: 'node', flowVersionId: node[1].toLowerCase(), nodeId: node[2] };
  }
  const digit = DIGIT_PATTERN.exec(value);
  if (digit?.[1] && digit[2] !== undefined) {
    return {
      kind: 'digit',
      flowVersionId: digit[1].toLowerCase(),
      menuNodeId: digit[2],
      digit: digit[3] ?? '',
    };
  }
  return null;
}
