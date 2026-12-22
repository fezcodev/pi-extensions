import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  ProviderImages,
  Usage,
} from "@earendil-works/pi-ai";
import type { CpaModel } from "./cpa.ts";
import { modelName } from "./model-api.ts";
import type { ProviderImageModelConfig } from "./types.ts";

/** Image API id for CLIProxyAPI's OpenAI-shaped `/v1/images/generations` and `/v1/images/edits`. */
export const CPA_IMAGES_API = "cliproxyapi-images";

const GPT_IMAGE_MODEL = /^gpt-image(?:-|$)/i;
const GPT_IMAGE_2_MODEL = /^gpt-image-2(?:[.-]|$)/i;
const GROK_IMAGE_MODEL = /^grok-imagine-image(?:-|$)/i;

/** OpenAI's rates per million tokens for GPT Image 2 and later; models.dev publishes none. */
const GPT_IMAGE_2_COST = { input: 5, output: 30, cacheRead: 1.25, cacheWrite: 0 };
const GPT_IMAGE_2_IMAGE_INPUT_COST = 8;
const UNKNOWN_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Models CLIProxyAPI rejects on its chat endpoints and serves only on `/v1/images/*`. */
export function isImageGenerationModel(id: string): boolean {
  const name = modelName(id);
  return GPT_IMAGE_MODEL.test(name) || GROK_IMAGE_MODEL.test(name);
}

export function buildImageModel(cpaModel: CpaModel): ProviderImageModelConfig {
  return {
    type: "image",
    id: cpaModel.id,
    name: cpaModel.spec?.displayName ?? cpaModel.id,
    api: CPA_IMAGES_API,
    input: ["text", "image"],
    output: ["image"],
    cost: { ...(GPT_IMAGE_2_MODEL.test(modelName(cpaModel.id)) ? GPT_IMAGE_2_COST : UNKNOWN_COST) },
  };
}

const GPT_IMAGE_EDGE_STEP = 16;
const GPT_IMAGE_MAX_EDGE = 3840;
const GPT_IMAGE_MAX_PIXELS = 3840 * 2160;
const PIXELS_BY_SIZE: Record<string, number> = { "1K": 1024 * 1024, "2K": 2048 * 2048, "4K": GPT_IMAGE_MAX_PIXELS };

function parseAspectRatio(value: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/u.exec(value);
  const ratio = match ? Number(match[1]) / Number(match[2]) : Number.NaN;
  if (!Number.isFinite(ratio) || ratio <= 0) throw new Error(`Invalid aspectRatio "${value}": use a ratio such as "16:9"`);
  return ratio;
}

/**
 * GPT Image takes `WIDTHxHEIGHT` instead of a ratio and a resolution: edges in
 * multiples of 16 up to 3840, a ratio up to 3:1, at most 3840x2160 pixels. The
 * resolution names a pixel budget, not a long edge, because a 1024-wide 16:9
 * image falls below the API's minimum.
 */
export function gptImageSize(aspectRatio?: string, size?: string): string | undefined {
  if (!aspectRatio && !size) return undefined;
  const budget = PIXELS_BY_SIZE[(size ?? "1K").trim().toUpperCase()];
  if (!budget) throw new Error(`Unsupported size "${size}": use "1K", "2K" or "4K"`);
  const ratio = aspectRatio ? parseAspectRatio(aspectRatio) : 1;
  const elongation = Math.max(ratio, 1 / ratio);
  if (elongation > 3) throw new Error(`Unsupported aspectRatio "${aspectRatio}": GPT Image allows 1:3 to 3:1`);

  const snap = (edge: number) => Math.round(edge / GPT_IMAGE_EDGE_STEP) * GPT_IMAGE_EDGE_STEP;
  let short = snap(Math.sqrt(budget / elongation));
  let long = snap(short * elongation);
  while (long > GPT_IMAGE_MAX_EDGE || long * short > GPT_IMAGE_MAX_PIXELS) {
    short -= GPT_IMAGE_EDGE_STEP;
    long = snap(short * elongation);
  }
  return ratio >= 1 ? `${long}x${short}` : `${short}x${long}`;
}

// CLIProxyAPI silently replaces anything else with 1:1 or 1k.
const GROK_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "20:9", "9:20", "4:3", "3:4", "3:2", "2:3"];
const GROK_RESOLUTIONS = ["1k", "2k"];

/** The prompt plus the request fields that ask for the wanted shape. */
function shapeRequest(modelId: string, prompt: string, options: ImagesOptions | undefined): Record<string, string> {
  const { aspectRatio, size } = options ?? {};
  if (!GROK_IMAGE_MODEL.test(modelName(modelId))) {
    const pixels = gptImageSize(aspectRatio, size);
    return {
      // A Codex login's backend ignores `size` and takes the shape from the prompt alone.
      prompt: aspectRatio ? `${prompt}\n\nAspect ratio: ${aspectRatio}.` : prompt,
      ...(pixels ? { size: pixels } : {}),
    };
  }
  const resolution = size?.trim().toLowerCase();
  if (aspectRatio && !GROK_ASPECT_RATIOS.includes(aspectRatio)) {
    throw new Error(`Unsupported aspectRatio "${aspectRatio}": use one of ${GROK_ASPECT_RATIOS.join(", ")}`);
  }
  if (resolution && !GROK_RESOLUTIONS.includes(resolution)) {
    throw new Error(`Unsupported size "${size}": Grok image models accept "1K" or "2K"`);
  }
  return {
    prompt,
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(resolution ? { resolution } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** xAI reports the billed cost in units of 1e-10 USD, and no tokens. */
const USD_PER_TICK = 1e-10;

/** Image input tokens cost more than text ones, which pi's single input rate cannot express. */
function parseUsage(value: unknown, model: ImageModel<ImageApi>): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const inputDetails = isRecord(value.input_tokens_details) ? value.input_tokens_details : {};
  const outputDetails = isRecord(value.output_tokens_details) ? value.output_tokens_details : {};
  const inputTokens = tokens(value.input_tokens);
  const output = tokens(value.output_tokens);
  const cacheRead = Math.min(inputTokens, tokens(inputDetails.cached_tokens));
  const input = inputTokens - cacheRead;
  const imageInput = Math.min(input, tokens(inputDetails.image_tokens));
  const imageInputRate = GPT_IMAGE_2_MODEL.test(modelName(model.id)) ? GPT_IMAGE_2_IMAGE_INPUT_COST : model.cost.input;
  const cost = {
    input: ((input - imageInput) * model.cost.input + imageInput * imageInputRate) / 1_000_000,
    output: (output * model.cost.output) / 1_000_000,
    cacheRead: (cacheRead * model.cost.cacheRead) / 1_000_000,
    cacheWrite: 0,
  };
  const reportedTotal = tokens(value.cost_in_usd_ticks) * USD_PER_TICK;
  return {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    ...(typeof outputDetails.image_tokens === "number" ? { imageOutput: tokens(outputDetails.image_tokens) } : {}),
    totalTokens: Math.max(inputTokens + output, tokens(value.total_tokens)),
    cost: reportedTotal > 0
      ? { ...cost, total: reportedTotal, totalFromProvider: true }
      : { ...cost, total: cost.input + cost.output + cost.cacheRead },
  };
}

/** Read the format from the image's leading bytes: not every CLIProxyAPI upstream reports one. */
function sniffMimeType(base64: string): string | undefined {
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("UklGR")) return "image/webp";
  if (base64.startsWith("R0lGOD")) return "image/gif";
  return undefined;
}

function errorMessage(body: unknown): string | undefined {
  if (!isRecord(body) || !body.error) return undefined;
  if (typeof body.error === "string") return body.error;
  return isRecord(body.error) && typeof body.error.message === "string" ? body.error.message : "CLIProxyAPI returned an error";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function requestImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options: ImagesOptions | undefined,
): Promise<Pick<AssistantImages, "output" | "usage">> {
  const prompt = context.input.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n\n").trim();
  if (!prompt) throw new Error("Image generation needs a text prompt");
  const images = context.input.flatMap((block) =>
    block.type === "image" ? [{ image_url: `data:${block.mimeType};base64,${block.data}` }] : []);

  let payload: unknown = {
    model: model.id,
    response_format: "b64_json",
    ...shapeRequest(model.id, prompt, options),
    ...(images.length > 0 ? { images } : {}),
  };
  payload = await options?.onPayload?.(payload, model) ?? payload;

  const headers = new Headers({ "Content-Type": "application/json" });
  if (options?.apiKey) headers.set("Authorization", `Bearer ${options.apiKey}`);
  for (const [name, value] of Object.entries({ ...model.headers, ...options?.headers })) {
    if (value === null || value === undefined) headers.delete(name);
    else headers.set(name, value);
  }
  const signals = [
    ...(options?.signal ? [options.signal] : []),
    ...(options?.timeoutMs !== undefined ? [AbortSignal.timeout(options.timeoutMs)] : []),
  ];
  // No automatic retry: a request that failed late may already have been billed.
  const response = await (options?.fetch ?? globalThis.fetch)(
    `${model.baseUrl.replace(/\/+$/u, "")}/images/${images.length > 0 ? "edits" : "generations"}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
    },
  );
  await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);

  const text = await response.text();
  const body = parseJson(text);
  // With `nonstream-keepalive-interval` set, CLIProxyAPI commits a 200 before it knows the outcome.
  const failure = errorMessage(body);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${failure ?? (text.trim().slice(0, 500) || response.statusText)}`);
  if (failure) throw new Error(failure);
  if (!isRecord(body) || !Array.isArray(body.data)) throw new Error("CLIProxyAPI returned an unexpected image response");

  const output = body.data.flatMap((item): AssistantImages["output"] => {
    if (!isRecord(item) || typeof item.b64_json !== "string" || !item.b64_json) return [];
    const reported = typeof item.mime_type === "string" ? item.mime_type : undefined;
    return [{ type: "image", data: item.b64_json, mimeType: sniffMimeType(item.b64_json) ?? reported ?? "image/png" }];
  });
  if (output.length === 0) throw new Error("CLIProxyAPI returned no image data");
  const usage = parseUsage(body.usage, model);
  return { output, ...(usage ? { usage } : {}) };
}

/** Pi's image contract: never rejects, failures come back in the result. */
export const cpaImages: ProviderImages = {
  async generateImages(model, context, options) {
    const result = { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
    try {
      return { ...result, ...await requestImages(model, context, options), stopReason: "stop" };
    } catch (error) {
      return {
        ...result,
        output: [],
        stopReason: options?.signal?.aborted ? "aborted" : "error",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  },
};
