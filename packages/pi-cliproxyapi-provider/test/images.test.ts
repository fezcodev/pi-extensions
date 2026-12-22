import test from "node:test";
import assert from "node:assert/strict";
import { CPA_IMAGES_API, buildImageModel, cpaImages, gptImageSize, isImageGenerationModel } from "../src/images.ts";
import { buildProviderModels } from "../src/provider.ts";
import { buildProviderRegistration } from "../src/registration.ts";
import { ProviderRuntime } from "../src/runtime.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";

const PNG = "iVBORw0KGgoAAAA";
const JPEG = "/9j/4AAQSkZJRg";

function imageModel(id: string): any {
  return { ...buildImageModel({ id }), provider: "cpa", baseUrl: "http://localhost:8317/v1/" };
}

function fakeFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; headers: Headers; body: any; signal?: AbortSignal }> = [];
  const fetch: any = async (url: string, init: any) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body), signal: init.signal });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };
  return { calls, fetch };
}

const text = (value: string) => ({ type: "text" as const, text: value });

test("recognises image generation models on any route, and not video or chat models", () => {
  for (const id of ["gpt-image-2", "gpt-image-2.6", "team/gpt-image-2.6-flare", "grok-imagine-image", "grok-imagine-image-2.0"]) {
    assert.equal(isImageGenerationModel(id), true, id);
  }
  for (const id of ["gpt-6-sol", "grok-imagine-video", "gemini-3-pro", "my-gpt-image-2"]) {
    assert.equal(isImageGenerationModel(id), false, id);
  }
});

test("publishes image models as pi image models instead of chat models", () => {
  const built = buildProviderModels([{ id: "gpt-6-sol" }, { id: "gpt-image-2.6" }], {}, {});
  assert.deepEqual(built.models.map((model) => model.id), ["gpt-6-sol"]);
  assert.equal(built.stats.total, 1);
  assert.deepEqual(built.stats.unmatchedModelIds, ["gpt-6-sol"]);

  const { config } = buildProviderRegistration(DEFAULT_CONFIG, built.models, undefined, undefined, built.imageModels);
  assert.deepEqual(config.models[1], {
    type: "image",
    id: "gpt-image-2.6",
    name: "gpt-image-2.6",
    api: CPA_IMAGES_API,
    input: ["text", "image"],
    output: ["image"],
    cost: { input: 5, output: 30, cacheRead: 1.25, cacheWrite: 0 },
  });
  assert.equal(config.images?.[CPA_IMAGES_API], cpaImages);
});

test("a refresh that only adds an image model reaches pi", async () => {
  const registrations: any[] = [];
  const snapshot = (ids: string[]): any => ({ built: buildProviderModels(ids.map((id) => ({ id })), {}, {}) });
  const after = snapshot(["gpt-6-sol", "gpt-image-2.6"]);
  const runtime = new ProviderRuntime({
    pi: { registerProvider: (_name: string, provider: any) => registrations.push(provider) } as any,
    config: DEFAULT_CONFIG,
    catalog: {
      load: async () => snapshot(["gpt-6-sol"]),
      refresh: async () => ({ snapshot: after, models: { updated: true }, metadata: { updated: false } }),
    } as any,
  });
  await runtime.start();
  await runtime.refresh("models", "background");
  assert.deepEqual(registrations.map((provider) => provider.models.map((model: any) => model.id)), [
    ["gpt-6-sol"],
    ["gpt-6-sol", "gpt-image-2.6"],
  ]);
  const refreshed = await runtime.refreshModels({ allowNetwork: true, signal: new AbortController().signal } as any);
  assert.deepEqual(refreshed.map((model) => model.id), ["gpt-6-sol", "gpt-image-2.6"]);
});

test("every GPT Image size stays within the API's limits and near the requested ratio", () => {
  assert.equal(gptImageSize(), undefined);
  assert.equal(gptImageSize("1:1"), "1024x1024");
  assert.equal(gptImageSize("16:9", "4K"), "3840x2160");
  assert.equal(gptImageSize("9:16", "4k"), "2160x3840");
  for (const ratio of ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9", "3:1", "1:3", "5:4"]) {
    for (const size of ["1K", "2K", "4K"]) {
      const label = `${ratio} ${size}`;
      const [width, height] = gptImageSize(ratio, size)!.split("x").map(Number);
      const [w, h] = ratio.split(":").map(Number);
      assert.ok(width % 16 === 0 && height % 16 === 0, label);
      assert.ok(Math.max(width, height) <= 3840, label);
      assert.ok(Math.max(width / height, height / width) <= 3, label);
      assert.ok(width * height >= 655_360 && width * height <= 8_294_400, label);
      assert.ok(Math.abs(width / height / (w / h) - 1) < 0.03, label);
    }
  }
  assert.throws(() => gptImageSize("4:1"), /1:3 to 3:1/);
  assert.throws(() => gptImageSize("wide"), /Invalid aspectRatio/);
  assert.throws(() => gptImageSize("1:1", "8K"), /Unsupported size/);
});

test("generates with GPT Image and prices the reported tokens", async () => {
  const { calls, fetch } = fakeFetch({
    data: [{ b64_json: PNG }],
    usage: { input_tokens: 19, input_tokens_details: { image_tokens: 0, text_tokens: 19 }, output_tokens: 343, output_tokens_details: { image_tokens: 343 }, total_tokens: 362 },
  });
  const statuses: number[] = [];
  const result = await cpaImages.generateImages(imageModel("gpt-image-2.6"), { input: [text("A fox")] }, {
    apiKey: "test-key",
    aspectRatio: "16:9",
    size: "4K",
    headers: { "X-Extra": "1" },
    fetch,
    onResponse: ({ status }) => { statuses.push(status); },
  });

  assert.equal(calls[0].url, "http://localhost:8317/v1/images/generations");
  assert.equal(calls[0].headers.get("authorization"), "Bearer test-key");
  assert.equal(calls[0].headers.get("x-extra"), "1");
  assert.deepEqual(calls[0].body, {
    model: "gpt-image-2.6",
    response_format: "b64_json",
    prompt: "A fox\n\nAspect ratio: 16:9.",
    size: "3840x2160",
  });
  assert.deepEqual(statuses, [200]);
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(result.output, [{ type: "image", data: PNG, mimeType: "image/png" }]);
  assert.equal(result.usage?.imageOutput, 343);
  assert.equal(result.usage?.cost.total.toFixed(6), "0.010385");
});

test("sends input images to the edits endpoint and prices them at the image rate", async () => {
  const { calls, fetch } = fakeFetch({
    data: [{ b64_json: PNG }],
    usage: { input_tokens: 1557, input_tokens_details: { image_tokens: 1536, text_tokens: 21 }, output_tokens: 343, total_tokens: 1900 },
  });
  const result = await cpaImages.generateImages(imageModel("gpt-image-2.6-flare"), {
    input: [text("Make it blue"), { type: "image", data: PNG, mimeType: "image/png" }],
  }, { apiKey: "test-key", fetch });

  assert.equal(calls[0].url, "http://localhost:8317/v1/images/edits");
  assert.deepEqual(calls[0].body.images, [{ image_url: `data:image/png;base64,${PNG}` }]);
  assert.equal(calls[0].body.prompt, "Make it blue");
  assert.equal("size" in calls[0].body, false);
  assert.equal(result.usage?.cost.input.toFixed(6), "0.012393");
});

test("Grok takes ratio and resolution fields, and its reported cost wins", async () => {
  const { calls, fetch } = fakeFetch({ data: [{ b64_json: JPEG }], usage: { cost_in_usd_ticks: 200_000_000 } });
  const model = imageModel("grok-imagine-image");
  const result = await cpaImages.generateImages(model, { input: [text("A fox")] }, { aspectRatio: "3:2", size: "2K", fetch });
  assert.deepEqual(calls[0].body, {
    model: "grok-imagine-image",
    response_format: "b64_json",
    prompt: "A fox",
    aspect_ratio: "3:2",
    resolution: "2k",
  });
  assert.equal(result.output[0].type === "image" && result.output[0].mimeType, "image/jpeg");
  assert.equal(result.usage?.cost.total.toFixed(4), "0.0200");

  const rejected = await cpaImages.generateImages(model, { input: [text("A fox")] }, { size: "4K", fetch });
  assert.match(rejected.errorMessage ?? "", /accept "1K" or "2K"/);
  assert.equal(calls.length, 1);
});

test("reports failures in the result instead of rejecting", async () => {
  const model = imageModel("gpt-image-2.6");
  const run = (body: unknown, status?: number, input: any[] = [text("A fox")]) =>
    cpaImages.generateImages(model, { input }, { fetch: fakeFetch(body, status).fetch });

  assert.equal((await run({ error: { message: "quota exhausted" } }, 429)).errorMessage, "HTTP 429: quota exhausted");
  assert.equal((await run("<html>bad gateway</html>", 502)).errorMessage, "HTTP 502: <html>bad gateway</html>");
  // Leading blank lines and a 200 are what CLIProxyAPI's non-stream keepalive sends before a late failure.
  assert.equal((await run('\n\n{"error":{"message":"upstream failed"}}')).errorMessage, "upstream failed");
  assert.match((await run({ data: [] })).errorMessage ?? "", /no image data/);
  assert.match((await run({ data: [] }, 200, [])).errorMessage ?? "", /text prompt/);

  const controller = new AbortController();
  controller.abort();
  const aborted = await cpaImages.generateImages(model, { input: [text("A fox")] }, {
    signal: controller.signal,
    fetch: (async (_url: unknown, init: any) => { init.signal.throwIfAborted(); }) as any,
  });
  assert.equal(aborted.stopReason, "aborted");
});
