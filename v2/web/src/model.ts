// Workers AI calls: streamed text for answers and briefs, yes/no decisions for watches.
import type { Env } from './env';

/** Picked 2026-12-25 on our own events: grounded, cited, about 25 neurons an answer ($0.10/M in, $0.30/M out). */
const WRITER = '@cf/google/gemma-4-26b-a4b-it';
const DECIDER = '@cf/cloudflare/clef-flash';
/** Clef bills input only. */
const DECIDER_NEURONS_PER_TOKEN = 0.003455;

export interface Message {
  role: 'system' | 'user';
  content: string;
}

interface Chunk {
  choices?: Array<{ delta?: { content?: string | null } }>;
  usage?: { neurons?: number };
}

export class ModelError extends Error {
  override name = 'ModelError';
}

/** Stream the writer's text. Returns the neurons used. */
export async function* write(env: Env, messages: Message[], maxTokens: number): AsyncGenerator<string, number> {
  let stream: ReadableStream<Uint8Array>;
  try {
    // The model is newer than the installed types.
    stream = (await env.AI.run(WRITER as keyof AiModels, {
      messages,
      max_tokens: maxTokens,
      temperature: 0.2,
      stream: true,
      chat_template_kwargs: { enable_thinking: false },
    } as never)) as unknown as ReadableStream<Uint8Array>;
  } catch (err) {
    throw new ModelError((err as Error).message);
  }
  let neurons = 0;
  for await (const data of sseData(stream)) {
    if (data === '[DONE]') break;
    const chunk = JSON.parse(data) as Chunk;
    // Usage comes per chunk and adds up; the closing summary line has no `choices` and would count it twice.
    if (!chunk.choices) continue;
    neurons += chunk.usage?.neurons ?? 0;
    const text = chunk.choices[0]?.delta?.content;
    if (text) yield text;
  }
  return neurons;
}

/** The `data:` payloads of a server-sent event stream. */
export async function* sseData(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let buf = '';
  for await (const part of stream.pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>)) {
    buf += part;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trimEnd();
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trimStart();
    }
  }
}

/** How likely the answer to a yes/no question about `state` is yes, 0 to 1. */
export async function decide(env: Env, state: unknown, question: string): Promise<{ yes: number; neurons: number }> {
  const res = (await env.AI.run(DECIDER as keyof AiModels, {
    model: 'clef-flash',
    state: JSON.stringify(state),
    questions: { q: { type: 'noul', instructions: question } },
  } as never)) as { answers?: { q?: { noul?: number } }; usage?: { input_tokens?: number } };
  const yes = res.answers?.q?.noul;
  if (typeof yes !== 'number') throw new ModelError('the decision model gave no answer');
  return { yes, neurons: (res.usage?.input_tokens ?? 0) * DECIDER_NEURONS_PER_TOKEN };
}
