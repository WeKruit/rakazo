export { cancelPeopleSearchRuns, type PeopleSearchCancelOutcome } from "./people-search-cancel.js";
export {
  callPeopleSearchRun,
  hasPeopleSearchRunKey,
  lookupPeopleSearchCreations,
  PeopleSearchConnectError,
  type PeopleSearchPreview,
  PeopleSearchReadDeferred,
  type PeopleSearchRunOptions,
  PLATFORM_PEOPLE_SEARCH_ENDPOINT,
  peopleSearchRunEnded,
  readPeopleSearchEvents,
} from "./people-search-runs.js";

/** Page reads that the people-search host answers when a site refuses a plain fetch. */
export const EXA_PAGE_READER_ENDPOINT = "https://mcp.exa.ai/mcp?tools=web_fetch_exa";
