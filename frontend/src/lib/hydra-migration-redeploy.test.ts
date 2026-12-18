import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRedeployInstructions, shortHydraVersion } from './hydra-migration-redeploy';

test('shortHydraVersion strips git commit suffix from hydra-node versions', () => {
  assert.equal(shortHydraVersion('2.5.0-d72a30e6445006ad50510fc2a1a9358dc9cb163e'), '2.5.0');
  assert.equal(shortHydraVersion('2.4.1-099f5dd775d8640047d0074edef294c1b39a600d'), '2.4.1');
  assert.equal(shortHydraVersion(null), 'unknown');
});

test('buildRedeployInstructions adds --clear-scripts-tx-ids and Preprod guidance for Preprod hosts', () => {
  const instructions = buildRedeployInstructions(
    { network: 'Preprod', clearsScriptsTxIdsOnPreprod: true },
    '0.35.0',
  );
  assert.match(instructions.dropletCommand, /hydra-host-upgrade/);
  assert.match(instructions.dropletCommand, /--clear-scripts-tx-ids/);
  assert.match(instructions.composeCommand, /HYDRA_HOST_SCRIPTS_TX_IDS/);
  assert.equal(
    instructions.railwaySteps.some((step) => step.includes('HYDRA_HOST_SCRIPTS_TX_IDS')),
    true,
  );
});

test('buildRedeployInstructions omits --clear-scripts-tx-ids for Mainnet hosts', () => {
  const instructions = buildRedeployInstructions(
    { network: 'Mainnet', clearsScriptsTxIdsOnPreprod: false },
    null,
  );
  assert.equal(instructions.dropletCommand.includes('--clear-scripts-tx-ids'), false);
  assert.equal(instructions.composeCommand.includes('HYDRA_HOST_SCRIPTS_TX_IDS'), false);
  assert.equal(
    instructions.railwaySteps.some((step) => step.includes('HYDRA_HOST_SCRIPTS_TX_IDS')),
    false,
  );
});
