import { startWorker } from "../../../../apps/worker/src/index.ts";
import { configureJourneyIdentity, journeyProviderTransport } from "../journey-crm.js";

const origin = process.env.API_URL!;
configureJourneyIdentity(origin);
await startWorker(journeyProviderTransport(origin));
