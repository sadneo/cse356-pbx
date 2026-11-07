import { describe, expect, it } from "vitest";
import { listedRoutes } from "@/lib/v1/router";
import { buildOpenApiDocument } from "./document";

interface Schema {
  description?: unknown;
  properties?: Record<string, Schema>;
  items?: Schema;
  additionalProperties?: Schema | boolean;
  $ref?: string;
  content?: Record<string, { schema?: Schema }>;
  [key: string]: unknown;
}

function visit(schema: Schema | undefined, path: string, missing: string[]): void {
  if (!schema || typeof schema !== "object") return;
  if (schema.$ref) return;
  if (
    !schema.description ||
    typeof schema.description !== "string" ||
    schema.description.length < 8
  ) {
    missing.push(path);
  }
  if (schema.properties) {
    for (const [name, child] of Object.entries(schema.properties)) {
      visit(child, `${path}.${name}`, missing);
    }
  }
  if (schema.items && typeof schema.items === "object") visit(schema.items, `${path}[]`, missing);
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    visit(schema.additionalProperties, `${path}.*`, missing);
  }
}

describe("OpenAPI document", () => {
  const document = buildOpenApiDocument() as {
    openapi: string;
    paths: Record<string, Record<string, Schema>>;
    components: { schemas: Record<string, Schema> };
  };

  it("is OpenAPI 3.1", () => {
    expect(document.openapi).toBe("3.1.0");
  });

  it("describes every operation, parameter and schema field", () => {
    const missing: string[] = [];
    for (const [name, schema] of Object.entries(document.components.schemas)) {
      visit(schema, `components.schemas.${name}`, missing);
    }
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const opPath = `${method.toUpperCase()} ${path}`;
        if (typeof operation.description !== "string" || operation.description.length < 20) {
          missing.push(`${opPath} description`);
        }
        for (const parameter of (operation.parameters as Schema[] | undefined) ?? []) {
          if (typeof parameter.description !== "string" || parameter.description.length < 8) {
            missing.push(`${opPath} parameter ${String(parameter.name)}`);
          }
          visit(parameter.schema as Schema | undefined, `${opPath} parameter schema`, missing);
        }
        const body = operation.requestBody as Schema | undefined;
        if (body) {
          if (typeof body.description !== "string") missing.push(`${opPath} requestBody`);
          for (const media of Object.values(body.content ?? {})) {
            visit(media?.schema, `${opPath} requestBody`, missing);
          }
        }
        const responses = operation.responses as Record<string, Schema> | undefined;
        for (const [code, response] of Object.entries(responses ?? {})) {
          if (typeof response.description !== "string") missing.push(`${opPath} ${code}`);
          for (const media of Object.values(response.content ?? {})) {
            visit(media?.schema, `${opPath} ${code}`, missing);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("covers every implemented /api/v1 route", () => {
    const documented = new Set<string>();
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const method of Object.keys(methods)) {
        documented.add(`${method.toUpperCase()} ${path}`);
      }
    }
    const implemented = listedRoutes().map((route) => {
      const path = `/api/v1${route.pattern}`.replace(/:([A-Za-z]+)/g, "{$1}");
      return `${route.method} ${path}`;
    });
    const missing = implemented.filter((entry) => !documented.has(entry));
    expect(missing).toEqual([]);
  });

  it("mentions SetupIntent client_secret where a card is collected", () => {
    const signup = document.paths["/api/v1/accounts"]?.post?.description as string;
    expect(signup.toLowerCase()).toContain("setupintent");
    expect(signup.toLowerCase()).toContain("client_secret");
  });

  it("documents fields the live JSON actually returns", () => {
    const jsonSchema = (operation: Schema | undefined, code: string) =>
      (operation?.responses as Record<string, Schema> | undefined)?.[code]?.content?.[
        "application/json"
      ]?.schema;

    const callProps = jsonSchema(document.paths["/api/v1/calls"]?.get, "200")?.properties?.calls
      ?.items?.properties;
    expect(callProps).toHaveProperty("hangupCause");

    const blockProps = jsonSchema(document.paths["/api/v1/blocklist"]?.post, "201")?.properties;
    expect(blockProps).toHaveProperty("callerE164");
    expect(blockProps).toHaveProperty("createdAt");

    const keyProps = jsonSchema(document.paths["/api/v1/api-keys"]?.post, "201")?.properties;
    expect(keyProps).toHaveProperty("lastUsedAt");
    expect(keyProps).toHaveProperty("createdAt");

    const priceProps = jsonSchema(document.paths["/api/v1/prices"]?.get, "200")?.properties?.prices
      ?.properties;
    expect(priceProps).toHaveProperty("destinationRates");
  });
});
