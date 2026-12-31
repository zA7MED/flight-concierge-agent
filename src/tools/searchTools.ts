// src/tools/searchTools.ts
import { ModelBehaviorError, tool, type RunContext } from "@openai/agents";
import { z } from "zod";
import {
  getDuffelErrorInfo,
  getDuffelOfferById,
  searchRawDuffelOffers,
} from "../config/duffel.js";
import { getSavedProfileByPhone, upsertSession } from "../config/supabase.js";
import { keepBookableOffers } from "../config/webChat.js";
import { resolveReplyVoice, type ReplyVoice } from "../services/arabicDialect.js";
import {
  addOneAdultNotice,
  addSeatNotice,
  askForTripDetails,
  formatAlternatives,
  formatFlightOptions,
  formatSelectedFlight,
  type TripDetail,
} from "../services/chatMessages.js";
import { createOfferSource, resolveSelectedFlight } from "../services/offerRefresh.js";
import {
  asksForGroup,
  asksForSeat,
  findMissingTripDetails,
  findUnsupportedDetails,
} from "../services/travelerEvidence.js";
import { rankOffersWithLiveBagFees } from "../services/trueCostRanker.js";
import type {
  AgentSessionState,
  RankedFlight,
  SearchCriteria,
} from "../types.js";

/**
 * Session state plus per-turn results the caller needs but Supabase does not store.
 */
export interface SearchAgentContext extends AgentSessionState {
  /** Everything the traveler wrote in this conversation, used to reject guessed details. */
  userMessages?: string[];
  /** Bags and flight time are asked for only once, so the bot remembers what it asked. */
  askedTripDetails?: TripDetail[];
  /** Set when the traveler picked an option and its offer and price are confirmed current. */
  selectedFlight?: RankedFlight;
  /** Duffel search + ranking time for each search in this turn. */
  searchLatenciesMs?: number[];
}

/** Answers a seat or group request that the fixed reply would otherwise skip. */
function addNotices(
  reply: string,
  context: SearchAgentContext | undefined,
  voice: ReplyVoice
): string {
  const messages = context?.userMessages ?? [];
  const withSeat = asksForSeat(messages, 1) ? addSeatNotice(reply, voice) : reply;
  return asksForGroup(messages) ? addOneAdultNotice(withSeat, voice) : withSeat;
}

/**
 * Loads the traveler's saved profile from Supabase and attaches it to session state.
 * Takes no phone number from the model, so a traveler can only ever load their own profile.
 */
export const getSavedProfileTool = tool({
  name: "get_saved_profile",
  description:
    "Retrieve the traveler's saved profile (name, preferred language, default checked bags, and whether passport details are on file) from Supabase.",
  parameters: z.object({}),
  execute: async (
    _input,
    runContext?: RunContext<SearchAgentContext>
  ) => {
    const phoneNumber = runContext?.context?.phoneNumber;

    if (!phoneNumber) {
      return {
        found: false,
        message: "No WhatsApp phone number available in session context.",
      };
    }

    const profile = await getSavedProfileByPhone(phoneNumber);
    if (!profile) {
      return {
        found: false,
        message: "No saved traveler profile found for this phone number.",
      };
    }

    if (runContext?.context) {
      runContext.context.savedProfile = profile;
      await upsertSession(runContext.context);
    }

    return {
      found: true,
      profileId: profile.id,
      fullName: `${profile.givenName} ${profile.familyName}`,
      preferredLanguage: profile.preferredLanguage,
      defaultCheckedBags: profile.defaultCheckedBags,
      nationality: profile.nationality ?? null,
      hasPassportOnFile: Boolean(profile.passportNumber),
    };
  },
});

// Separate text fields: Gemini often fills a nested object of quotes in the wrong shape
const quote = (example: string) =>
  z
    .string()
    .nullable()
    .describe(
      `The traveler's exact words for this detail, copied from their messages in their language, e.g. ${example}. Null if they did not say it; never fill it with other words such as 'ابي' or 'flight'. Never translate or invent.`
    );

const tripQuotes = {
  originQuote: quote("'من دبي'"),
  destinationQuote: quote("'to London'"),
  departureDateQuote: quote("'بكرة'"),
  checkedBagsQuote: quote("'مع شنطة' or 'no bags'"),
  preferredTimeQuote: quote("'الصبح' or 'any time'"),
};

function getTripWords(input: Record<keyof typeof tripQuotes, string | null>) {
  return {
    origin: input.originQuote,
    destination: input.destinationQuote,
    departureDate: input.departureDateQuote,
    checkedBags: input.checkedBagsQuote,
    preferredTime: input.preferredTimeQuote,
  };
}

/** The return date, null for a one-way trip, or undefined if it is not a usable date. */
function readReturnDate(value: string | null): string | null | undefined {
  const text = value?.trim() ?? "";
  if (/^(null|none)?$/i.test(text)) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : undefined;
}

/** Lets the model correct a call it filled in wrongly, instead of reporting a failure. */
function explainToolError(_context: unknown, error: unknown): string {
  return error instanceof ModelBehaviorError
    ? "The arguments did not match the tool's schema, so nothing was run. Correct them and call the tool again."
    : "An error occurred while running the tool.";
}

const searchFlightsParams = z.object({
  originIata: z
    .string()
    .length(3)
    .describe("3-letter origin airport IATA code, e.g. DXB, CAI, RUH."),
  destinationIata: z
    .string()
    .length(3)
    .describe("3-letter destination airport IATA code, e.g. LHR, JED, IST."),
  departureDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe("Departure date in YYYY-MM-DD format."),
  // Checked in the tool: Gemini sometimes writes the text "null" for a one-way trip
  returnDate: z
    .string()
    .nullable()
    .describe("Return date in YYYY-MM-DD format, only when the traveler explicitly asked for a round trip or a return flight. Otherwise null (one-way)."),
  cabinClass: z
    .enum(["economy", "premium_economy", "business", "first"])
    .describe("Requested cabin class."),
  checkedBags: z
    .number()
    .int()
    .min(0)
    .max(2)
    .describe("Number of checked bags required (0, 1, or 2)."),
  nonStopOnly: z
    .boolean()
    .nullable()
    .describe("True if the user specifically asked for direct/non-stop flights only; otherwise null."),
  preferredTimeWindow: z
    .enum(["morning", "afternoon", "evening", "any"])
    .nullable()
    .describe("Preferred departure window if mentioned, otherwise null."),
  ...tripQuotes,
  returnTripQuote: quote("'ذهاب وعودة' or 'return on Sunday'"),
  returnDateQuote: quote("'Sunday', '1 February' or 'for a week' (when they come back)"),
});

/**
 * Asks for all missing trip details in one message, written in code.
 */
export const askTripDetailsTool = tool({
  name: "ask_trip_details",
  description:
    "Ask the traveler for every trip detail they have not given yet, in one message. The message is sent for you.",
  parameters: z.object({
    ...tripQuotes,
    returnTripQuote: quote("'ذهاب وعودة' or 'and come back'"),
    returnDateMissing: z
      .boolean()
      .describe("True only if the traveler asked for a return flight without giving its date."),
  }),
  errorFunction: explainToolError,
  execute: async (input, runContext?: RunContext<SearchAgentContext>) => {
    const context = runContext?.context;
    const missing = findMissingTripDetails(
      { ...getTripWords(input), returnTrip: input.returnTripQuote, returnDate: null },
      input.returnDateMissing,
      context?.userMessages ?? [],
      context?.askedTripDetails ?? []
    );
    if (missing.length === 0) {
      return {
        status: "nothing_missing" as const,
        instruction:
          "Everything needed was given or already asked. Call search_true_cost_flights now, with the usual defaults.",
      };
    }
    if (context) {
      // Older options must not catch an answer such as "1" to the bags question
      context.lastRankedFlights = [];
      await upsertSession(context);
    }
    const voice = context ? resolveReplyVoice(context) : "en";
    const questions = askForTripDetails(missing, voice);
    return {
      status: "asked" as const,
      missing,
      replyText: addNotices(questions, context, voice),
    };
  },
});

/**
 * Searches Duffel Sandbox offers, runs deterministic True-Cost ranking (Top 2),
 * and persists the search criteria and ranked results into Supabase sessions.
 */
export const searchTrueCostFlightsTool = tool({
  name: "search_true_cost_flights",
  description:
    "Search live Duffel flight offers and compute deterministic True-Cost pricing (including checked baggage fees and concierge fee), returning the Top 2 ranked options.",
  parameters: searchFlightsParams,
  errorFunction: explainToolError,
  execute: async (
    input,
    runContext?: RunContext<SearchAgentContext>
  ) => {
    const returnDate = readReturnDate(input.returnDate);
    if (returnDate === undefined) {
      return {
        status: "invalid_return_date",
        instruction: "No search was run. Call again with returnDate as YYYY-MM-DD, or null for one-way.",
      };
    }
    const criteria: SearchCriteria = {
      originIata: input.originIata.toUpperCase(),
      destinationIata: input.destinationIata.toUpperCase(),
      departureDate: input.departureDate,
      ...(returnDate ? { returnDate } : {}),
      cabinClass: input.cabinClass,
      checkedBags: input.checkedBags,
      ...(input.nonStopOnly !== null ? { nonStopOnly: input.nonStopOnly } : {}),
      ...(input.preferredTimeWindow
        ? { preferredTimeWindow: input.preferredTimeWindow }
        : {}),
    };

    const context = runContext?.context;
    const missing = findUnsupportedDetails(
      criteria,
      {
        ...getTripWords(input),
        returnTrip: input.returnTripQuote,
        returnDate: input.returnDateQuote,
      },
      context?.userMessages ?? [],
      context?.lastSearchCriteria ?? null,
      context?.askedTripDetails ?? []
    );
    if (missing.length > 0) {
      return {
        status: "details_not_given",
        missing,
        instruction:
          "No search was run. If the traveler did say these details, call again with their exact words. If they did not mention a return, call again with returnDate null. If they want a return but gave no date, call ask_trip_details with returnDateMissing true. Otherwise call ask_trip_details; never guess them.",
      };
    }

    const saveSearch = async (rankedFlights: RankedFlight[]) => {
      if (!runContext?.context) return;
      runContext.context.activeAgent = "search_agent";
      runContext.context.lastSearchCriteria = criteria;
      runContext.context.lastRankedFlights = rankedFlights;
      await upsertSession(runContext.context);
    };

    const startedAt = Date.now();
    let offerRequest;
    try {
      offerRequest = await searchRawDuffelOffers(criteria);
    } catch (err) {
      // Drop the previous results so "Option 1" can never select a flight from an older search
      await saveSearch([]);
      const { message } = getDuffelErrorInfo(err);
      console.error(`[SearchTool] Duffel search failed: ${message}`);
      if (message.includes("DUFFEL_ACCESS_TOKEN") || message.includes("Safety check failed")) {
        throw err;
      }
      return {
        offerRequestId: null,
        totalRawOffers: 0,
        latencyMs: Date.now() - startedAt,
        criteria,
        rankedFlights: [],
        error: `Duffel flight search failed: ${message}`,
      };
    }

    const rawOffers = keepBookableOffers(context?.phoneNumber, offerRequest.offers ?? []);
    const rankedFlights = await rankOffersWithLiveBagFees(
      rawOffers,
      criteria,
      getDuffelOfferById
    );
    const latencyMs = Date.now() - startedAt;
    console.info(
      `[metrics] flight_search route=${criteria.originIata}-${criteria.destinationIata} offers=${rawOffers.length} latency_ms=${latencyMs}`
    );
    if (runContext?.context) {
      (runContext.context.searchLatenciesMs ??= []).push(latencyMs);
    }

    await saveSearch(rankedFlights);

    const voice = context ? resolveReplyVoice(context) : "en";
    const options = formatFlightOptions(rankedFlights, criteria.checkedBags, voice);
    return {
      offerRequestId: offerRequest.id,
      totalRawOffers: rawOffers.length,
      latencyMs,
      criteria,
      rankedFlights,
      ...(rankedFlights.length > 0
        ? {
            replyText: addNotices(options, context, voice),
          }
        : {}),
    };
  },
});

/**
 * Confirms the option a traveler picked is still on sale, refreshing it if the offer expired.
 * This never books or charges anything.
 */
export const selectFlightOptionTool = tool({
  name: "select_flight_option",
  description:
    "Call when the traveler picks option 1 or 2 from the last search, or accepts a new price for it. Checks the airline offer is still valid and refreshes it if it expired. Does not book.",
  parameters: z.object({
    option: z.number().int().min(1).max(2).describe("The option number the traveler picked."),
  }),
  execute: async (input, runContext?: RunContext<SearchAgentContext>) => {
    const context = runContext?.context;
    const selected = context?.lastRankedFlights.find(
      (flight) => flight.rank === input.option
    );
    if (!context?.lastSearchCriteria || !selected) {
      return { status: "no_such_option" as const };
    }
    // Options found in this same turn have not been shown to the traveler yet
    if (context.searchLatenciesMs?.length) {
      return {
        status: "not_shown_yet" as const,
        message: "Present the options you just found and let the traveler choose one.",
      };
    }

    let result;
    try {
      result = await resolveSelectedFlight(
        selected,
        context.lastSearchCriteria,
        createOfferSource(context.phoneNumber)
      );
    } catch (err) {
      return {
        status: "error" as const,
        error: `Could not check the offer: ${getDuffelErrorInfo(err).message}`,
      };
    }

    const { checkedBags } = context.lastSearchCriteria;
    const voice = resolveReplyVoice(context);
    let replyText: string | undefined;
    if (result.status === "unavailable") {
      context.lastRankedFlights = result.alternatives;
      replyText = formatAlternatives(result.alternatives, checkedBags, voice);
    } else {
      const { flight } = result;
      context.lastRankedFlights = context.lastRankedFlights.map((existing) =>
        existing.rank === flight.rank ? flight : existing
      );
      if (result.status === "confirmed") {
        context.selectedFlight = flight;
        replyText = formatSelectedFlight(flight, checkedBags, voice);
      }
    }
    await upsertSession(context);
    return { ...result, ...(replyText ? { replyText } : {}) };
  },
});
