import assert from 'node:assert/strict';
import test from 'node:test';
import { check } from './checks';
import { advanceBlock, createWizardState, recordResult, updateAnswers } from './wizard';

const first = recordResult(
  updateAnswers(
    { ...createWizardState('Preprod'), step: 'endpoints' },
    { goal: 'endpoints', apiBaseUrl: 'https://first.example.com' },
  ),
  'endpoints',
  [check('pass', 'availability', 'The agent is available')],
  '2026-12-16T00:00:00Z',
);

test('changing the URL requires a new endpoint check, ignoring surrounding whitespace', () => {
  const same = updateAnswers(first, { apiBaseUrl: ' https://first.example.com ' });
  assert.equal(advanceBlock(same).blocked, false);
  const changed = updateAnswers(same, { apiBaseUrl: 'https://second.example.com' });
  assert.equal(advanceBlock(changed).blocked, true);
  assert.equal(changed.results.endpoints, undefined);
});

test('two agents sharing a URL cannot reuse one another’s job or checks', () => {
  const second = updateAnswers(
    {
      ...first,
      answers: { ...first.answers, goal: 'registered', agentIdentifier: 'first' },
      job: {
        jobId: 'old-job',
        identifierFromPurchaser: 'buyer',
        inputData: {},
        blockchainIdentifier: 'old-payment',
        purchaseId: 'old-purchase',
      },
    },
    { agentIdentifier: 'second' },
  );
  assert.equal(second.job, null);
  assert.equal(second.results.endpoints, undefined);
});

test('confirming the current registration keeps the checks that preceded it', () => {
  const confirmed = updateAnswers(
    {
      ...first,
      step: 'register',
      answers: { ...first.answers, goal: 'new', registryRequestId: 'r' },
    },
    { agentIdentifier: 'minted' },
  );
  assert.equal(confirmed.results.endpoints, first.results.endpoints);
});
