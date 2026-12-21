/** A JSON value as tools take and store it; the same shape every runtime passes. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/** A tool's final or partial result: the text or images the model reads, and the structured details. */
export interface ToolResult<T = JsonValue | undefined> {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  details: T;
  /** Stop after the current tool batch. */
  terminate?: boolean;
}
