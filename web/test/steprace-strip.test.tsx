// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { NativeStrip, stepsNeedAttention } from '../src/pages/steprace/Device';
import type { BridgeStatus } from '../src/lib/steps-api';

const now = Date.now();
const watch = { package: 'watch.app', label: 'Watch', todaySteps: 0 };
const fine: BridgeStatus = { permission: 'granted', lastSyncAt: now - 3 * 3600_000, lastError: null, syncing: false, appVersion: '1.2.0', sources: [watch], stepsSource: 'watch.app' };
const show = (status: BridgeStatus, quiet: boolean) => {
  window.StepRaceNative = { status: () => JSON.stringify(status) } as any;
  return render(<NativeStrip quiet={quiet} onSynced={() => {}} />).container.textContent || '';
};
afterEach(() => { cleanup(); delete window.StepRaceNative; });

describe('the step sync strip', () => {
  it('stays away on Home while steps arrive, and a single failed sync does not bring it back', () => {
    expect(show(fine, true)).toBe('');
    expect(show({ ...fine, syncing: true }, true)).toBe('');
    expect(show({ ...fine, lastError: 'Could not reach your Aerie server' }, true)).toBe('');
    expect(stepsNeedAttention(null)).toBe(false);
    // Just installed: the first sync has not told us about step apps yet.
    expect(stepsNeedAttention({ ...fine, lastSyncAt: null, sources: [], stepsSource: null })).toBe(false);
  });
  it('returns on Home when the member has to do something', () => {
    expect(show({ ...fine, permission: 'denied' }, true)).toContain('Allow step access');
    cleanup();
    expect(show({ ...fine, sources: [], stepsSource: null }, true)).toContain('No app is sending steps');
    cleanup();
    expect(show({ ...fine, lastSyncAt: now - 25 * 3600_000, lastError: 'Could not reach your Aerie server' }, true)).toContain('Could not reach');
  });
  it('is always complete in the profile', () => {
    expect(show(fine, false)).toContain('Sync now');
  });
});
