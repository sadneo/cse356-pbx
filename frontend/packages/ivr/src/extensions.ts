import type { FlowDefinitionInput } from "./flow";

/**
 * Extension numbers a flow can ring (transfer targets and ring groups). The dashboard uses it to
 * refuse deleting an extension that a live call flow still depends on.
 */
export function collectExtensionNumbers(flow: Pick<FlowDefinitionInput, "nodes">): string[] {
  const numbers = new Set<string>();
  for (const node of Object.values(flow.nodes)) {
    if (node.type === "transfer" && node.target.kind === "extension") {
      numbers.add(node.target.extension);
    } else if (node.type === "ringGroup") {
      for (const extension of node.extensions) numbers.add(extension);
    }
  }
  return [...numbers];
}
