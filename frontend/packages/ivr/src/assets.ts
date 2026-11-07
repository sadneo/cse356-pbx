import type { FlowDefinitionInput } from "./flow";
import type { AudioRef } from "./nodes";

/**
 * Ids of all uploaded audio assets a flow plays. The dashboard uses it to make sure a flow only
 * references the tenant's own assets and to block deleting an asset that is still in use.
 */
export function collectAssetIds(flow: Pick<FlowDefinitionInput, "nodes">): string[] {
  const ids = new Set<string>();
  const add = (ref: AudioRef | undefined): void => {
    if (ref?.kind === "asset") ids.add(ref.assetId.toLowerCase());
  };

  for (const node of Object.values(flow.nodes)) {
    switch (node.type) {
      case "menu":
        add(node.prompt);
        add(node.invalidPrompt);
        break;
      case "play":
        add(node.audio);
        break;
      case "hold":
        add(node.announce);
        break;
      case "voicemail":
        add(node.greeting);
        break;
      case "transfer":
      case "ringGroup":
      case "hours":
      case "hangup":
        break;
    }
  }
  return [...ids];
}
