import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { convertInterviewTime } from "@rakazo/db";
import { z } from "zod";

export const clockToolName = "mcp__clock__convert_interview_time";

export function recruitingClockServer() {
  return createSdkMcpServer({
    name: "clock",
    alwaysLoad: true,
    tools: [tool("convert_interview_time",
      "Convert the original local date and time to UTC and the participants’ local clocks. Supply IANA time zones and use both returned options to clarify an ambiguous local time.",
      { local: z.string(), sourceZone: z.string(), displayZones: z.array(z.string()).max(20) },
      async ({ local, sourceZone, displayZones }) => ({
        content: [{ type: "text", text: JSON.stringify(convertInterviewTime(local, sourceZone, displayZones)) }],
      }),
    )],
  });
}
