import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { z } from "zod";
import {
  SAMPLE_RATE,
  subtreeOutline,
  TARGET_WORDS,
  resamplePcm,
  toPcm,
  type AudioScript,
  type AudioScriptRequest,
  type SpeakRequest,
  type VoiceProviderId,
} from "../src/shared/audio.ts";
import { buildTieredContext } from "../src/shared/context.ts";
import { buildSourceContext } from "../src/shared/sources.ts";
import { ProviderError, withRetry, type Provider } from "./providers/types.ts";

/**
 * Audio overviews, in two steps like NotebookLM's: a text model writes a
 * script, then a speech model voices each turn. The web app calls speak once
 * per turn so it can show progress, then joins the clips.
 */

const SCRIPT_SYSTEM = `You write the script for a short audio overview of a person's thinking map: a node, everything that grew under it, and the sources attached to it. It will be read aloud by speech synthesis.

Rules:
- Use only what is in the map and the sources. Do not invent facts, numbers or names. When a point comes from a source, say which source in plain words ("the battery report says…").
- Speak to a listener who has not seen the map. Start with what the topic is and why it matters, then the main threads, open questions, and what to do next.
- Plain spoken language. No markdown, lists, headings, emoji, stage directions or sound effects. Write numbers the way they are said.
- Keep each turn under 70 words, so it sounds like conversation.`;

const FORMAT_INSTRUCTIONS = {
  "deep-dive":
    "Two hosts, A and B. A guides the conversation and asks what a curious listener would ask; B explains and connects the ideas. They build on each other, sometimes disagree briefly, and end with the key takeaways.",
  brief:
    "One host, A, alone. A brisk summary of the key points and the next step. Every turn has speaker A.",
  debate:
    "Two hosts, A and B, take opposite sides on the main choice in the map, using its arguments and sources fairly, then each says what would change their mind.",
} as const;

const ScriptSchema = z.object({
  title: z.string(),
  turns: z
    .array(z.object({ speaker: z.enum(["A", "B"]), text: z.string().min(1) }))
    .min(1),
});

const SCRIPT_JSON_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    turns: {
      type: "array",
      items: {
        type: "object",
        properties: {
          speaker: { type: "string", enum: ["A", "B"] },
          text: { type: "string" },
        },
        required: ["speaker", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["title", "turns"],
  additionalProperties: false,
};

export async function writeScript(
  provider: Provider,
  req: AudioScriptRequest,
): Promise<AudioScript> {
  const node = req.graph.nodes.find((n) => n.id === req.nodeId);
  if (!node) throw new ProviderError("That node no longer exists.", 400);
  const branch = buildTieredContext(req.graph, req.nodeId);
  const sources = req.sources ?? [];
  const src = buildSourceContext(req.graph, req.nodeId, sources, req.focus);
  const words = TARGET_WORDS[req.format][req.length];
  const task = [
    FORMAT_INSTRUCTIONS[req.format],
    `Aim for about ${words} words in total.`,
    req.focus ? `The person wants the overview to focus on: ${req.focus}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const result = await provider.generate({
    model: req.model,
    system: SCRIPT_SYSTEM,
    stablePrefix: [branch.stablePrefix, src.stable]
      .filter(Boolean)
      .join("\n\n"),
    prompt: [
      src.focus,
      src.pinned,
      branch.focus,
      `## The part of the map to cover\n${subtreeOutline(req.graph, req.nodeId)}`,
      `## Task\n${task}`,
    ]
      .filter(Boolean)
      .join("\n\n"),
    schema: SCRIPT_JSON_SCHEMA,
    schemaName: "script",
    graph: req.graph,
    sources,
    maxToolRounds: 2,
  });
  const parsed = ScriptSchema.safeParse(result.output);
  if (!parsed.success)
    throw new ProviderError(
      "The model's script did not have the expected shape.",
    );
  const turns = parsed.data.turns
    .map((t) => ({
      speaker: req.format === "brief" ? ("A" as const) : t.speaker,
      text: t.text.trim(),
    }))
    .filter((t) => t.text);
  return { title: parsed.data.title.trim() || node.title, turns };
}

// ---------------------------------------------------------------------------
// Voices

export interface VoiceProvider {
  id: VoiceProviderId;
  label: string;
  /** Returns 24 kHz, 16-bit mono PCM. */
  speak(req: SpeakRequest): Promise<Uint8Array>;
}

/** Each host's style, given to models that take instructions. */
const HOST_STYLE = {
  A: "Warm, curious podcast host. Natural pace, light energy, conversational.",
  B: "Calm, thoughtful expert guest. Clear and friendly, unhurried.",
} as const;

const MAX_TURN_CHARS = 4_000;

function checkText(text: string) {
  const t = text.trim();
  if (!t) throw new ProviderError("Nothing to say.", 400);
  if (t.length > MAX_TURN_CHARS)
    throw new ProviderError("That turn is too long to voice.", 400);
  return t;
}

export function openaiVoice(
  client: Pick<OpenAI, "audio"> = new OpenAI(),
): VoiceProvider {
  // marin and cedar are OpenAI's recommended voices for quality.
  const voices = { A: "marin", B: "cedar" } as const;
  return {
    id: "openai",
    label: "OpenAI voices",
    async speak(req) {
      const res = await client.audio.speech.create({
        model: "gpt-4o-mini-tts",
        voice: voices[req.speaker],
        input: checkText(req.text),
        instructions: HOST_STYLE[req.speaker],
        response_format: "pcm", // raw 24 kHz 16-bit mono
      });
      return toPcm(new Uint8Array(await res.arrayBuffer())).pcm;
    },
  };
}

export function geminiVoice(
  client: Pick<GoogleGenAI, "models"> = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
  }),
): VoiceProvider {
  const voices = { A: "Kore", B: "Puck" } as const;
  return {
    id: "gemini",
    label: "Gemini voices",
    async speak(req) {
      const style =
        req.speaker === "A"
          ? "warmly and with curiosity"
          : "calmly and clearly";
      const res = await withRetry(() =>
        client.models.generateContent({
          model: "gemini-3.8-flash-tts",
          contents: [
            {
              role: "user",
              parts: [{ text: `Say ${style}: ${checkText(req.text)}` }],
            },
          ],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: voices[req.speaker] },
              },
            },
          },
        }),
      );
      const part = res.candidates?.[0]?.content?.parts?.find(
        (p) => p.inlineData?.data,
      );
      if (!part?.inlineData?.data)
        throw new ProviderError("Gemini returned no audio.");
      const { pcm, sampleRate } = toPcm(
        new Uint8Array(Buffer.from(part.inlineData.data, "base64")),
      );
      const rate =
        sampleRate ??
        Number(
          part.inlineData.mimeType?.match(/rate=(\d+)/)?.[1] ?? SAMPLE_RATE,
        );
      return resamplePcm(pcm, rate, SAMPLE_RATE);
    },
  };
}

export function defaultVoices(): Map<VoiceProviderId, VoiceProvider> {
  const list: VoiceProvider[] = [];
  if (process.env.OPENAI_API_KEY) list.push(openaiVoice());
  if (process.env.GEMINI_API_KEY) list.push(geminiVoice());
  return new Map(list.map((v) => [v.id, v]));
}
