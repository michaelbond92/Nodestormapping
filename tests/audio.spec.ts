import type { GoogleGenAI } from "@google/genai";
import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { geminiVoice, openaiVoice, writeScript } from "../server/audio.ts";
import type { GenerateRequest, Provider } from "../server/providers/types.ts";
import {
  joinToWav,
  resamplePcm,
  SAMPLE_RATE,
  subtreeOutline,
  toPcm,
} from "../src/shared/audio.ts";
import type { MapGraph, MapNode, Source } from "../src/shared/types.ts";

const node = (
  id: string,
  i: number,
  extra: Partial<MapNode> = {},
): MapNode => ({
  id,
  title: `Title ${id}`,
  body: `Body ${id}`,
  summary: `Summary ${id}`,
  kind: "idea",
  pinned: false,
  createdAt: i,
  ...extra,
});

/** root -> topic -> (a, b), b -> c. Audio is made for "topic". */
const graph: MapGraph = {
  nodes: [
    node("root", 0, { title: "Home energy", sourceIds: ["src_a"] }),
    node("topic", 1, { title: "Batteries" }),
    node("a", 2, {
      title: "Cost",
      citations: [{ passageId: "src_a-p1", quote: "12,000 dollars" }],
    }),
    node("b", 3, { title: "Backup power" }),
    node("c", 4, { title: "Outage length", kind: "question" }),
  ],
  edges: [
    { id: "e0", source: "root", target: "topic" },
    { id: "e1", source: "topic", target: "a" },
    { id: "e2", source: "topic", target: "b" },
    { id: "e3", source: "b", target: "c" },
  ],
};

const source: Source = {
  id: "src_a",
  title: "Battery report",
  origin: "r.txt",
  kind: "text",
  addedAt: 0,
  passages: [
    { id: "src_a-p1", index: 1, text: "Batteries add 12,000 dollars." },
  ],
};

describe("subtreeOutline", () => {
  it("prints the node and its descendants as a tree with citations, not ancestors", () => {
    const out = subtreeOutline(graph, "topic");
    expect(out).toBe(
      [
        "- [idea] Batteries",
        "  Body topic",
        "  - [idea] Cost",
        "    Body a",
        '    (cites src_a-p1: "12,000 dollars")',
        "  - [idea] Backup power",
        "    Body b",
        "    - [question] Outage length",
        "      Body c",
      ].join("\n"),
    );
    expect(out).not.toContain("Home energy");
  });
});

describe("PCM and WAV", () => {
  const pcm = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0]);

  it("joins clips with a pause into a valid 24 kHz WAV and reads it back", () => {
    const wav = joinToWav([pcm, pcm], 1);
    const pauseBytes = Math.round(SAMPLE_RATE / 1000) * 2;
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    const back = toPcm(wav);
    expect(back.sampleRate).toBe(SAMPLE_RATE);
    expect(back.pcm.byteLength).toBe(16 + pauseBytes);
    expect([...back.pcm.subarray(0, 8)]).toEqual([...pcm]);
  });

  it("passes raw PCM through and trims a half sample", () => {
    expect(toPcm(new Uint8Array([1, 0, 2]))).toEqual({
      pcm: new Uint8Array([1, 0]),
      sampleRate: null,
    });
  });

  it("resamples by rate", () => {
    const out = resamplePcm(pcm, 24_000, 12_000);
    expect(out.byteLength).toBe(4);
    expect(resamplePcm(pcm, 24_000, 24_000)).toBe(pcm);
  });
});

describe("writeScript", () => {
  const fake = (output: unknown, seen: GenerateRequest[]): Provider => ({
    id: "anthropic",
    label: "fake",
    models: [],
    defaultModel: "m",
    unavailableReason: async () => null,
    webSearch: async () => {
      throw new Error("unused");
    },
    transcribe: async () => {
      throw new Error("not used");
    },
    generate: async (req) => {
      seen.push(req);
      return {
        output,
        nodesRead: [],
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
    },
  });

  it("sends the subtree, sources and format, and forces one host for a brief", async () => {
    const seen: GenerateRequest[] = [];
    const script = await writeScript(
      fake(
        {
          title: "Batteries, briefly",
          turns: [
            {
              speaker: "A",
              text: "Batteries cost about twelve thousand dollars.",
            },
            { speaker: "B", text: " They also cover outages. " },
            { speaker: "A", text: "   " },
          ],
        },
        seen,
      ),
      {
        graph,
        nodeId: "topic",
        provider: "anthropic",
        model: "m",
        format: "brief",
        length: "short",
        focus: "costs",
        sources: [source],
      },
    );
    expect(script.turns).toEqual([
      { speaker: "A", text: "Batteries cost about twelve thousand dollars." },
      { speaker: "A", text: "They also cover outages." },
    ]);
    const req = seen[0]!;
    expect(req.prompt).toContain("- [question] Outage length");
    expect(req.prompt).toContain("One host, A, alone");
    expect(req.prompt).toContain("about 200 words");
    expect(req.prompt).toContain("focus on: costs");
    expect(req.prompt).toContain("Home energy"); // the branch above, for framing
    expect(req.stablePrefix).toContain('<passage id="src_a-p1"');
  });

  it("rejects a malformed script", async () => {
    await expect(
      writeScript(fake({ turns: [] }, []), {
        graph,
        nodeId: "topic",
        provider: "anthropic",
        model: "m",
        format: "deep-dive",
        length: "short",
      }),
    ).rejects.toThrow("expected shape");
  });
});

describe("voices", () => {
  it("asks OpenAI for raw PCM in each host's voice", async () => {
    const calls: Array<{
      voice: string;
      response_format: string;
      model: string;
    }> = [];
    const voice = openaiVoice({
      audio: {
        speech: {
          create: async (p: {
            voice: string;
            response_format: string;
            model: string;
          }) => {
            calls.push(p);
            return {
              arrayBuffer: async () => new Uint8Array([1, 0, 2, 0]).buffer,
            };
          },
        },
      },
    } as unknown as Pick<OpenAI, "audio">);
    const pcm = await voice.speak({
      voiceProvider: "openai",
      speaker: "B",
      format: "deep-dive",
      text: "Hi",
    });
    expect([...pcm]).toEqual([1, 0, 2, 0]);
    expect(calls[0]).toMatchObject({
      voice: "cedar",
      response_format: "pcm",
      model: "gpt-4o-mini-tts",
    });
    await expect(
      voice.speak({
        voiceProvider: "openai",
        speaker: "A",
        format: "brief",
        text: "  ",
      }),
    ).rejects.toThrow("Nothing to say");
  });

  it("decodes Gemini audio, stripping a WAV header and resampling", async () => {
    const wav48k = (() => {
      const w = joinToWav([new Uint8Array([0, 0, 10, 0, 20, 0, 30, 0])], 0);
      new DataView(w.buffer).setUint32(24, 48_000, true); // pretend 48 kHz
      return w;
    })();
    const voice = geminiVoice({
      models: {
        generateContent: async (p: {
          config: {
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
            };
          };
        }) => {
          expect(
            p.config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName,
          ).toBe("Kore");
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/wav",
                        data: Buffer.from(wav48k).toString("base64"),
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    } as unknown as Pick<GoogleGenAI, "models">);
    const pcm = await voice.speak({
      voiceProvider: "gemini",
      speaker: "A",
      format: "deep-dive",
      text: "Hi",
    });
    expect(pcm.byteLength).toBe(4); // 4 samples at 48 kHz become 2 at 24 kHz
  });
});
