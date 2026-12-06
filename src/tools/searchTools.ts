// src/tools/searchTools.ts
import { tool, type RunContext } from "@openai/agents";
import { z } from "zod";
import { searchRawDuffelOffers } from "../config/duffel.js";
import { getSavedProfileByPhone, upsertSession } from "../config/supabase.js";
import { rankOffersByTrueCost } from "../services/trueCostRanker.js";
import type { AgentSessionState, SearchCriteria } from "../types.js";

const getSavedProfileParams = z.object({
  phoneNumberOverride: z
    .string()
    .nullable()
    .describe("Optional WhatsApp number override; pass null to use the active session user."),
});

/**
 * Loads the traveler's saved profile from Supabase and attaches it to session state.
 */
export const getSavedProfileTool = tool({
  name: "get_saved_profile",
  description:
    "Retrieve the traveler's saved profile (name, preferred language, default checked bags, and whether passport details are on file) from Supabase.",
  parameters: getSavedProfileParams,
  execute: async (
    input,
    runContext?: RunContext<AgentSessionState>
  ) => {
    const phoneNumber =
      input.phoneNumberOverride?.trim() || runContext?.context?.phoneNumber;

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
      runContext.context.language = profile.preferredLanguage;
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
  returnDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .describe("Optional return date in YYYY-MM-DD format, or null for one-way."),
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
  execute: async (
    input,
    runContext?: RunContext<AgentSessionState>
  ) => {
    const criteria: SearchCriteria = {
      originIata: input.originIata.toUpperCase(),
      destinationIata: input.destinationIata.toUpperCase(),
      departureDate: input.departureDate,
      ...(input.returnDate ? { returnDate: input.returnDate } : {}),
      cabinClass: input.cabinClass,
      checkedBags: input.checkedBags,
      ...(input.nonStopOnly !== null ? { nonStopOnly: input.nonStopOnly } : {}),
      ...(input.preferredTimeWindow
        ? { preferredTimeWindow: input.preferredTimeWindow }
        : {}),
    };

    const startedAt = Date.now();
    let offerRequest;
    try {
      offerRequest = await searchRawDuffelOffers(criteria);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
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
    const latencyMs = Date.now() - startedAt;

    const rawOffers = offerRequest.offers ?? [];
    const rankedFlights = rankOffersByTrueCost(rawOffers, criteria);

    if (runContext?.context) {
      runContext.context.activeAgent = "search_agent";
      runContext.context.lastSearchCriteria = criteria;
      runContext.context.lastRankedFlights = rankedFlights;
      await upsertSession(runContext.context);
    }

    return {
      offerRequestId: offerRequest.id,
      totalRawOffers: rawOffers.length,
      latencyMs,
      criteria,
      rankedFlights,
    };
  },
});
