import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "allow_computer_site",
  description:
    "Ask the person to let your computer reach one more site. Your computer can reach only the sites they allowed; use this after a command or page on your computer could not connect to a site the work needs. Name the site and why.",
  inputSchema: z.toJSONSchema(
    z.object({
      site: z.string().min(1).max(253).describe("Host name, for example pypi.org"),
      reason: z.string().min(1).max(300),
    }),
  ),
};
