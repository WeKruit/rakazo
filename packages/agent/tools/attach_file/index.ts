import type { ConnectorTool } from "@rakazo/adapter-kit";

export const tool: ConnectorTool = {
  name: "attach_file",
  description:
    "For a PDF, sourceFormat defaults to markdown (headings, lists and emphasis) or use text for literal wording and line breaks. Optionally save exact public text from this role by supplying sourceMessageId from search_history, path (a .md, .txt, .csv, .tsv or .json filename, so a table or list written in a message becomes a downloadable file with exactly its columns, or a .pdf filename to render the role lead’s exact selected candidate-facing draft for preview and approval), and firstLine/lastLine from read_history to select an excerpt including both lines. Omit both lines to preserve a single complete text block. This copies the stored original into a versioned artifact without accessing the computer. Otherwise attach a workspace file from this bot's home to the chat thread as an image or common file. The file stays in place; users can open it from the message and from the Artifacts tab. For a self-contained HTML page, document, or anything else meant to be opened and viewed on its own (not just downloaded) — give it name and description: a short human-readable title and a one-line summary of what it is. Skip them for an ordinary attachment like a log file or export. To UPDATE something you already made, call this again with the exact same name — it becomes a new version of that same artifact (visible in a version switcher) instead of a separate one; a different name always starts a new artifact.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      sourceMessageId: { type: "string", minLength: 1 },
      sourceFormat: { type: "string", enum: ["markdown", "text"] },
      firstLine: { type: "string", minLength: 1 },
      lastLine: { type: "string", minLength: 1 },
      name: { type: "string" },
      description: { type: "string" },
    },
    required: ["path"],
  },
};
