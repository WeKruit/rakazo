import type { ConnectorTool } from "@rakazo/adapter-kit";
import { RecruitingProfilesToolInputSchema } from "@rakazo/contracts";
import { z } from "zod";

export const tool: ConnectorTool = {
  name: "recruiting_profiles",
  description:
    "Saved full profiles (dated work history, education, photo, company websites and logos) for candidates in the pool, owner-scoped and reused as a cache. operation list {candidateKeys (1-50), details?} says who already has one and when it was fetched; reuse it instead of paying for another lookup. With details:true it also returns each saved profile's headline, dated work history, education and public links. To add one: look the person up with the built-in people search (people_search__web_search_advanced, numResults 1, textMaxCharacters 300) using their LinkedIn URL as the whole query, then call save {candidateKey} in the same run; for several people, run their lookups in parallel and call save_many {candidateKeys (1-50)} once. Such a lookup never adds people to Results and needs no other connection. The server reads that lookup's own retained result, matches it to this person by LinkedIn URL and stores it; never pass profile facts yourself. Internal record keeping: no approval, nothing is sent. Profile facts are attributed provider data, not an assessment.",
  inputSchema: z.toJSONSchema(RecruitingProfilesToolInputSchema, { io: "input" }),
};
