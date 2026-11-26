import type { Depth, FollowUpBody } from '@kyc/contracts';
import { edgeClaims, verifyRefs } from '@kyc/core';
import { lineClaim, plainText, type Capability } from '../capability';
import { SYSTEM_RULES_VERSION, askRepoTask } from '../prompts';
import { FOLLOWUP_JSON_SCHEMA, normaliseFollowUp } from '../schemas';

export interface AskRepoInput {
  question: string;
  depth: Depth;
}

/** A question about the whole repository, answered from targeted retrieval (repoQuestion.ts), citations verified. */
export const askRepo: Capability<AskRepoInput, FollowUpBody> = {
  id: 'ask_repo',
  version: `ask_repo@1+${SYSTEM_RULES_VERSION}`,
  task: 'ask',
  tier: 'strong',
  maxTokens: 1000,
  intent: null,
  budget: 6000,
  schema: FOLLOWUP_JSON_SCHEMA as unknown as Record<string, unknown>,
  prompt: (i) => ({ task: askRepoTask(i.depth), input: { question: i.question } }),
  normalise: (raw) => normaliseFollowUp(raw),
  fallback: (text) => {
    const t = plainText(text);
    return t ? { text: t, refs: [], uncertainty: [] } : null;
  },
  finalise(payload, pack, _i, stats) {
    if (!pack) return { payload, claims: [] };
    const body = { ...payload, refs: verifyRefs(payload.refs, pack.ranges, stats) };
    return { payload: body, claims: [lineClaim(body.text, body.refs), ...edgeClaims(pack.edges)] };
  },
};
