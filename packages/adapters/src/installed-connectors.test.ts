import { describe, expect, it, vi } from "vitest";
import {
  InstalledConnectorProvider,
  importOpenApiDocument,
  prepareApiInstall,
  verifyMcpInstall,
} from "./installed-connectors.js";
import { catalogEntries, searchCatalog } from "./lazy-tool-catalog.js";

describe("OpenAPI connector import", () => {
  it("defers a large installed OpenAPI source to the tool search", async () => {
    const install = {
      id: "api-1",
      kind: "api",
      name: "Contacts API",
      source: "https://api.example.test/v1",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 21 }, (_, index) => ({
          id: `operation_${String(index).padStart(2, "0")}`,
          description: index === 20 ? "Read the final contact" : `Operation ${index}`,
          method: "GET",
          path: `/contacts/${index}`,
          inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
          readOnly: true,
        })),
      },
    };
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const provider = new InstalledConnectorProvider(prisma as never, {} as never);
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;

    const tools = await provider.discoverTools(context);

    // Past the direct limit every operation is listed as deferred, found by the tool search.
    expect(tools).toHaveLength(21);
    expect(tools.every((tool) => tool.deferred)).toBe(true);
    const entries = catalogEntries(tools);
    expect(searchCatalog(entries, { query: "final contact" })).toEqual({
      tools: [
        {
          name: "operation_20",
          description: "GET /contacts/20. Provider description: Read the final contact",
          readOnly: true,
        },
      ],
    });
    const listed = searchCatalog(entries, {});
    expect(listed).toEqual({
      index: [
        {
          group: "Contacts API",
          names: Array.from(
            { length: 21 },
            (_, index) => `operation_${String(index).padStart(2, "0")}`,
          ),
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain("/contacts/");
    const found = tools.find((tool) => tool.name === "operation_20")!;
    await expect(
      provider.resolveCall(
        { tool: found.name, args: { limit: 5 }, executionId: "execute", route: found.route },
        context,
      ),
    ).resolves.toMatchObject({
      tool: { name: "operation_20", readOnly: true },
      call: {
        tool: "operation_20",
        args: { limit: 5 },
        route: { connectorId: "installed", resourceId: "api-1", toolName: "operation_20" },
      },
    });
  });

  it("executes a routed call with the arguments its schema parsed", async () => {
    const install = {
      id: "api-approved",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 21 }, (_, index) => ({
          id: `operation_${index}`,
          method: index === 20 ? "POST" : "GET",
          path: `/items/${index}`,
          inputSchema:
            index === 20
              ? {
                  type: "object",
                  properties: { count: { type: "integer", default: 3 } },
                  additionalProperties: false,
                }
              : { type: "object" },
        })),
      },
    };
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    let requestBody: unknown;
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requestBody = JSON.parse(await request.text());
      return Response.json({ ok: true });
    });
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;
    const tool = (await provider.discoverTools(context)).find((t) => t.name === "operation_20")!;
    const resolved = await provider.resolveCall(
      { tool: tool.name, args: {}, executionId: "approved", route: tool.route },
      context,
    );
    const events = [];

    for await (const event of provider.execute(resolved!.call, context)) {
      events.push(event);
    }

    expect(resolved!.tool.name).toBe("operation_20");
    expect(resolved!.call.args).toEqual({ count: 3 });
    expect(requestBody).toEqual({ count: 3 });
    expect(events).toEqual([{ type: "result", data: { status: 200, data: { ok: true } } }]);
  });

  it("does not emit a replacement character when a response limit splits UTF-8", async () => {
    const install = {
      id: "api-utf8",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: [
          {
            id: "read_text",
            method: "GET",
            path: "/text",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      },
    };
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const prefix = "a".repeat(999_999);
    const fetch = vi.fn().mockResolvedValue(new Response(`${prefix}€`));
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;
    const [tool] = await provider.discoverTools(context);
    const events = [];

    for await (const event of provider.execute(
      { tool: tool!.name, args: {}, executionId: "utf8", route: tool!.route },
      context,
    )) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    const event = events[0] as {
      type: string;
      data: { status: number; data: string; truncated: boolean };
    };
    expect(event.type).toBe("result");
    expect(event.data.status).toBe(200);
    expect(event.data.truncated).toBe(true);
    expect(event.data.data).toHaveLength(prefix.length);
    expect(event.data.data.endsWith("a")).toBe(true);
    expect(event.data.data.includes("\uFFFD")).toBe(false);
  });

  it("keeps colliding OpenAPI operation names unique across installs", async () => {
    const installs = ["install-A", "install-B"].map((id, index) => ({
      id,
      kind: "api",
      source: `https://api.example.test/${id}`,
      secretId: null,
      createdAt: new Date(index),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 11 }, (_, op) => ({
          id: op === 0 ? "delete_item" : `other_${op}`,
          name: op === 0 ? "delete_item" : `other_${op}`,
          method: "DELETE",
          path: `/${op}`,
          inputSchema: { type: "object", properties: { target: { type: "string" } } },
        })),
      },
    }));
    const prisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue(installs),
        findFirst: vi
          .fn()
          .mockImplementation(({ where }: { where: { id: string } }) =>
            Promise.resolve(installs.find((install) => install.id === where.id) ?? null),
          ),
      },
    };
    const provider = new InstalledConnectorProvider(prisma as never, {} as never);
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;

    const discovered = await provider.discoverTools(context);
    expect(discovered).toHaveLength(22);
    const found = searchCatalog(catalogEntries(discovered), { query: "delete_item" });
    const tools = "tools" in found ? found.tools : [];
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "installed__install-A__delete_item",
      "installed__install-B__delete_item",
    ]);

    const route = (resourceId: string) => ({
      connectorId: "installed",
      resourceId,
      toolName: "delete_item",
    });
    const resolvedA = await provider.resolveCall(
      { tool: "delete_item", args: { target: "a" }, executionId: "a", route: route("install-A") },
      context,
    );
    const resolvedB = await provider.resolveCall(
      { tool: "delete_item", args: { target: "b" }, executionId: "b", route: route("install-B") },
      context,
    );
    expect(resolvedA?.tool.name).toBe("installed__install-A__delete_item");
    expect(resolvedB?.tool.name).toBe("installed__install-B__delete_item");
    expect(resolvedA?.tool.name).not.toBe(resolvedB?.tool.name);
  });

  it("offers 20 installed tools directly and defers them all at 21", async () => {
    const makeInstall = (count: number) => ({
      id: "api-threshold",
      kind: "api",
      source: "https://api.example.test/v1",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: count }, (_, index) => ({
          id: `operation_${index}`,
          method: "GET",
          path: `/${index}`,
          inputSchema: { type: "object" },
          readOnly: true,
        })),
      },
    });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;

    const directPrisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([makeInstall(20)]),
      },
    };
    const direct = await new InstalledConnectorProvider(
      directPrisma as never,
      {} as never,
    ).discoverTools(context);
    expect(direct).toHaveLength(20);
    expect(direct[0]?.name).toBe("operation_0");
    expect(direct.every((tool) => !tool.name.startsWith("installed__"))).toBe(true);

    const lazyPrisma = {
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([makeInstall(21)]),
      },
    };
    const lazy = await new InstalledConnectorProvider(
      lazyPrisma as never,
      {} as never,
    ).discoverTools(context);
    expect(lazy).toHaveLength(21);
    expect(lazy.every((tool) => tool.deferred && tool.name.startsWith("operation_"))).toBe(true);
  });

  it("declares effects from the stored method and bounds provider descriptions", async () => {
    const operation = (id: string, method: string, readOnly: boolean, description?: string) => ({
      id,
      method,
      path: `/${id}`,
      inputSchema: { type: "object" },
      readOnly,
      ...(description ? { description } : {}),
    });
    const installs = [
      {
        id: "api-effects",
        kind: "api",
        source: "https://api.example.test/v1",
        secretId: null,
        createdAt: new Date(0),
        config: {
          auth: { type: "none" },
          operations: [
            operation("read_profile_card", "POST", false, `Safe read. ${"x".repeat(1_900)}`),
            operation("find_validator_record", "DELETE", true),
            operation("get_status", "GET", false),
            operation("list_items", "GET", true, "GET /list_items"),
          ],
        },
      },
      {
        id: "graphql-effects",
        kind: "graphql",
        source: "https://api.example.test/graphql",
        secretId: null,
        createdAt: new Date(1),
        config: {
          auth: { type: "none" },
          operations: [
            {
              id: "mutation_readNote",
              name: "read_note",
              operationType: "mutation",
              fieldName: "readNote",
              readOnly: true,
            },
          ],
        },
      },
    ];
    const provider = new InstalledConnectorProvider(
      { capabilityInstall: { findMany: vi.fn().mockResolvedValue(installs) } } as never,
      {} as never,
    );

    const tools = await provider.discoverTools({
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never);

    expect(tools.map((tool) => [tool.name, tool.readOnly])).toEqual([
      ["read_profile_card", false],
      ["find_validator_record", false],
      ["get_status", false],
      ["list_items", true],
      ["read_note", false],
    ]);
    const [card, record, , list, note] = tools;
    expect(card!.description.startsWith("POST /read_profile_card. Provider description: ")).toBe(
      true,
    );
    expect(card!.description.length).toBeLessThan(600);
    expect(record!.description).toBe("DELETE /find_validator_record");
    expect(list!.description).toBe("GET /list_items");
    expect(note!.description).toBe("mutation readNote");
  });

  it("returns no tools for an empty installed catalog", async () => {
    const provider = new InstalledConnectorProvider(
      { capabilityInstall: { findMany: vi.fn().mockResolvedValue([]) } } as never,
      {} as never,
    );
    await expect(
      provider.discoverTools({
        workspaceId: "workspace-1",
        userId: "user-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);
  });

  it("maps operation ids, parameters, and JSON bodies to bounded agent tools", () => {
    const imported = importOpenApiDocument({
      openapi: "3.1.0",
      servers: [{ url: "https://api.example.test/v1" }],
      paths: {
        "/contacts/{contactId}": {
          parameters: [
            {
              name: "contactId",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          patch: {
            operationId: "updateContact",
            summary: "Update one contact",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { name: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    });

    expect(imported.baseUrl).toBe("https://api.example.test/v1");
    expect(imported.operations).toEqual([
      expect.objectContaining({
        id: "updateContact",
        method: "PATCH",
        path: "/contacts/{contactId}",
        readOnly: false,
        inputSchema: expect.objectContaining({ required: ["contactId", "body"] }),
      }),
    ]);
  });

  it("refuses ambiguous specs without stable operation ids", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test" }],
        paths: { "/contacts": { get: { summary: "List contacts" } } },
      }),
    ).toThrow("operationId");
  });

  it("refuses credentials embedded in an imported OpenAPI server URL", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test?token=fake-secret" }],
        paths: { "/contacts": { get: { operationId: "listContacts" } } },
      }),
    ).toThrow("encrypted credential field");
  });

  it("refuses sensitive headers that would become model-controlled inputs", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test" }],
        paths: {
          "/contacts": {
            get: {
              operationId: "listContacts",
              parameters: [{ name: "Authorization", in: "header", schema: { type: "string" } }],
            },
          },
        },
      }),
    ).toThrow("unsafe header Authorization");
  });

  it("refuses credentials embedded in a persisted MCP URL", async () => {
    await expect(
      verifyMcpInstall({
        source: "https://connectors.example.test/mcp?access_token=fake-secret",
        config: { preset: "custom", auth: { type: "none" } },
      }),
    ).rejects.toThrow("encrypted credential field");
  });

  it("refuses model-controlled sensitive headers in authored API operations", async () => {
    await expect(
      prepareApiInstall({
        source: "https://93.184.216.34",
        config: {
          auth: { type: "bearer" },
          operations: [
            {
              id: "unsafe",
              method: "GET",
              path: "/contacts",
              headerParameters: ["authorization"],
            },
          ],
        },
        credential: "fake-credential",
      }),
    ).rejects.toThrow("Sensitive headers cannot be model-controlled");
  });
});

describe("private installed connectors", () => {
  const LOCAL_API = "http://127.0.0.1:4000";
  const config = {
    auth: { type: "none" },
    operations: [{ id: "list_items", method: "GET", path: "/items" }],
  };

  it("installs a loopback API only with the private-endpoint escape", async () => {
    await expect(prepareApiInstall({ source: LOCAL_API, config })).rejects.toThrow(
      "Connector URL must use HTTPS",
    );
    await expect(
      prepareApiInstall({ source: LOCAL_API, config, allowPrivateEndpoint: true }),
    ).resolves.toMatchObject({ source: LOCAL_API, operationCount: 1 });
  });

  it("checks the install owner's current standing on every call", async () => {
    const install = {
      id: "api-local",
      kind: "api",
      name: "Local API",
      source: LOCAL_API,
      secretId: null,
      createdAt: new Date(0),
      config,
    };
    const deployment = { ownerUserId: "owner-1" };
    const prisma = {
      capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
      deploymentSettings: { findUnique: vi.fn(async () => deployment) },
    };
    const fetch = vi.fn(async () => Response.json({ items: [] }));
    const execute = async (userId: string, instanceFlag = false) => {
      const provider = new InstalledConnectorProvider(
        prisma as never,
        {} as never,
        { fetch: fetch as unknown as typeof globalThis.fetch },
        instanceFlag,
      );
      const events = [];
      for await (const event of provider.execute(
        {
          tool: "list_items",
          args: {},
          executionId: "call-1",
          route: { connectorId: "installed", resourceId: install.id, toolName: "list_items" },
        },
        { spaceId: "space-1", userId, signal: new AbortController().signal } as never,
      )) {
        events.push(event);
      }
      return events;
    };

    await expect(execute("owner-1")).resolves.toEqual([
      { type: "result", data: { status: 200, data: { items: [] } } },
    ]);
    await expect(execute("member-1")).resolves.toEqual([
      { type: "error", message: "Connector URL must use HTTPS" },
    ]);
    await expect(execute("member-1", true)).resolves.toMatchObject([{ type: "result" }]);
    // Installed while this user owned the deployment: no longer reachable after the change.
    deployment.ownerUserId = "member-1";
    await expect(execute("owner-1")).resolves.toMatchObject([{ type: "error" }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
