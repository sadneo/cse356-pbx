import { z } from "zod";
import { type FlowNode, IVR_SCHEMA_VERSION, flowNodeSchema, nodeIdSchema } from "./nodes";

/**
 * A complete call flow: a graph of nodes keyed by id, starting at `entryNodeId`.
 * The structural schema is separate from the graph checks so both can be reused.
 */
const flowShapeSchema = z.object({
  schemaVersion: z.literal(IVR_SCHEMA_VERSION),
  entryNodeId: nodeIdSchema,
  nodes: z.record(nodeIdSchema, flowNodeSchema),
});

export interface FlowIssue {
  /** Dot-less path into the flow, for example ["nodes", "main", "options", 0, "next"]. */
  path: (string | number)[];
  message: string;
}

export interface FlowAnalysis {
  /** Problems that make the flow unusable. */
  errors: FlowIssue[];
  /** Suspicious but valid constructs, such as nodes nobody can reach. */
  warnings: FlowIssue[];
}

/** Ids of all nodes a node can continue to (its outgoing edges). */
export function referencedNodeIds(node: FlowNode): string[] {
  switch (node.type) {
    case "menu":
      return [
        ...node.options.map((option) => option.next),
        ...(node.onTimeout ? [node.onTimeout] : []),
      ];
    case "play":
      return node.next ? [node.next] : [];
    case "transfer":
    case "ringGroup":
      return node.onNoAnswer ? [node.onNoAnswer] : [];
    case "hold":
      return [node.next];
    case "hours":
      return [node.open, node.closed];
    case "voicemail":
    case "hangup":
      return [];
  }
}

/** Converts "HH:MM" into minutes since midnight. */
export function timeToMinutes(value: string): number {
  const [hours = "0", minutes = "0"] = value.split(":");
  return Number(hours) * 60 + Number(minutes);
}

/** Finds structural problems in a flow (dangling references, loops without input, ...). */
export function analyzeFlow(flow: z.infer<typeof flowShapeSchema>): FlowAnalysis {
  const errors: FlowIssue[] = [];
  const warnings: FlowIssue[] = [];
  const nodes = flow.nodes;

  if (!nodes[flow.entryNodeId]) {
    errors.push({
      path: ["entryNodeId"],
      message: `Entry node "${flow.entryNodeId}" does not exist`,
    });
  }

  for (const [key, node] of Object.entries(nodes)) {
    if (node.id !== key) {
      errors.push({
        path: ["nodes", key, "id"],
        message: `Node id "${node.id}" must match its key "${key}"`,
      });
    }

    for (const target of referencedNodeIds(node)) {
      if (!nodes[target]) {
        errors.push({
          path: ["nodes", key],
          message: `Node "${key}" points to missing node "${target}"`,
        });
      }
    }

    if (node.type === "menu") {
      const seen = new Set<string>();
      node.options.forEach((option, index) => {
        if (seen.has(option.digit)) {
          errors.push({
            path: ["nodes", key, "options", index, "digit"],
            message: `Digit "${option.digit}" is used more than once in menu "${key}"`,
          });
        }
        seen.add(option.digit);
      });
    }

    if (node.type === "hours") {
      node.windows.forEach((window, index) => {
        if (timeToMinutes(window.open) >= timeToMinutes(window.close)) {
          errors.push({
            path: ["nodes", key, "windows", index, "close"],
            message:
              "Closing time must be later than opening time (use two windows for overnight hours)",
          });
        }
      });
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: node.timezone });
      } catch {
        errors.push({
          path: ["nodes", key, "timezone"],
          message: `Unknown time zone "${node.timezone}"`,
        });
      }
    }
  }

  errors.push(...findLoopsWithoutInput(flow));

  const reachable = collectReachable(flow);
  for (const key of Object.keys(nodes)) {
    if (!reachable.has(key)) {
      warnings.push({ path: ["nodes", key], message: `Node "${key}" cannot be reached` });
    }
  }

  return { errors, warnings };
}

/**
 * A loop is only safe when it passes through a menu (the caller must press a key to continue).
 * Loops made of play/hold/hours nodes alone would keep a call busy forever.
 */
function findLoopsWithoutInput(flow: z.infer<typeof flowShapeSchema>): FlowIssue[] {
  const issues: FlowIssue[] = [];
  const nodes = flow.nodes;
  const state = new Map<string, "visiting" | "done">();

  const visit = (id: string, stack: string[]): void => {
    const node = nodes[id];
    if (!node || node.type === "menu") return; // Menus wait for input, which breaks the loop.
    if (state.get(id) === "done") return;
    if (state.get(id) === "visiting") {
      const loop = [...stack.slice(stack.indexOf(id)), id];
      issues.push({
        path: ["nodes", id],
        message: `Nodes ${loop.map((entry) => `"${entry}"`).join(" -> ")} loop forever without a menu`,
      });
      return;
    }
    state.set(id, "visiting");
    for (const target of referencedNodeIds(node)) visit(target, [...stack, id]);
    state.set(id, "done");
  };

  for (const id of Object.keys(nodes)) visit(id, []);
  return issues;
}

function collectReachable(flow: z.infer<typeof flowShapeSchema>): Set<string> {
  const reachable = new Set<string>();
  const queue = [flow.entryNodeId];
  while (queue.length > 0) {
    const id = queue.pop();
    if (id === undefined || reachable.has(id)) continue;
    const node = flow.nodes[id];
    if (!node) continue;
    reachable.add(id);
    queue.push(...referencedNodeIds(node));
  }
  return reachable;
}

/** Full schema: shape plus graph validation. Parsing applies defaults (timeouts, attempts, ...). */
export const flowDefinitionSchema = flowShapeSchema.superRefine((flow, ctx) => {
  for (const issue of analyzeFlow(flow).errors) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: issue.message, path: issue.path });
  }
});

export type FlowDefinition = z.infer<typeof flowDefinitionSchema>;
/** Shape accepted before defaults are applied (what editors and the database store). */
export type FlowDefinitionInput = z.input<typeof flowDefinitionSchema>;

export type ParseFlowResult =
  | { ok: true; flow: FlowDefinition; warnings: FlowIssue[] }
  | { ok: false; errors: FlowIssue[] };

/** Validates unknown JSON and returns either the normalized flow or a list of readable issues. */
export function parseFlow(input: unknown): ParseFlowResult {
  const result = flowDefinitionSchema.safeParse(input);
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map((issue) => ({
        path: issue.path.filter((part): part is string | number => typeof part !== "symbol"),
        message: issue.message,
      })),
    };
  }
  return { ok: true, flow: result.data, warnings: analyzeFlow(result.data).warnings };
}
