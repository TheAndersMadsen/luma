import * as z from "zod/mini";
import { musicProviderSchema } from "./music";
import { countSchema } from "./pagination";

/** Recovered event envelope. A stock event with no creation time uses an empty string. */
export function eventEnvelopeSchema<T extends z.ZodMiniType>(data: T) {
  return z.looseObject({
    uuid: z.string(),
    userCreatedAt: z.string(),
    userLastModified: z.optional(z.string()),
    data,
  });
}
export type EventEnvelope<T> = z.infer<
  ReturnType<typeof eventEnvelopeSchema<z.ZodMiniType<T>>>
>;
export const eventVoteSchema = z.enum(["up", "down"]);
export type EventVote = z.infer<typeof eventVoteSchema>;
export const callDirectionSchema = z.enum(["incoming", "outgoing"]);
export type CallDirection = z.infer<typeof callDirectionSchema>;
export const callOutcomeSchema = z.enum([
  "answered",
  "missed",
  "unanswered",
  "filtered",
]);
export type CallOutcome = z.infer<typeof callOutcomeSchema>;

// NotableEvent.data is a stock Struct, so fields may be absent even on an open
// event. Validate any supplied field. Never invent missing speech or track data.
const eventFlags = {
  eventType: z.optional(z.string()),
  sealed: z.optional(z.boolean()),
};
/**
 * One step of the reasoning Cosmos kept for an Ai Mic answer
 * (`assistant::trace::TraceStep`): the shape the live chat streams, so both
 * render through `AssistantTrace`. INFERRED Luma extension; humane.center
 * showed an answer and never how it was reached.
 */
export const assistantTraceStepSchema = z.object({
  kind: z.enum(["action", "observation", "answer"]),
  /** The action's name (`web_search`, `SetTimer`, `Respond`). */
  name: z.string(),
  source: z.enum(["device", "server"]),
  /** The assistant's stated reason for an action or answer. Empty when it gave none. */
  thought: z.string(),
  /** An action's arguments, as JSON text. Empty otherwise. */
  input: z.string(),
  /** An observation's text, or the spoken answer. */
  text: z.string(),
  /** Milliseconds from the start of the run to this step. */
  elapsed_ms: countSchema,
});
export type AssistantTraceStep = z.infer<typeof assistantTraceStepSchema>;
/** A saved run: Cosmos `GET /notable-events/event/{id}/trace`. */
export const assistantTraceSchema = z.object({
  steps: z.array(assistantTraceStepSchema),
  total_ms: countSchema,
  provider: z.optional(z.string()),
  model: z.optional(z.string()),
  effort: z.optional(z.string()),
  transport: z.optional(z.string()),
});
export type AssistantTrace = z.infer<typeof assistantTraceSchema>;
/**
 * A saved run's outline on its My Data row (Cosmos `ai_mic_row`): how many
 * steps it took, the tools it used in order, and how long it ran. The steps
 * themselves are read when the wearer opens them.
 */
export const aiMicTraceOutlineSchema = z.object({
  steps: countSchema,
  tools: z.array(z.string()),
  totalMs: countSchema,
});
export type AiMicTraceOutline = z.infer<typeof aiMicTraceOutlineSchema>;
export const aiMicDataSchema = z.looseObject({
  ...eventFlags,
  eventData: z.looseObject({
    request: z.optional(z.string()),
    response: z.optional(z.string()),
  }),
  vote: z.optional(z.nullable(eventVoteSchema)),
  typedInCenter: z.optional(z.boolean()),
  trace: z.optional(aiMicTraceOutlineSchema),
});
export type AiMicData = z.infer<typeof aiMicDataSchema>;
export const aiMicRecordSchema = eventEnvelopeSchema(aiMicDataSchema);
export type AiMicRecord = z.infer<typeof aiMicRecordSchema>;
export const musicDataSchema = z.looseObject({
  ...eventFlags,
  eventData: z.looseObject({
    trackTitle: z.optional(z.string()),
    artistName: z.optional(z.string()),
    albumName: z.optional(z.string()),
    albumArtUuid: z.optional(z.string()),
    albumArtHexcode: z.optional(z.string()),
    trackID: z.optional(z.string()),
    sourceService: z.optional(z.string()),
    provider: z.optional(z.nullable(musicProviderSchema)),
  }),
});
export type MusicData = z.infer<typeof musicDataSchema>;
export const musicRecordSchema = eventEnvelopeSchema(musicDataSchema);
export type MusicRecord = z.infer<typeof musicRecordSchema>;
export const phoneCallDataSchema = z.looseObject({
  ...eventFlags,
  eventData: z.looseObject({
    peers: z.optional(
      z.array(z.object({ displayName: z.string(), phoneNumber: z.string() })),
    ),
    conversationId: z.optional(z.string()),
    direction: z.optional(callDirectionSchema),
    outcome: z.optional(callOutcomeSchema),
    durationSeconds: z.optional(z.number()),
    eventIds: z.optional(z.array(z.string())),
  }),
});
export type PhoneCallData = z.infer<typeof phoneCallDataSchema>;
export const phoneCallRecordSchema = eventEnvelopeSchema(phoneCallDataSchema);
export type PhoneCallRecord = z.infer<typeof phoneCallRecordSchema>;
export const translationDataSchema = z.looseObject({
  ...eventFlags,
  eventData: z.looseObject({
    sourceLanguage: z.optional(z.string()),
    targetLanguage: z.optional(z.string()),
  }),
});
export type TranslationData = z.infer<typeof translationDataSchema>;
export const translationRecordSchema = eventEnvelopeSchema(
  translationDataSchema,
);
export type TranslationRecord = z.infer<typeof translationRecordSchema>;
export const healthDataSchema = z.looseObject({
  sealed: z.optional(z.boolean()),
  eventData: z.object({ eventData: z.record(z.string(), z.unknown()) }),
  eventType: z.object({ type: z.string() }),
});
export type HealthData = z.infer<typeof healthDataSchema>;
export const healthRecordSchema = eventEnvelopeSchema(healthDataSchema);
export type HealthRecord = z.infer<typeof healthRecordSchema>;
const eventSchemas = {
  AI_MIC: aiMicRecordSchema,
  MUSIC: musicRecordSchema,
  CALL: phoneCallRecordSchema,
  TRANSLATION: translationRecordSchema,
};
export type DomainRecord = {
  [K in keyof typeof eventSchemas]: z.infer<(typeof eventSchemas)[K]>;
};
export const domainRecordSchemas: {
  [K in keyof DomainRecord]: z.ZodMiniType<DomainRecord[K]>;
} = eventSchemas;
/** Non-CAPTURE spellings are INFERRED. Cosmos notable_api owns their mapping. */
export type MyDataDomain = keyof DomainRecord | "FOOD";
export const myDataOverviewEntrySchema = z.object({
  key: z.string(),
  label: z.string(),
  today: countSchema,
  total: countSchema,
  href: z.string(),
});
export type MyDataOverviewEntry = z.infer<typeof myDataOverviewEntrySchema>;
export const cosmosOverviewSchema = z.object({
  todayStart: z.string(),
  domains: z.array(
    z.object({ domain: z.string(), today: countSchema, total: countSchema }),
  ),
});
export const eventVoteResultSchema = z.object({ vote: eventVoteSchema });
