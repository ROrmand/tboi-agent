import { randomUUID } from "node:crypto";

const POLL_INTERVAL_MS = 750;
const JOB_TIMEOUT_MS = 120000;

export async function assertComfyUiReady(baseUrl) {
  const url = baseUrl.replace(/\/$/, "");
  let response;
  try {
    response = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    const detail = error.cause?.code ? ` (${error.cause.code})` : "";
    throw new Error(`ComfyUI is not running at ${url}${detail}. Start ComfyUI, wait for its “Starting server” message, then retry.`);
  }
  if (!response.ok) {
    throw new Error(`ComfyUI health check failed at ${url}/system_stats (HTTP ${response.status}). Start or repair ComfyUI, then retry.`);
  }
}

export async function generateComfyImage({ baseUrl, checkpoint, prompt, negative, width = 512, height = 512, seed, guide, denoise = 0.2, editorStill = false, onStage = () => {} }) {
  const url = baseUrl.replace(/\/$/, "");
  const clientId = `nebius-isaac-${randomUUID()}`;
  const workflow = buildWorkflow(checkpoint, prompt, negative, width, height, seed);
  // Distilled checkpoints need the existing short schedule and low guidance.
  if (editorStill && !/turbo|lightning|lcm|hyper[-_ ]?sd/i.test(checkpoint)) {
    Object.assign(workflow["5"].inputs, { steps: 24, cfg: 6 });
  }
  if (guide !== undefined) {
    if (!Buffer.isBuffer(guide) || !guide.length || !Number.isFinite(denoise) || denoise <= 0 || denoise > 1) {
      throw new Error("Expected a guide image and denoise strength in (0, 1].");
    }
    const form = new FormData();
    const filename = `${clientId}.png`;
    form.append("image", new Blob([guide], { type: "image/png" }), filename);
    form.append("type", "temp");
    const uploaded = await fetch(`${url}/upload/image`, {
      method: "POST", body: form, signal: AbortSignal.timeout(30000),
    });
    if (!uploaded.ok) throw new Error(`ComfyUI guide upload failed (${uploaded.status}).`);
    const result = await uploaded.json();
    if (result.name !== filename || result.type !== "temp" || result.subfolder) {
      throw new Error("Unexpected ComfyUI guide path.");
    }
    workflow["8"] = { class_type: "LoadImage", inputs: { image: `${filename} [temp]` } };
    workflow["4"] = { class_type: "VAEEncode", inputs: { pixels: ["8", 0], vae: ["1", 2] } };
    workflow["5"].inputs.denoise = denoise;
    workflow["7"] = { class_type: "PreviewImage", inputs: { images: ["6", 0] } };
  }
  const response = await fetch(`${url}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, prompt: workflow }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`ComfyUI is unavailable (${response.status}). Start it at ${url}.`);
  const queued = await response.json();
  if (!queued.prompt_id) throw new Error("ComfyUI did not return a prompt ID.");

  onStage("image");
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    const historyResponse = await fetch(`${url}/history/${queued.prompt_id}`, { signal: AbortSignal.timeout(15000) });
    if (!historyResponse.ok) continue;
    const history = await historyResponse.json();
    const job = history[queued.prompt_id];
    if (!job) continue;
    if (job.status?.status_str === "error") throw new Error("ComfyUI could not render the image. Check its terminal for the model error.");
    const image = Object.values(job.outputs || {}).flatMap((output) => output.images || [])[0];
    if (!image) continue;
    const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder || "", type: image.type || "output" });
    const imageResponse = await fetch(`${url}/view?${query}`, { signal: AbortSignal.timeout(30000) });
    if (!imageResponse.ok) throw new Error(`ComfyUI rendered an image but it could not be downloaded (${imageResponse.status}).`);
    return Buffer.from(await imageResponse.arrayBuffer());
  }
  throw new Error("ComfyUI image generation timed out after 120 seconds.");
}

function buildWorkflow(checkpoint, prompt, negative = "text, letters, words, UI, border, frame, character, scenery, room, multiple objects, photorealistic", width = 512, height = 512, seed = Math.floor(Math.random() * 2147483647)) {
  return {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: prompt, clip: ["1", 1] } },
    "3": { class_type: "CLIPTextEncode", inputs: { text: negative, clip: ["1", 1] } },
    "4": { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    "5": { class_type: "KSampler", inputs: { seed, steps: 4, cfg: 1, sampler_name: "euler_ancestral", scheduler: "normal", denoise: 1, model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0] } },
    "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    "7": { class_type: "SaveImage", inputs: { filename_prefix: "nebius_isaac", images: ["6", 0] } },
  };
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
