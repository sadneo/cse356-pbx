"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  and,
  asc,
  audioAssets,
  desc,
  eq,
  extensions,
  getDatabase,
  inArray,
  ivrFlowVersions,
  ivrFlows,
  phoneNumbers,
} from "@pbx/db";
import { buildBlankFlow, buildDemoFlow, canonicalJson, collectAssetIds, parseFlow } from "@pbx/ivr";
import { type ActionState, fail, invalid, succeed } from "@/lib/action-state";
import { runManagerAction } from "@/lib/actions";
import { isUniqueViolation } from "@/lib/db-errors";
import { formString, uuidSchema } from "@/lib/validation";

const flowNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name")
  .max(60, "Use at most 60 characters");

const createSchema = z.object({
  name: flowNameSchema,
  template: z.enum(["blank", "pizza"]),
});

export async function createFlowAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant, user }) => {
    const parsed = createSchema.safeParse({
      name: formString(formData, "name"),
      template: formString(formData, "template") || "blank",
    });
    if (!parsed.success) return invalid(parsed.error);

    const db = getDatabase();
    let definition = buildBlankFlow();
    if (parsed.data.template === "pizza") {
      const staff = await db
        .select({ number: extensions.number })
        .from(extensions)
        .where(and(eq(extensions.tenantId, tenant.id), eq(extensions.enabled, true)))
        .orderBy(asc(extensions.number))
        .limit(2);
      const [first, second] = staff;
      if (!first)
        return fail("Create at least one extension first; the starter menu rings your staff.");
      definition = buildDemoFlow({
        kitchenExtension: first.number,
        counterExtension: (second ?? first).number,
        timezone: tenant.timezone,
      });
    }

    let flowId: string;
    try {
      flowId = await db.transaction(async (tx) => {
        const [flow] = await tx
          .insert(ivrFlows)
          .values({ tenantId: tenant.id, name: parsed.data.name })
          .returning({ id: ivrFlows.id });
        if (!flow) throw new Error("Flow insert returned no row");
        await tx
          .insert(ivrFlowVersions)
          .values({ flowId: flow.id, version: 1, definition, createdBy: user.id });
        return flow.id;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return fail("A flow with this name already exists.", { name: "Already in use" });
      }
      throw error;
    }
    revalidatePath("/dashboard/flows");
    // Opens the editor of the new flow (throws a redirect, so nothing after it runs).
    redirect(`/dashboard/flows/${flowId}`);
  });
}

const renameSchema = z.object({
  flowId: uuidSchema,
  name: flowNameSchema,
  description: z.string().trim().max(200, "Use at most 200 characters"),
});

export async function renameFlowAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = renameSchema.safeParse({
      flowId: formString(formData, "flowId"),
      name: formString(formData, "name"),
      description: formString(formData, "description"),
    });
    if (!parsed.success) return invalid(parsed.error);

    try {
      await getDatabase()
        .update(ivrFlows)
        .set({
          name: parsed.data.name,
          description: parsed.data.description || null,
          updatedAt: new Date(),
        })
        .where(and(eq(ivrFlows.id, parsed.data.flowId), eq(ivrFlows.tenantId, tenant.id)));
    } catch (error) {
      if (isUniqueViolation(error)) return fail("A flow with this name already exists.");
      throw error;
    }
    revalidatePath("/dashboard/flows");
    revalidatePath(`/dashboard/flows/${parsed.data.flowId}`);
    return succeed("Saved.");
  });
}

export async function deleteFlowAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const result = await runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, "flowId"));
    if (!id.success) return fail("Unknown flow.");

    const db = getDatabase();
    const assigned = await db
      .select({ e164: phoneNumbers.e164 })
      .from(phoneNumbers)
      .where(and(eq(phoneNumbers.ivrFlowId, id.data), eq(phoneNumbers.tenantId, tenant.id)));
    if (assigned.length > 0) {
      return fail(
        `Used by ${assigned.map((entry) => entry.e164).join(", ")}. Point those numbers at another flow first.`,
      );
    }
    await db
      .delete(ivrFlows)
      .where(and(eq(ivrFlows.id, id.data), eq(ivrFlows.tenantId, tenant.id)));
    return succeed("Flow deleted.");
  });

  revalidatePath("/dashboard/flows");
  return result;
}

/** Upper bound for a flow document; real flows are a few kilobytes. */
const MAX_DEFINITION_CHARS = 256 * 1024;

const saveSchema = z.object({
  flowId: uuidSchema,
  publish: z.enum(["true", "false"]),
  definition: z.string().min(2).max(MAX_DEFINITION_CHARS, "The flow is too large"),
});

/**
 * Saves the editor content as a new immutable version and optionally publishes it. Calls that are
 * already running keep their old version because every node destination contains the version id.
 */
export async function saveFlowAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant, user }) => {
    const parsedForm = saveSchema.safeParse({
      flowId: formString(formData, "flowId"),
      publish: formString(formData, "publish") || "false",
      definition: formString(formData, "definition"),
    });
    if (!parsedForm.success) return invalid(parsedForm.error);

    let json: unknown;
    try {
      json = JSON.parse(parsedForm.data.definition);
    } catch {
      return fail("The flow could not be read. Reload the page and try again.");
    }
    const flow = parseFlow(json);
    if (!flow.ok) {
      return fail(
        `The flow has problems: ${flow.errors
          .slice(0, 3)
          .map((issue) => issue.message)
          .join("; ")}`,
      );
    }

    const db = getDatabase();
    const [owned] = await db
      .select({ id: ivrFlows.id })
      .from(ivrFlows)
      .where(and(eq(ivrFlows.id, parsedForm.data.flowId), eq(ivrFlows.tenantId, tenant.id)))
      .limit(1);
    if (!owned) return fail("Unknown flow.");

    // A flow may only play audio of its own business.
    const assetIds = collectAssetIds(flow.flow);
    if (assetIds.length > 0) {
      const found = await db
        .select({ id: audioAssets.id })
        .from(audioAssets)
        .where(and(eq(audioAssets.tenantId, tenant.id), inArray(audioAssets.id, assetIds)));
      if (found.length !== assetIds.length) {
        return fail("The flow uses an audio file that does not exist anymore.");
      }
    }

    const publish = parsedForm.data.publish === "true";
    try {
      const outcome = await db.transaction(async (tx) => {
        const [latest] = await tx
          .select()
          .from(ivrFlowVersions)
          .where(eq(ivrFlowVersions.flowId, owned.id))
          .orderBy(desc(ivrFlowVersions.version))
          .limit(1);

        const unchanged = latest && canonicalJson(latest.definition) === canonicalJson(flow.flow);
        let version = latest?.version ?? 0;
        if (!unchanged) {
          version += 1;
          await tx
            .insert(ivrFlowVersions)
            .values({ flowId: owned.id, version, definition: flow.flow, createdBy: user.id });
        }
        await tx
          .update(ivrFlows)
          .set({ updatedAt: new Date(), ...(publish ? { publishedVersion: version } : {}) })
          .where(eq(ivrFlows.id, owned.id));
        return { version, unchanged: Boolean(unchanged) };
      });

      revalidatePath(`/dashboard/flows/${owned.id}`);
      revalidatePath("/dashboard/flows");
      const saved = outcome.unchanged
        ? `No changes since version ${outcome.version}.`
        : `Saved as version ${outcome.version}.`;
      return succeed(publish ? `${saved} Published: new calls use it now.` : saved);
    } catch (error) {
      if (isUniqueViolation(error))
        return fail("Someone else saved this flow at the same time. Reload and retry.");
      throw error;
    }
  });
}

const publishSchema = z.object({
  flowId: uuidSchema,
  /** "none" takes the flow offline (it becomes a draft). */
  version: z.union([z.literal("none"), z.coerce.number().int().min(1)]),
});

export async function publishVersionAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const parsed = publishSchema.safeParse({
      flowId: formString(formData, "flowId"),
      version: formString(formData, "version"),
    });
    if (!parsed.success) return invalid(parsed.error);

    const db = getDatabase();
    const [flow] = await db
      .select({ id: ivrFlows.id })
      .from(ivrFlows)
      .where(and(eq(ivrFlows.id, parsed.data.flowId), eq(ivrFlows.tenantId, tenant.id)))
      .limit(1);
    if (!flow) return fail("Unknown flow.");

    if (parsed.data.version === "none") {
      await db
        .update(ivrFlows)
        .set({ publishedVersion: null, updatedAt: new Date() })
        .where(eq(ivrFlows.id, flow.id));
    } else {
      const [version] = await db
        .select({ version: ivrFlowVersions.version })
        .from(ivrFlowVersions)
        .where(
          and(
            eq(ivrFlowVersions.flowId, flow.id),
            eq(ivrFlowVersions.version, parsed.data.version),
          ),
        )
        .limit(1);
      if (!version) return fail("Unknown version.");
      await db
        .update(ivrFlows)
        .set({ publishedVersion: version.version, updatedAt: new Date() })
        .where(eq(ivrFlows.id, flow.id));
    }
    revalidatePath(`/dashboard/flows/${flow.id}`);
    revalidatePath("/dashboard/flows");
    return succeed(
      parsed.data.version === "none"
        ? "Flow taken offline."
        : `Version ${parsed.data.version} is live.`,
    );
  });
}
