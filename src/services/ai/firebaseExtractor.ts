/**
 * Firebase AI Logic implementation of single-incident extraction (T6.4,
 * design 5A, D7). API details: docs/ai-logic-notes.md.
 */
import type { FirebaseApp } from 'firebase/app'
import { AIError, getAI, getGenerativeModel, GoogleAIBackend, InferenceMode, InferenceSource, Schema, type GenerativeModel } from 'firebase/ai'
import { incidentTypeSchema, inferenceSourceSchema, severitySchema } from '../../schemas/incident'
import { validateExtraction } from './extraction'
import { buildExtractionPrompt } from './prompt'
import type { ExtractionFailure, ExtractionResult, IncidentExtractor } from './types'

/** Cloud model, set explicitly so the stored `ai.model` is known. Same as the SDK's hybrid default in 13.3.0. */
export const CLOUD_MODEL = 'gemini-3.5-flash-lite'
/** Stored as `ai.model` when inference ran in the browser (Chrome Prompt API); the SDK does not name that model. */
export const ON_DEVICE_MODEL = 'chrome-built-in'
export const EXTRACTION_TIMEOUT_MS = 15_000

/** Response schema for the cloud model. All fields required, null when not stated. */
export const extractionResponseSchema = Schema.object({
  properties: {
    incidentType: Schema.enumString({ enum: [...incidentTypeSchema.options], nullable: true }),
    severity: Schema.enumString({ enum: [...severitySchema.options], nullable: true }),
    occurredAt: Schema.string({ nullable: true, description: 'ISO 8601 date-time with offset, or null' }),
    locationNote: Schema.string({ nullable: true, description: 'Words from the report, or null' }),
  },
})

/**
 * The same shape for the on-device model, as standard JSON Schema. Chrome's
 * Prompt API reads JSON Schema, which has no `nullable` keyword (the `Schema`
 * helper above emits it), so null is listed as a type.
 */
export const onDeviceResponseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['incidentType', 'severity', 'occurredAt', 'locationNote'],
  properties: {
    incidentType: { type: ['string', 'null'], enum: [...incidentTypeSchema.options, null] },
    severity: { type: ['string', 'null'], enum: [...severitySchema.options, null] },
    occurredAt: { type: ['string', 'null'], description: 'ISO 8601 date-time with offset, or null' },
    locationNote: { type: ['string', 'null'], description: 'Words from the report, or null' },
  },
}

/**
 * The app sends English text only. The SDK's default also asks for image
 * input, which can make the on-device model report itself unavailable on a
 * browser that supports text.
 */
const onDeviceCreateOptions = {
  expectedInputs: [{ type: 'text' as const, languages: ['en'] }],
  expectedOutputs: [{ type: 'text' as const, languages: ['en'] }],
}

export interface ExtractorOptions {
  now?: () => Date
  timeoutMs?: number
  isOnline?: () => boolean
}

class Timeout extends Error {}

export function createFirebaseIncidentExtractor(app: FirebaseApp, options: ExtractorOptions = {}): IncidentExtractor {
  const now = options.now ?? (() => new Date())
  const timeoutMs = options.timeoutMs ?? EXTRACTION_TIMEOUT_MS
  const isOnline = options.isOnline ?? (() => navigator.onLine)
  let hybridModel: GenerativeModel | null = null
  let cloudModel: GenerativeModel | null = null

  const ai = () => getAI(app, { backend: new GoogleAIBackend() })
  const inCloudParams = {
    model: CLOUD_MODEL,
    generationConfig: { responseMimeType: 'application/json', responseSchema: extractionResponseSchema },
  }

  // Created on first use, so the app starts even if AI Logic is not set up.
  const getModel = (): GenerativeModel => {
    hybridModel ??= getGenerativeModel(ai(), {
      mode: InferenceMode.PREFER_ON_DEVICE,
      inCloudParams,
      onDeviceParams: {
        createOptions: { ...onDeviceCreateOptions },
        promptOptions: { responseConstraint: onDeviceResponseSchema },
      },
    })
    return hybridModel
  }

  /** Used only when the on-device model fails: PREFER_ON_DEVICE does not retry in the cloud. */
  const getCloudModel = (): GenerativeModel => {
    cloudModel ??= getGenerativeModel(ai(), { mode: InferenceMode.ONLY_IN_CLOUD, inCloudParams })
    return cloudModel
  }

  const failure = (reason: ExtractionFailure): ExtractionResult => ({ ok: false, reason })

  return {
    async extract(input) {
      // Redaction happens here, always, even if on-device inference is
      // expected: PREFER_ON_DEVICE can fall back to the cloud (design 5).
      const prompt = buildExtractionPrompt(input)
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const m = getModel()
        const requestOptions = { timeout: timeoutMs, signal: controller.signal }
        const call = (async () => {
          // Starts a device model download if one is possible. Not awaited: the
          // SDK resolves only when the download ends, which can take minutes,
          // and until then PREFER_ON_DEVICE answers from the cloud. Called
          // here so it still counts as part of the user's click.
          void m.initializeDeviceModel().catch(() => undefined)
          try {
            return await m.generateContent(prompt.text, requestOptions)
          } catch (error) {
            // Cloud failures arrive as AIError. Anything else came from the
            // browser's on-device model, so ask the cloud model once.
            if (error instanceof AIError || controller.signal.aborted) throw error
            return getCloudModel().generateContent(prompt.text, requestOptions)
          }
        })()
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Timeout()), timeoutMs)
        })
        const result = await Promise.race([call, timeout])
        // Recorded exactly as the SDK reports it; a missing value is not guessed.
        const source = inferenceSourceSchema.safeParse(result.response.inferenceSource)
        if (!source.success) return failure('invalid')
        let text: string
        try {
          text = result.response.text()
        } catch {
          return failure('invalid')
        }
        const generatedAt = now()
        const validation = validateExtraction(text, prompt.redactedDescription, generatedAt)
        if (!validation.ok) return failure('invalid')
        return {
          ok: true,
          suggestion: {
            suggested: validation.suggested,
            inferenceSource: source.data,
            model: source.data === InferenceSource.ON_DEVICE ? ON_DEVICE_MODEL : CLOUD_MODEL,
            generatedAt: generatedAt.toISOString(),
          },
          dropped: validation.dropped,
        }
      } catch (error) {
        // Error details are not logged: they can contain request data.
        if (error instanceof Timeout) {
          controller.abort()
          return failure('timeout')
        }
        return failure(isOnline() ? 'unavailable' : 'offline')
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
