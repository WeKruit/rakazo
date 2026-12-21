import type { RecruitingCandidateSelection } from "@rakazo/contracts";
import type { ThreadMessage } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { createContext } from "react";
import type { AskBlock } from "./AskCard";
import type { RecruitingReadCache } from "../recruiting-read-cache";

/**
 * Extra inputs for one open card in the transcript (votes on a calibration round's people). The
 * conversation that knows the role supplies them; `answer` answers that card with plain text.
 */
export type AskPanel = (
  message: ThreadMessage,
  block: AskBlock,
  answer: (text: string, selection?: RecruitingCandidateSelection) => Promise<boolean>,
) => ReactNode;

export const AskPanelContext = createContext<AskPanel | null>(null);

/** The gray suggested answer for the newest card; Tab in its answer box accepts it. */
export const AskSuggestionContext = createContext<{ messageId: string; text: string } | null>(null);

/**
 * Sends candidate feedback from a published list into its role's own conversation. Only the newest
 * list follows the role's live changes; an earlier list re-reads on its own feedback (round BU 12-12:
 * every one of 15 lists re-read on each change, 38 calibrationRound calls a minute) and takes
 * whether the role's review is done from the conversation's one live read (`roleCalibrated`).
 */
export const RoleFeedbackContext = createContext<
  {
    send: (text: string) => Promise<boolean>;
    refreshSignal: number;
    latestRoundId?: string;
    roleCalibrated?: boolean;
    /** The conversation's read cache: the newest list shares the conversation's read of it. */
    readCache?: RecruitingReadCache;
    readCacheScope?: string;
  } | null
>(null);
