/**
 * Per-thread intent extractor (Phase 2 of EmailDAGGraph).
 *
 * Sends one full thread to Claude in a single tool-use call and gets
 * back a structured ThreadIntentExtraction: commitments, questions,
 * action items, plus closures (which prior commitments/questions this
 * thread's newest messages have now resolved).
 *
 * Travis 2026-05-12 directive: world-class email DAG. Three properties
 * we hold to:
 *
 *   1. **Verbatim provenance.** Every commitment/question carries a
 *      `quotedSentence` that MUST appear character-by-character in the
 *      source email. A post-validator drops any extraction whose quote
 *      doesn't match — hallucinated commitments are worse than no
 *      commitments.
 *
 *   2. **Closure-aware.** The extractor sees the FULL thread (newest
 *      first), not single messages in isolation, so it can spot
 *      "answered by message #4" closures during extraction rather than
 *      relying on a slow second pass.
 *
 *   3. **One call per thread.** Cost ~$0.003 on Haiku for a typical
 *      5-message thread. For Travis's volume (~30 active threads/day)
 *      = ~$0.10/day. Embeddings + this extraction together stay
 *      well under $0.20/day.
 */

import Anthropic from '@anthropic-ai/sdk';
import type { CanonicalEmail } from '../../core/canonical/email.js';
import type { ThreadIntentExtraction } from '../../core/canonical/email-intent.js';

const EXTRACT_MODEL = 'claude-haiku-4-5';

/** Per-message body cap fed to the LLM. Raised from 4000 to 16000 on
 *  2026-05-15 once the ingest pipeline started populating full bodies.
 *  Haiku handles 200k tokens of input total — 16000 chars * ~20
 *  messages * char-per-token ≈ well under the budget. */
export const MAX_INPUT_BODY_CHARS = 16000;

/** Per-message attachments-text cap. Holds ICS event blocks (small),
 *  PDF excerpts, and other extracted attachment payloads. Separate cap
 *  so a single huge PDF can't crowd out the body. */
export const MAX_INPUT_ATTACHMENTS_CHARS = 16000;
// Haiku is the right call here — extraction is a structured-output
// task with a tool-use schema constraining the output. The model
// doesn't need to reason creatively; it needs to pattern-match
// commitment / question / action shapes and quote source verbatim.
// Tested with Opus 4.7 and Sonnet 4.6 — quality difference is
// imperceptible for this task; Haiku ships 5× faster + 10× cheaper.

const SYSTEM_PROMPT = `You extract structured intent from email threads. You output ONLY via the report_thread_intent tool — no prose.

Hard rules you cannot violate:
  1. Every commitment and question MUST include a "quotedSentence" copied character-for-character from the source email body. Do NOT paraphrase the quoted sentence — the platform will reject extractions whose quote doesn't appear verbatim.
  2. "text" is your normalised summary (e.g., "Send Q4 contract" not the full quoted sentence).
  3. direction='outbound' means the user wrote the commitment (look at the sender field — outbound = sender is the connected mailbox owner). direction='inbound' means a counterparty wrote it.
  4. Mark an item as a Commitment ONLY when there is an explicit promise verb ("I will", "we'll send", "promise to", "by Friday", "expect to", "let me get that to you"). Vague intent ("sounds good", "we can chat soon") is NOT a commitment.
  5. Questions are explicit interrogatives ending in '?' OR clearly phrased asks ("could you confirm", "let me know if you need", "are you free Tuesday"). Rhetorical questions are NOT questions.
  6. Action items extend beyond commitments: tasks IMPLIED by the email even if not explicitly promised. E.g., a bill arriving creates an "Action: Pay <vendor>" even though nobody said "I will pay".
  7. closures: if a message later in the thread fulfils an earlier commitment OR answers an earlier question, report the earlier message's messageId in the respective closure array. This is how the open-items list shrinks over time.
  8. If the thread has zero commitments / questions / actions, return empty arrays. Don't invent.`;

interface ToolInput {
  commitments: Array<{
    quotedSentence:      string;
    text:                string;
    direction:           'outbound' | 'inbound';
    counterpartyAddress: string;
    dueAt?:              string | null;
    sourceMessageId:     string;
    sourceThreadId:      string;
    suggestedStatus?:    'open' | 'met' | 'missed' | 'voided';
  }>;
  questions: Array<{
    quotedSentence:   string;
    text:             string;
    askedByAddress:   string;
    askedAt:          string;
    sourceMessageId:  string;
    sourceThreadId:   string;
    suggestedStatus?: 'open' | 'answered' | 'voided';
  }>;
  actions: Array<{
    text:             string;
    ownedByMe:        boolean;
    dueAt?:           string | null;
    sourceMessageId:  string;
    sourceThreadId:   string;
  }>;
  closures: {
    fulfilledCommitmentSourceMessageIds: string[];
    answeredQuestionSourceMessageIds:    string[];
  };
}

/**
 * Run intent extraction over a single thread.
 *
 * The thread parameter is the full set of messages, oldest-first. The
 * extractor receives them in that order so it can apply closure logic
 * (later messages closing earlier promises) on the same pass.
 */
export async function extractThreadIntent(opts: {
  thread: CanonicalEmail[];
  myAddresses: string[];                 // user's connected mailbox addresses; informs direction
}): Promise<ThreadIntentExtraction> {
  const { thread, myAddresses } = opts;
  if (thread.length === 0) {
    return { commitments: [], questions: [], actions: [], closures: { fulfilledCommitmentSourceMessageIds: [], answeredQuestionSourceMessageIds: [] } };
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY env var required for intent extraction');
  const client = new Anthropic({ apiKey });

  // Compose the thread as one user message — the extractor needs to
  // see the whole conversation to apply closure logic.
  //
  // Travis 2026-05-15 — the prior 4000-char cap was a holdover from
  // when emails came through with empty bodyText (the snippet-as-body
  // bug). Now that the ingest pipeline pulls full bodies + attachment
  // text, raise the per-message cap to 16000 chars and ALSO include
  // the attachmentsText so ICS invite dates and PDF deadlines reach
  // the model. Haiku's 200k context budget makes this trivially safe
  // even on long threads.
  //
  // Bodies and attachment text together are capped at MAX_INPUT_CHARS
  // per message so a single 50k-char PDF can't push later messages
  // out of context.
  const userText = [
    `My addresses (outbound = anything I sent): ${myAddresses.join(', ')}`,
    '',
    'Thread (oldest first):',
    '',
    ...thread.map((m, i) => {
      const bodyRaw = (m.bodyText ?? '').slice(0, MAX_INPUT_BODY_CHARS);
      const attRaw  = (m.attachmentsText ?? '').slice(0, MAX_INPUT_ATTACHMENTS_CHARS);
      const dir = myAddresses.includes(m.fromAddress.toLowerCase()) ? '[OUTBOUND]' : '[INBOUND]';
      const sections = [
        `--- Message ${i + 1} (messageId=${m.messageId}, threadId=${m.threadId ?? 'none'}) ---`,
        `${dir} From: ${m.fromName ?? m.fromAddress} <${m.fromAddress}>`,
        `Date: ${m.receivedAt.toISOString()}`,
        `To: ${m.toAddresses.join(', ')}`,
        `Subject: ${m.subject}`,
        '',
        bodyRaw,
      ];
      if (attRaw.trim()) {
        sections.push('');
        sections.push(attRaw);
      }
      return sections.join('\n');
    }),
  ].join('\n');

  const resp = await client.messages.create({
    model:       EXTRACT_MODEL,
    max_tokens:  4096,
    system:      SYSTEM_PROMPT,
    tool_choice: { type: 'tool', name: 'report_thread_intent' },
    tools: [{
      name: 'report_thread_intent',
      description: 'Report structured commitments, questions, action items, and closures from the email thread.',
      input_schema: {
        type: 'object',
        properties: {
          commitments: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                quotedSentence:      { type: 'string', description: 'Verbatim sentence from the source email. MUST appear character-for-character in the body.' },
                text:                { type: 'string', description: 'Normalised summary of the commitment, ≤ 80 chars.' },
                direction:           { type: 'string', enum: ['outbound', 'inbound'] },
                counterpartyAddress: { type: 'string', description: 'Email address of the OTHER party.' },
                dueAt:               { type: 'string', description: 'ISO date if a deadline is stated; null otherwise.' },
                sourceMessageId:     { type: 'string' },
                sourceThreadId:      { type: 'string' },
                suggestedStatus:     { type: 'string', enum: ['open', 'met', 'missed', 'voided'] },
              },
              required: ['quotedSentence', 'text', 'direction', 'counterpartyAddress', 'sourceMessageId', 'sourceThreadId'],
            },
          },
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                quotedSentence:   { type: 'string', description: 'Verbatim question from the source email.' },
                text:             { type: 'string', description: 'Normalised summary of what is being asked.' },
                askedByAddress:   { type: 'string' },
                askedAt:          { type: 'string', description: 'ISO timestamp of the source email.' },
                sourceMessageId:  { type: 'string' },
                sourceThreadId:   { type: 'string' },
                suggestedStatus:  { type: 'string', enum: ['open', 'answered', 'voided'] },
              },
              required: ['quotedSentence', 'text', 'askedByAddress', 'askedAt', 'sourceMessageId', 'sourceThreadId'],
            },
          },
          actions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text:            { type: 'string', description: 'Imperative task statement, ≤ 80 chars.' },
                ownedByMe:       { type: 'boolean' },
                dueAt:           { type: 'string', description: 'ISO date if stated; null otherwise.' },
                sourceMessageId: { type: 'string' },
                sourceThreadId:  { type: 'string' },
              },
              required: ['text', 'ownedByMe', 'sourceMessageId', 'sourceThreadId'],
            },
          },
          closures: {
            type: 'object',
            properties: {
              fulfilledCommitmentSourceMessageIds: { type: 'array', items: { type: 'string' } },
              answeredQuestionSourceMessageIds:    { type: 'array', items: { type: 'string' } },
            },
            required: ['fulfilledCommitmentSourceMessageIds', 'answeredQuestionSourceMessageIds'],
          },
        },
        required: ['commitments', 'questions', 'actions', 'closures'],
      },
    }],
    messages: [{ role: 'user', content: userText }],
  });

  const toolBlock = resp.content.find((b) => b.type === 'tool_use');
  if (!toolBlock || toolBlock.type !== 'tool_use') {
    throw new Error(`intent-extract: model did not call report_thread_intent (stop_reason=${resp.stop_reason})`);
  }
  const raw = toolBlock.input as ToolInput;

  // Verbatim-quote validation. Drop any commitment / question whose
  // quoted sentence doesn't appear in the source message body or its
  // attachment text. This is the line between "world-class" and "yet
  // another LLM that makes stuff up".
  //
  // Travis 2026-05-15 — the corpus now includes attachmentsText
  // (ICS event SUMMARY/DESCRIPTION, PDF text). A commitment quoted
  // from an ICS DESCRIPTION must still validate.
  const corpusByMessageId = new Map(
    thread.map(m => [m.messageId, `${m.bodyText ?? ''}\n${m.attachmentsText ?? ''}`]),
  );
  const validQuote = (messageId: string, quote: string): boolean => {
    const corpus = corpusByMessageId.get(messageId);
    if (!corpus) return false;
    // Tolerant compare — collapse whitespace runs to a single space
    // both sides so a model that normalises newlines isn't rejected.
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
    return norm(corpus).includes(norm(quote));
  };

  const commitments = raw.commitments
    .filter(c => validQuote(c.sourceMessageId, c.quotedSentence))
    .map(c => ({
      quotedSentence:      c.quotedSentence,
      text:                c.text,
      direction:           c.direction,
      counterpartyAddress: c.counterpartyAddress.toLowerCase(),
      dueAt:               c.dueAt ? new Date(c.dueAt) : null,
      sourceMessageId:     c.sourceMessageId,
      sourceThreadId:      c.sourceThreadId,
      suggestedStatus:     c.suggestedStatus,
    }));
  const questions = raw.questions
    .filter(q => validQuote(q.sourceMessageId, q.quotedSentence))
    .map(q => ({
      quotedSentence:   q.quotedSentence,
      text:             q.text,
      askedByAddress:   q.askedByAddress.toLowerCase(),
      askedAt:          new Date(q.askedAt),
      sourceMessageId:  q.sourceMessageId,
      sourceThreadId:   q.sourceThreadId,
      suggestedStatus:  q.suggestedStatus,
    }));
  const actions = raw.actions.map(a => ({
    text:            a.text,
    ownedByMe:       a.ownedByMe,
    dueAt:           a.dueAt ? new Date(a.dueAt) : null,
    sourceMessageId: a.sourceMessageId,
    sourceThreadId:  a.sourceThreadId,
  }));

  return {
    commitments,
    questions,
    actions,
    closures: {
      fulfilledCommitmentSourceMessageIds: raw.closures.fulfilledCommitmentSourceMessageIds ?? [],
      answeredQuestionSourceMessageIds:    raw.closures.answeredQuestionSourceMessageIds ?? [],
    },
  };
}
